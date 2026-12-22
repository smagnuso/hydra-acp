import type { JsonRpcConnection } from "../acp/connection.js";

// The live /acp connections of extensions and transformers, by process name.
export class ProcessConnections {
  private byName = new Map<string, Set<JsonRpcConnection>>();

  add(name: string, connection: JsonRpcConnection): void {
    let set = this.byName.get(name);
    if (!set) {
      set = new Set();
      this.byName.set(name, set);
    }
    set.add(connection);
    connection.onClose(() => {
      set.delete(connection);
    });
  }

  isConnected(name: string): boolean {
    return (this.byName.get(name)?.size ?? 0) > 0;
  }

  notify(name: string, method: string, params: unknown): void {
    for (const connection of this.byName.get(name) ?? []) {
      void connection.notify(method, params).catch(() => undefined);
    }
  }
}
