import * as fs from "node:fs/promises";
import * as path from "node:path";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";
import { paths } from "../paths.js";
import type { Schedule } from "./types.js";

// One file per schedule. Writes to the same schedule are serialized so a slow
// one cannot land after a newer one.
export class ScheduleStore {
  private chains = new Map<string, Promise<void>>();

  async loadAll(): Promise<Schedule[]> {
    let names: string[];
    try {
      names = await fs.readdir(paths.schedulesDir());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }
    const out: Schedule[] = [];
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const record = await readJsonSafe<Schedule>(
        path.join(paths.schedulesDir(), name),
      );
      if (record?.id) {
        out.push(record);
      }
    }
    return out;
  }

  write(schedule: Schedule): Promise<void> {
    const snapshot = structuredClone(schedule);
    return this.enqueue(schedule.id, async () => {
      await fs.mkdir(paths.schedulesDir(), { recursive: true });
      await writeJsonAtomic(paths.scheduleFile(snapshot.id), snapshot, {
        mode: 0o600,
      });
    });
  }

  remove(id: string): Promise<void> {
    return this.enqueue(id, () =>
      fs.rm(paths.scheduleFile(id), { force: true }),
    );
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.chains.values()]);
  }

  private enqueue(id: string, task: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(task);
    this.chains.set(id, next);
    return next;
  }
}
