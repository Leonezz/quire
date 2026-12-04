import {
  ACCOUNT_DELETE_GRACE_DAYS,
  MAIL_PAGE_MAX,
  type MailAuthResults,
  type MailFlag,
  type MailMessage,
  type MailPage,
  type SenderRecord,
  type UnsubscribeResponse,
} from "@read/protocol";
import { Hono } from "hono";
import { loadUser } from "./auth";
import type { AppEnv } from "./env";
import { b64Encode, openBlob } from "./lib/crypto";
import { fail } from "./lib/errors";
import { iso } from "./lib/time";
import { unsubscribeOptions } from "./mailparse";
import { profileOf } from "./users";

interface MessageRow {
  seq: number;
  id: string;
  rcpt: string;
  plus_tag: string | null;
  sender_id: string;
  sender_key: string;
  sender_name: string;
  from_addr: string;
  message_id: string | null;
  subject: string;
  received_at: string;
  size: number;
  auth: string;
  flags: string;
  blob_key: string;
}

export const mailRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const after = Number(c.req.query("after") ?? 0);
  const limitQ = Number(c.req.query("limit") ?? MAIL_PAGE_MAX);
  if (!Number.isInteger(after) || after < 0) throw fail(400, "BAD_REQUEST", "after must be a non-negative integer.");
  const limit = Number.isInteger(limitQ) ? Math.min(Math.max(limitQ, 1), MAIL_PAGE_MAX) : MAIL_PAGE_MAX;
  const { results } = await c.env.DB.prepare(
    `SELECT m.seq, m.id, m.rcpt, m.plus_tag, m.sender_id, s.key AS sender_key, s.display_name AS sender_name,
            m.from_addr, m.message_id, m.subject, m.received_at, m.size, m.auth, m.flags, m.blob_key
     FROM messages m JOIN senders s ON s.id = m.sender_id
     WHERE m.user_id = ? AND m.seq > ? ORDER BY m.seq LIMIT ?`,
  )
    .bind(c.var.userId, after, limit + 1)
    .all<MessageRow>();
  const page = results.slice(0, limit);
  const messages: MailMessage[] = [];
  for (const m of page) {
    const obj = await c.env.MAIL.get(m.blob_key);
    if (!obj) continue; // expired between query and read
    const raw = await openBlob(c.env.MAIL_MASTER_KEY, c.var.userId, m.blob_key, new Uint8Array(await obj.arrayBuffer()));
    messages.push({
      seq: m.seq,
      id: m.id,
      receivedAt: m.received_at,
      to: m.rcpt,
      plusTag: m.plus_tag,
      sender: { id: m.sender_id, key: m.sender_key, displayName: m.sender_name },
      from: m.from_addr,
      subject: m.subject,
      messageId: m.message_id,
      size: m.size,
      auth: JSON.parse(m.auth) as MailAuthResults,
      flags: JSON.parse(m.flags) as MailFlag[],
      raw: b64Encode(raw),
    });
  }
  const res: MailPage = { messages, next: page.length ? page[page.length - 1]!.seq : null, hasMore: results.length > limit };
  return c.json(res);
});

interface SenderRow {
  id: string;
  key: string;
  display_name: string;
  first_seen_at: string;
  last_seen_at: string;
  message_count: number;
  list_unsubscribe: string | null;
  list_unsubscribe_post: string | null;
  blocked_at: string | null;
  unsubscribed_at: string | null;
}

function senderRecord(s: SenderRow): SenderRecord {
  const opts = unsubscribeOptions(s.list_unsubscribe, s.list_unsubscribe_post);
  return {
    id: s.id,
    key: s.key,
    displayName: s.display_name,
    firstSeenAt: s.first_seen_at,
    lastSeenAt: s.last_seen_at,
    messageCount: s.message_count,
    canOneClickUnsubscribe: opts.oneClick,
    unsubscribeUrl: opts.https,
    blockedAt: s.blocked_at,
    unsubscribedAt: s.unsubscribed_at,
  };
}

async function ownSender(db: D1Database, userId: string, id: string): Promise<SenderRow> {
  const s = await db.prepare("SELECT * FROM senders WHERE id = ? AND user_id = ?").bind(id, userId).first<SenderRow>();
  if (!s) throw fail(404, "NOT_FOUND", "No such sender.");
  return s;
}

export const senderRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT * FROM senders WHERE user_id = ? ORDER BY last_seen_at DESC").bind(c.var.userId).all<SenderRow>();
    return c.json({ senders: results.map(senderRecord) });
  })
  .patch("/:id", async (c) => {
    const s = await ownSender(c.env.DB, c.var.userId, c.req.param("id"));
    const body = await c.req.json<{ blocked?: unknown }>().catch(() => ({}) as { blocked?: unknown });
    if (typeof body.blocked !== "boolean") throw fail(400, "BAD_REQUEST", "blocked must be a boolean.");
    await c.env.DB.prepare("UPDATE senders SET blocked_at = ? WHERE id = ?").bind(body.blocked ? iso(c.var.deps.now()) : null, s.id).run();
    return c.json(senderRecord(await ownSender(c.env.DB, c.var.userId, s.id)));
  })
  .post("/:id/unsubscribe", async (c) => {
    const s = await ownSender(c.env.DB, c.var.userId, c.req.param("id"));
    const opts = unsubscribeOptions(s.list_unsubscribe, s.list_unsubscribe_post);
    let res: UnsubscribeResponse;
    if (opts.oneClick && opts.https) {
      // RFC 8058: POST "List-Unsubscribe=One-Click"; no cookies, no redirects followed.
      const r = await c.var.deps
        .fetch(opts.https, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
          redirect: "manual",
        })
        .catch(() => null);
      const ok = !!r && r.status < 400;
      if (ok) await c.env.DB.prepare("UPDATE senders SET unsubscribed_at = ? WHERE id = ?").bind(iso(c.var.deps.now()), s.id).run();
      res = { method: "one-click", ok };
    } else if (opts.https) {
      res = { method: "browser", url: opts.https, ok: true };
    } else {
      res = { method: "unsupported", ok: false };
    }
    return c.json(res);
  });

export const meRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    return c.json(await profileOf(c.env.DB, user));
  })
  /** Starts the deletion grace period: mail stops, devices are signed out; signing in again undoes it. */
  .delete("/", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    const now = iso(c.var.deps.now());
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE users SET delete_requested_at = COALESCE(delete_requested_at, ?) WHERE id = ?").bind(now, user.id),
      c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, user.id),
    ]);
    return c.json({ deleteRequestedAt: user.delete_requested_at ?? now, graceDays: ACCOUNT_DELETE_GRACE_DAYS });
  });
