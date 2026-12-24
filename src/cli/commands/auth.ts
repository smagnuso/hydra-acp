import {
  hasPassword,
  setPassword,
  verifyPassword,
} from "../../core/password.js";
import { promptPassword } from "../../core/prompt-password.js";
import { daemonFetch } from "./_shared.js";
import { flagBool } from "../parse-args.js";
import { formatTable } from "../table.js";
import { die } from "../die.js";

interface SessionTokenSummary {
  id: string;
  label?: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
}

export async function runAuthPasswordSet(
  flags: Record<string, string | boolean>,
): Promise<void> {
  const force = flagBool(flags, "force");
  if ((await hasPassword()) && !force) {
    const current = await promptPassword("Current password: ");
    if (!(await verifyPassword(current))) {
      die("Wrong password.");
    }
  }
  const next = await promptPassword("New password: ");
  if (next.length === 0) {
    die("Password must not be empty.", 2);
  }
  const confirm = await promptPassword("Confirm new password: ");
  if (next !== confirm) {
    die("Passwords did not match.");
  }
  await setPassword(next);
  process.stdout.write("Password set.\n");

  // A rotated password alone doesn't invalidate session tokens already
  // issued under the old one — revoke them so a leaked password/cookie
  // doesn't outlive the reason you're rotating.
  try {
    const res = await daemonFetch("/v1/auth/sessions", {
      method: "DELETE",
      rethrowNetworkError: true,
    });
    if (res.ok) {
      const body = res.body as { revoked?: number };
      process.stdout.write(`Revoked ${body.revoked ?? 0} existing session token(s).\n`);
    } else {
      process.stderr.write(
        `Warning: could not revoke existing session tokens (HTTP ${res.status}).\n`,
      );
    }
  } catch (err) {
    process.stderr.write(
      `Warning: could not reach daemon to revoke existing session tokens: ${(err as Error).message}\n`,
    );
  }
}

export async function runAuthList(): Promise<void> {
  const res = await daemonFetch("/v1/auth/sessions", { expectStatus: 200 });
  const body = res.body as { sessions: SessionTokenSummary[] };
  if (body.sessions.length === 0) {
    process.stdout.write("No active session tokens.\n");
    return;
  }
  const rows = body.sessions.map((s) => ({
    id: s.id,
    label: s.label ?? "-",
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    lastUsedAt: s.lastUsedAt,
  }));
  process.stdout.write(
    formatTable([
      ["ID", "LABEL", "CREATED", "EXPIRES", "LAST USED"],
      ...rows.map((r) => Object.values(r)),
    ]),
  );
}

export async function runAuthRevoke(id: string | undefined): Promise<void> {
  if (!id) {
    die("Usage: hydra-acp auth revoke <id>", 2);
  }
  const res = await daemonFetch(`/v1/auth/sessions/${id}`, {
    method: "DELETE",
  });
  if (res.status === 204) {
    process.stdout.write(`Revoked ${id}\n`);
    return;
  }
  if (res.status === 404) {
    die(`No session token with id ${id}`);
  }
  die(`Daemon returned HTTP ${res.status}`);
}
