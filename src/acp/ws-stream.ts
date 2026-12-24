import type { WebSocket } from "ws";
import { messageStreamCore, type MessageStream } from "./framing.js";

export function wsToMessageStream(ws: WebSocket): MessageStream {
  const core = messageStreamCore("WS frame");

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      return;
    }
    core.dispatch(data.toString("utf8"));
  });

  ws.on("close", () => core.emitClose());
  ws.on("error", (err) => core.emitClose(err));

  return {
    async send(message) {
      if (core.closed()) {
        throw new Error("ws is closed");
      }
      const text = JSON.stringify(message);
      await new Promise<void>((resolve, reject) => {
        ws.send(text, (err) => {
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
      if (core.closed()) {
        return;
      }
      // Wait for ws to actually finish closing before notifying listeners
      // so they don't observe a "closed" signal while the socket is still
      // mid-handshake. Timeout fallback in case the peer never sends the
      // close frame and the socket never fires its `close` event.
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 5000);
        ws.once("close", done);
        try {
          ws.close();
        } catch {
          done();
        }
      });
      core.emitClose();
    },
  };
}
