#!/usr/bin/env node

const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const OUTDATED_REQUEST_ERROR = -32801;
const REQUEST_CANCELLED_ERROR = -32800;
const FALLBACK_RETRY_NO_PROGRESS_MS = 550;
const FALLBACK_RETRY_WITH_PROGRESS_MS = 1500;
const SMALL_COMPLETION_RESPONSE_LIMIT = 4096;

const HEADER_SEPARATOR = Buffer.from("\r\n\r\n");
const NEEDLE_DID_CHANGE = Buffer.from('"textDocument/didChange"');
const NEEDLE_COMPLETION = Buffer.from('"textDocument/completion"');
const NEEDLE_CANCEL = Buffer.from('"$/cancelRequest"');
const NEEDLE_PROGRESS = Buffer.from('"$/progress"');
const NEEDLE_NOTEBOOK_SYNC = Buffer.from('"notebookDocumentSync"');
const NEEDLE_CHANGES = Buffer.from('"changes"');
const NEEDLE_DOC_CHANGES = Buffer.from('"documentChanges"');
const NEEDLE_ITEMS = Buffer.from('"items"');

function main() {
  const serverPath = process.argv[2] || "mojo-lsp-server";
  const serverArgs = process.argv.slice(3);

  const child = spawn(serverPath, serverArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      MODULAR_TELEMETRY_ENABLED: process.env.MODULAR_TELEMETRY_ENABLED ?? "0",
    },
  });

  child.stderr.pipe(process.stderr);

  const pendingCompletions = new Map();
  const activeProgress = new Set();
  let lastDidChangeAt = 0;
  let clientBuffer = Buffer.alloc(0);
  let serverBuffer = Buffer.alloc(0);

  function writeRawToServer(rawFrame) {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(rawFrame);
    }
  }

  function writeRawToClient(rawFrame) {
    process.stdout.write(rawFrame);
  }

  function sendBodyToClient(body) {
    process.stdout.write(frameMessage(body));
  }

  function clearPending(id) {
    const entry = pendingCompletions.get(id);
    if (!entry) {
      return null;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    pendingCompletions.delete(id);
    return entry;
  }

  function cancelWaitingCompletion(id) {
    const entry = clearPending(id);
    if (entry && entry.waitingForRetry) {
      sendBodyToClient(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: REQUEST_CANCELLED_ERROR, message: "Request cancelled" },
        }),
      );
      return true;
    }
    return false;
  }

  function abortAllWaitingRetries() {
    for (const [id, entry] of [...pendingCompletions.entries()]) {
      if (entry.waitingForRetry) {
        cancelWaitingCompletion(id);
      }
    }
  }

  function retryCompletion(id) {
    const entry = pendingCompletions.get(id);
    if (!entry || !entry.waitingForRetry) {
      return;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.waitingForRetry = false;
    entry.retried = true;
    writeRawToServer(entry.rawFrame);
  }

  function flushWaitingRetries() {
    for (const [id, entry] of [...pendingCompletions.entries()]) {
      if (entry.waitingForRetry) {
        retryCompletion(id);
      }
    }
  }

  process.stdin.on("data", (chunk) => {
    clientBuffer = clientBuffer.length === 0 ? chunk : Buffer.concat([clientBuffer, chunk]);
    clientBuffer = drainFrames(clientBuffer, (rawFrame, rawBody) => {
      if (rawBody.includes(NEEDLE_DID_CHANGE)) {
        lastDidChangeAt = Date.now();
        abortAllWaitingRetries();
      } else if (rawBody.includes(NEEDLE_COMPLETION)) {
        const message = tryParseJson(rawBody.toString("utf8"));
        if (message?.method === "textDocument/completion" && message.id !== undefined) {
          abortAllWaitingRetries();
          clearPending(message.id);
          pendingCompletions.set(message.id, {
            rawFrame: Buffer.from(rawFrame),
            retried: false,
            waitingForRetry: false,
            timer: null,
          });
        }
      } else if (rawBody.includes(NEEDLE_CANCEL)) {
        const message = tryParseJson(rawBody.toString("utf8"));
        if (message?.method === "$/cancelRequest" && message.params?.id !== undefined) {
          if (cancelWaitingCompletion(message.params.id)) {
            return;
          }
          clearPending(message.params.id);
        }
      }

      writeRawToServer(rawFrame);
    });
  });

  process.stdin.on("end", () => {
    for (const id of [...pendingCompletions.keys()]) {
      clearPending(id);
    }
    child.stdin.end();
  });

  child.on("exit", (code, signal) => {
    for (const id of [...pendingCompletions.keys()]) {
      clearPending(id);
    }
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  child.stdout.on("data", (chunk) => {
    serverBuffer = serverBuffer.length === 0 ? chunk : Buffer.concat([serverBuffer, chunk]);
    serverBuffer = drainFrames(serverBuffer, (rawFrame, rawBody) => {
      if (rawBody.includes(NEEDLE_PROGRESS)) {
        const message = tryParseJson(rawBody.toString("utf8"));
        if (message?.method === "$/progress" && message.params?.token !== undefined) {
          const kind = message.params?.value?.kind;
          if (kind === "begin") {
            activeProgress.add(message.params.token);
          } else if (kind === "end") {
            activeProgress.delete(message.params.token);
            if (activeProgress.size === 0) {
              flushWaitingRetries();
            }
          }
        }
        writeRawToClient(rawFrame);
        return;
      }

      if (pendingCompletions.size > 0) {
        if (rawBody.length >= SMALL_COMPLETION_RESPONSE_LIMIT) {
          const id = extractFastId(rawBody);
          if (id !== null) {
            clearPending(id);
          }
        } else {
          const message = tryParseJson(rawBody.toString("utf8"));
          if (message && message.id !== undefined && pendingCompletions.has(message.id)) {
            const entry = pendingCompletions.get(message.id);
            const isOutdated = message.error?.code === OUTDATED_REQUEST_ERROR;
            const isEmptyDuringParse =
              Array.isArray(message.result?.items) &&
              message.result.items.length === 0 &&
              (activeProgress.size > 0 || Date.now() - lastDidChangeAt < 1200);

            if ((isOutdated || isEmptyDuringParse) && !entry.retried) {
              entry.waitingForRetry = true;
              const delay =
                activeProgress.size > 0
                  ? FALLBACK_RETRY_WITH_PROGRESS_MS
                  : FALLBACK_RETRY_NO_PROGRESS_MS;
              entry.timer = setTimeout(() => {
                retryCompletion(message.id);
              }, delay);
              return;
            }

            clearPending(message.id);
            if (Array.isArray(message.result?.items) && message.result.items.length === 0) {
              message.result.isIncomplete = true;
              sendBodyToClient(JSON.stringify(message));
              return;
            }
          }
        }
      }

      if (
        rawBody.includes(NEEDLE_NOTEBOOK_SYNC) ||
        (!rawBody.includes(NEEDLE_ITEMS) &&
          (rawBody.includes(NEEDLE_CHANGES) || rawBody.includes(NEEDLE_DOC_CHANGES)))
      ) {
        sendBodyToClient(rewriteMessage(rawBody.toString("utf8")));
        return;
      }

      writeRawToClient(rawFrame);
    });
  });
}

function drainFrames(buffer, onFrame) {
  let offset = 0;
  while (true) {
    const headerEnd = buffer.indexOf(HEADER_SEPARATOR, offset);
    if (headerEnd === -1) {
      break;
    }

    const header = buffer.subarray(offset, headerEnd).toString("ascii");
    const match = /^Content-Length:\s*(\d+)/im.exec(header);
    if (!match) {
      process.stdout.write(buffer.subarray(offset));
      return Buffer.alloc(0);
    }

    const bodyLength = Number(match[1]);
    const messageStart = headerEnd + 4;
    const messageEnd = messageStart + bodyLength;
    if (buffer.length < messageEnd) {
      break;
    }

    const rawFrame = buffer.subarray(offset, messageEnd);
    const rawBody = buffer.subarray(messageStart, messageEnd);
    offset = messageEnd;
    onFrame(rawFrame, rawBody);
  }

  if (offset === 0) {
    return buffer;
  }
  if (offset === buffer.length) {
    return Buffer.alloc(0);
  }
  return buffer.subarray(offset);
}

function extractFastId(rawBody) {
  const head = rawBody.subarray(0, 128).toString("utf8");
  const numMatch = /"id"\s*:\s*(\d+)/.exec(head);
  if (numMatch) {
    return Number(numMatch[1]);
  }
  const strMatch = /"id"\s*:\s*"([^"]+)"/.exec(head);
  if (strMatch) {
    return strMatch[1];
  }
  return null;
}

function tryParseJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function rewriteMessage(body) {
  const message = tryParseJson(body);
  if (!message) {
    return body;
  }

  const capabilities = message?.result?.capabilities;
  if (capabilities && typeof capabilities === "object") {
    delete capabilities.notebookDocumentSync;
  }

  const result = message?.result;
  if (result && typeof result === "object") {
    if (result.changes && typeof result.changes === "object" && !Array.isArray(result.changes)) {
      const normalized = {};
      for (const [key, edits] of Object.entries(result.changes)) {
        normalized[toFileUri(key)] = edits;
      }
      result.changes = normalized;
    }
    if (Array.isArray(result.documentChanges)) {
      for (const change of result.documentChanges) {
        if (change && typeof change === "object") {
          if (change.textDocument && typeof change.textDocument.uri === "string") {
            change.textDocument.uri = toFileUri(change.textDocument.uri);
          }
          if (typeof change.uri === "string") {
            change.uri = toFileUri(change.uri);
          }
          if (typeof change.oldUri === "string") {
            change.oldUri = toFileUri(change.oldUri);
          }
          if (typeof change.newUri === "string") {
            change.newUri = toFileUri(change.newUri);
          }
        }
      }
    }
  }

  return JSON.stringify(message);
}

function toFileUri(value) {
  if (typeof value !== "string" || !value.startsWith("/")) {
    return value;
  }
  return pathToFileURL(value).href;
}

function frameMessage(body) {
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

if (require.main === module) {
  main();
}

module.exports = { rewriteMessage };
