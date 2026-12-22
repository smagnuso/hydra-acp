import type { FastifyReply, FastifyRequest } from "fastify";

export interface SseOptions {
  banner: string;
  event: string;
  // Calls back whenever the stream should be re-read. Returns an unsubscribe.
  subscribe: (changed: () => void) => () => void;
  // The frame to send (none when nothing moved), and whether to end after it.
  compute: () => Promise<{ frame?: unknown; end?: boolean }>;
}

// Serves a server-sent stream that is re-read on every change. One read runs at
// a time: a change that lands mid-read is folded into a single rerun
// afterwards, so an older snapshot never races a newer one.
export async function serveSse(
  request: FastifyRequest,
  reply: FastifyReply,
  { banner, event, subscribe, compute }: SseOptions,
): Promise<void> {
  let closed = false;
  let busy = false;
  let again = false;

  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(`: ${banner}\n\n`);

  let unsubscribe: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(heartbeat);
    unsubscribe?.();
    if (!res.writableEnded) {
      res.end();
    }
  };

  const tick = async (): Promise<void> => {
    if (closed) {
      return;
    }
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        const out = await compute();
        if (out.frame !== undefined && !closed) {
          res.write(`event: ${event}\ndata: ${JSON.stringify(out.frame)}\n\n`);
        }
        if (out.end) {
          close();
        }
      } while (again && !closed);
    } catch {
      // A failed read is retried on the next tick or heartbeat.
    } finally {
      busy = false;
    }
  };

  unsubscribe = subscribe(() => void tick());
  // Doubles as the liveness ping and as the re-read that picks up changes
  // no event announces.
  heartbeat = setInterval(() => {
    res.write(": ping\n\n");
    void tick();
  }, 20_000);
  heartbeat.unref?.();
  request.raw.on("close", close);
  res.on("error", close);
  await tick();
}
