import type { Readable, Writable } from "node:stream";
import { JsonRpcErrorCodes, type JsonRpcMessage } from "./types.js";

export interface MessageStream {
  send(message: JsonRpcMessage): Promise<void>;
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  onClose(handler: (err?: Error) => void): void;
  close(): Promise<void>;
}

// Shared core of a MessageStream implementation: handler registration,
// one-shot close fan-out, and JSON parse-and-dispatch with the JSON-RPC
// parse-error surface. `what` names the transport's framing unit in the
// parse-error message.
export function messageStreamCore(what: string): {
  dispatch(text: string): void;
  emitClose(err?: Error): void;
  closed(): boolean;
  onMessage(handler: (m: JsonRpcMessage) => void): void;
  onClose(handler: (err?: Error) => void): void;
} {
  const messageHandlers: Array<(m: JsonRpcMessage) => void> = [];
  const closeHandlers: Array<(err?: Error) => void> = [];
  let closed = false;
  return {
    dispatch(text) {
      try {
        const parsed = JSON.parse(text) as JsonRpcMessage;
        for (const handler of messageHandlers) {
          handler(parsed);
        }
      } catch (err) {
        for (const handler of messageHandlers) {
          handler({
            jsonrpc: "2.0",
            // Per JSON-RPC 2.0, parse errors carry id=null (0 and ""
            // are both valid peer-assigned ids that could collide).
            id: null,
            error: {
              code: JsonRpcErrorCodes.ParseError,
              message: `Failed to parse ${what}: ${(err as Error).message}`,
            },
          });
        }
      }
    },
    emitClose(err) {
      if (closed) {
        return;
      }
      closed = true;
      for (const handler of closeHandlers) {
        handler(err);
      }
    },
    closed() {
      return closed;
    },
    onMessage(handler) {
      messageHandlers.push(handler);
    },
    onClose(handler) {
      closeHandlers.push(handler);
    },
  };
}

export function ndjsonStreamFromStdio(stdout: Readable, stdin: Writable): MessageStream {
  let buffer = "";
  const core = messageStreamCore("ndjson line");

  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        core.dispatch(line);
      }
      newlineIndex = buffer.indexOf("\n");
    }
  });

  stdout.on("end", () => core.emitClose());
  stdout.on("error", (err) => core.emitClose(err));
  stdin.on("error", (err) => core.emitClose(err));

  return {
    async send(message) {
      if (core.closed()) {
        throw new Error("stream is closed");
      }
      const line = JSON.stringify(message) + "\n";
      await new Promise<void>((resolve, reject) => {
        stdin.write(line, (err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
    onMessage: core.onMessage,
    onClose: core.onClose,
    async close() {
      stdin.end();
      core.emitClose();
    },
  };
}
