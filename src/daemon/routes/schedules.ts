import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Scheduler } from "../../core/schedule/scheduler.js";
import {
  ScheduleError,
  ScheduleInputData,
  ScheduleOwner,
  SchedulePatchData,
} from "../../core/schedule/types.js";
import { serveSse } from "../sse.js";

export interface ScheduleRouteDeps {
  scheduler: Scheduler;
  // Canonical id for a session that exists, live or cold.
  resolveSession: (id: string) => Promise<string | undefined>;
}

// The owner comes from the token, never from the request body.
export function ownerFromIdentity(identity: string | undefined): ScheduleOwner {
  const match = /^(extension|transformer):(.+)$/.exec(identity ?? "");
  if (match) {
    return { kind: match[1] as "extension" | "transformer", name: match[2]! };
  }
  return { kind: "user" };
}

export function registerScheduleRoutes(
  app: FastifyInstance,
  deps: ScheduleRouteDeps,
): void {
  const { scheduler } = deps;

  const handle = async (
    reply: FastifyReply,
    work: () => Promise<unknown>,
  ): Promise<unknown> => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof ScheduleError) {
        return reply.code(err.status).send({ error: err.message });
      }
      throw err;
    }
  };

  const requireOwner = (request: FastifyRequest, id: string): void => {
    const caller = ownerFromIdentity(request.authIdentity);
    if (caller.kind === "user") {
      return;
    }
    const { owner } = scheduler.get(id);
    // An extension is the user's own client, and manages what an agent scheduled for them.
    if (owner.kind === "session" && caller.kind === "extension") {
      return;
    }
    if (owner.kind !== caller.kind || !("name" in caller) || !("name" in owner) || owner.name !== caller.name) {
      throw new ScheduleError("only the owner or the user may change this schedule", 403);
    }
  };

  const checkTarget = async <T extends { target?: unknown }>(body: T): Promise<T> => {
    const target = body.target as { sessionId?: unknown } | undefined;
    if (typeof target?.sessionId !== "string") {
      return body;
    }
    const sessionId = await deps.resolveSession(target.sessionId);
    if (!sessionId) {
      throw new ScheduleError(`no session ${target.sessionId}`, 400);
    }
    return { ...body, target: { ...target, sessionId } };
  };

  const idOf = (request: FastifyRequest): string =>
    (request.params as { id: string }).id;

  app.get("/v1/schedules", async () => ({ schedules: scheduler.list() }));

  // Server-sent stream of schedule changes. The first frame is every schedule;
  // after that only those that moved, and the ids that left.
  app.get("/v1/schedules/stream", async (request, reply) => {
    const sent = new Map<string, string>();
    let first = true;
    await serveSse(request, reply, {
      banner: "hydra schedules stream",
      event: "schedules",
      subscribe: (changed) => scheduler.onChange(changed),
      compute: async () => {
        const all = scheduler.list();
        const moved = all.filter((s) => sent.get(s.id) !== JSON.stringify(s));
        const ids = new Set(all.map((s) => s.id));
        const removed = [...sent.keys()].filter((id) => !ids.has(id));
        if (!first && moved.length === 0 && removed.length === 0) {
          return {};
        }
        first = false;
        for (const schedule of moved) {
          sent.set(schedule.id, JSON.stringify(schedule));
        }
        for (const id of removed) {
          sent.delete(id);
        }
        return { frame: { schedules: moved, removed } };
      },
    });
  });

  app.post("/v1/schedules", (request, reply) =>
    handle(reply, async () => {
      const body = await checkTarget((request.body ?? {}) as ScheduleInputData);
      const schedule = await scheduler.create(
        body,
        ownerFromIdentity(request.authIdentity),
      );
      return reply.code(201).send(schedule);
    }),
  );

  app.get("/v1/schedules/:id", (request, reply) =>
    handle(reply, async () => scheduler.get(idOf(request))),
  );

  app.patch("/v1/schedules/:id", (request, reply) =>
    handle(reply, async () => {
      requireOwner(request, idOf(request));
      const body = await checkTarget((request.body ?? {}) as SchedulePatchData);
      return scheduler.update(idOf(request), body);
    }),
  );

  app.delete("/v1/schedules/:id", (request, reply) =>
    handle(reply, async () => {
      requireOwner(request, idOf(request));
      await scheduler.remove(idOf(request));
      return reply.code(204).send();
    }),
  );

  app.post("/v1/schedules/:id/run", (request, reply) =>
    handle(reply, async () => {
      const { idempotencyKey } = (request.body ?? {}) as { idempotencyKey?: unknown };
      const started = await scheduler.runNow(
        idOf(request),
        typeof idempotencyKey === "string" ? idempotencyKey : undefined,
      );
      return reply.code(202).send(started);
    }),
  );

  app.get("/v1/schedules/:id/runs", (request, reply) =>
    handle(reply, async () => ({ runs: scheduler.get(idOf(request)).runs })),
  );

  app.post("/v1/schedules/:id/runs/:runId/cancel", (request, reply) =>
    handle(reply, async () => {
      requireOwner(request, idOf(request));
      await scheduler.cancel(idOf(request), (request.params as { runId: string }).runId);
      return reply.code(202).send({});
    }),
  );
}
