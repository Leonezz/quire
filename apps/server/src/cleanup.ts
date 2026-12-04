// Hourly housekeeping: expired mail, stale sign-in rows, retired primaries, deleted accounts.
import { ACCOUNT_DELETE_GRACE_DAYS } from "@read/protocol";
import { retirePrimary, type AddressRow } from "./addresses";
import type { Bindings, Deps } from "./env";
import { addMs, DAY, iso } from "./lib/time";

const BATCH = 200;

async function purgeMessages(env: Bindings, where: string, ...params: unknown[]): Promise<number> {
  let total = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT seq, blob_key FROM messages WHERE ${where} LIMIT ${BATCH}`)
      .bind(...params)
      .all<{ seq: number; blob_key: string }>();
    if (!results.length) return total;
    await env.MAIL.delete(results.map((r) => r.blob_key));
    await env.DB.prepare(`DELETE FROM messages WHERE seq IN (${results.map(() => "?").join(",")})`)
      .bind(...results.map((r) => r.seq))
      .run();
    total += results.length;
    if (results.length < BATCH) return total;
  }
}

export interface CleanupReport {
  expiredMessages: number;
  retiredPrimaries: number;
  deletedUsers: number;
}

export async function runCleanup(env: Bindings, deps: Pick<Deps, "routing" | "now">): Promise<CleanupReport> {
  const now = deps.now();
  const nowIso = iso(now);

  const expiredMessages = await purgeMessages(env, "expires_at <= ?", nowIso);

  await env.DB.batch([
    env.DB.prepare("DELETE FROM auth_pending WHERE expires_at <= ?").bind(nowIso),
    env.DB.prepare("DELETE FROM login_codes WHERE expires_at <= ?").bind(iso(addMs(now, -DAY))),
  ]);

  const { results: retiring } = await env.DB.prepare(
    "SELECT * FROM addresses WHERE kind = 'primary' AND disabled_at IS NULL AND retires_at IS NOT NULL AND retires_at <= ?",
  )
    .bind(nowIso)
    .all<AddressRow>();
  for (const p of retiring) await retirePrimary(env, deps as Deps, p, "rotated", now);

  const { results: doomed } = await env.DB.prepare("SELECT id FROM users WHERE delete_requested_at IS NOT NULL AND delete_requested_at <= ?")
    .bind(iso(addMs(now, -ACCOUNT_DELETE_GRACE_DAYS * DAY)))
    .all<{ id: string }>();
  for (const u of doomed) {
    const { results: primaries } = await env.DB.prepare("SELECT * FROM addresses WHERE user_id = ? AND kind = 'primary' AND disabled_at IS NULL")
      .bind(u.id)
      .all<AddressRow>();
    for (const p of primaries) await retirePrimary(env, deps as Deps, p, "account-deleted", now);
    await purgeMessages(env, "user_id = ?", u.id);
    // Tombstones stay (address_tombstones has no user link), so local parts are never reused.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM addresses WHERE user_id = ?").bind(u.id),
      env.DB.prepare("DELETE FROM senders WHERE user_id = ?").bind(u.id),
      env.DB.prepare("DELETE FROM devices WHERE user_id = ?").bind(u.id),
      env.DB.prepare("DELETE FROM login_codes WHERE user_id = ?").bind(u.id),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(u.id),
    ]);
  }

  return { expiredMessages, retiredPrimaries: retiring.length, deletedUsers: doomed.length };
}
