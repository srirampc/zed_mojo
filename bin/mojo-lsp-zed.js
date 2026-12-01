#!/usr/bin/env node

const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const OUTDATED_REQUEST_ERROR = -32801;
const REQUEST_CANCELLED_ERROR = -32800;
const MAX_COMPLETION_RETRIES = 6;
const COMPLETION_RETRY_DELAY_MS = 200;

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

  function sendToServer(body) {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(frameMessage(body));
    }
  }

  function sendToClient(body) {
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

  function retryCompletion(id) {
    const entry = pendingCompletions.get(id);
    if (!entry) {
      return;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.retries += 1;
    sendToServer(entry.body);
  }

  function flushReadyRetries() {
    for (const [id, entry] of pendingCompletions) {
      if (entry.timer) {
        retryCompletion(id);
      }
    }
  }

  process.stdin.on("data", (chunk) => {
    clientBuffer = Buffer.concat([clientBuffer, chunk]);
    clientBuffer = drainMessages(clientBuffer, (body) => {
      const message = tryParseJson(body);
      if (message?.method === "textDocument/didChange") {
        lastDidChangeAt = Date.now();
      } else if (message?.method === "textDocument/completion" && message.id !== undefined) {
        clearPending(message.id);
        pendingCompletions.set(message.id, {
          body,
          retries: 0,
          timer: null,
        });
      } else if (message?.method === "$/cancelRequest" && message.params?.id !== undefined) {
        const cancelled = clearPending(message.params.id);
        if (cancelled && cancelled.timer) {
          sendToClient(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.params.id,
              error: { code: REQUEST_CANCELLED_ERROR, message: "Request cancelled" },
            }),
          );
          return;
        }
      }
      sendToServer(body);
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
    serverBuffer = Buffer.concat([serverBuffer, chunk]);
    serverBuffer = drainMessages(serverBuffer, (body) => {
      const message = tryParseJson(body);
      if (message?.method === "$/progress" && message.params?.token !== undefined) {
        const kind = message.params?.value?.kind;
        if (kind === "begin") {
          activeProgress.add(message.params.token);
        } else if (kind === "end") {
          activeProgress.delete(message.params.token);
        }
      }

      if (message && message.id !== undefined && pendingCompletions.has(message.id)) {
        const entry = pendingCompletions.get(message.id);
        const isOutdated = message.error?.code === OUTDATED_REQUEST_ERROR;
        const isEmptyDuringParse =
          Array.isArray(message.result?.items) &&
          message.result.items.length === 0 &&
          (activeProgress.size > 0 || Date.now() - lastDidChangeAt < 1200);

        if ((isOutdated || isEmptyDuringParse) && entry.retries < MAX_COMPLETION_RETRIES) {
          entry.timer = setTimeout(() => {
            retryCompletion(message.id);
          }, COMPLETION_RETRY_DELAY_MS);
          return;
        }
        clearPending(message.id);
        if (Array.isArray(message.result?.items) && message.result.items.length === 0) {
          message.result.isIncomplete = true;
          sendToClient(JSON.stringify(message));
          return;
        }
      }

      if (
        message?.method === "$/progress" &&
        message.params?.value?.kind === "end"
      ) {
        flushReadyRetries();
      }

      sendToClient(rewriteMessage(body));
    });
  });
}

function drainMessages(buffer, onMessage) {
  while (true) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      return buffer;
    }

    const header = buffer.subarray(0, headerEnd).toString("ascii");
    const match = /^Content-Length:\s*(\d+)/im.exec(header);
    if (!match) {
      process.stdout.write(buffer);
      return Buffer.alloc(0);
    }

    const bodyLength = Number(match[1]);
    const messageStart = headerEnd + 4;
    const messageEnd = messageStart + bodyLength;
    if (buffer.length < messageEnd) {
      return buffer;
    }

    const body = buffer.subarray(messageStart, messageEnd).toString("utf8");
    buffer = buffer.subarray(messageEnd);
    onMessage(body);
  }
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
