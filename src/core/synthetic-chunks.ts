type Update = Record<string, unknown>;

export function isSyntheticUpdate(update: Update): boolean {
  const meta = update._meta as Record<string, unknown> | undefined;
  const hydra = meta?.["hydra-acp"] as { synthetic?: unknown } | undefined;
  return hydra?.synthetic === true;
}

const MESSAGE_ENDS = new Set([
  "prompt_received",
  "turn_complete",
  "user_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "plan",
]);

// Move daemon text that landed inside an agent message (an out-of-band
// command's echo and reply) to just after that message, so a renderer that
// joins chunks does not splice it into the agent's words. Positions of
// everything that ends a message are unchanged.
export function moveSyntheticAfterMessage<T extends { params?: unknown }>(
  history: readonly T[],
): T[] {
  const out: T[] = [];
  let held: T[] = [];
  let inMessage = false;
  for (const entry of history) {
    const update = (entry.params as { update?: Update } | undefined)?.update;
    const kind = update?.sessionUpdate;
    if (update && kind === "agent_message_chunk") {
      if (!isSyntheticUpdate(update)) {
        inMessage = true;
      } else if (inMessage) {
        held.push(entry);
        continue;
      }
    } else if (typeof kind === "string" && MESSAGE_ENDS.has(kind)) {
      out.push(...held);
      held = [];
      inMessage = false;
    }
    out.push(entry);
  }
  out.push(...held);
  return out;
}
