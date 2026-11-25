// Inbound Email Worker handler. Deliberately thin: headers come pre-parsed from the
// runtime, the body is stored sealed and unparsed; the desktop app does the real parsing.
import { MAIL_RETENTION_DAYS, type MailFlag, PLAN_LIMITS } from "@read/protocol";
import { limitsFor, type AddressRow } from "./addresses";
import type { Bindings, Deps } from "./env";
import { newId, sealBlob } from "./lib/crypto";
import { addMs, DAY, HOUR, iso } from "./lib/time";
import { decodeEncodedWords, parseAuthResults, parseFrom, parseListId, parseRecipient } from "./mailparse";
import type { UserRow } from "./users";

/** The subset of ForwardableEmailMessage we use (keeps tests simple). */
export interface InboundMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export type InboundOutcome =
  | { kind: "rejected"; reason: string }
  | { kind: "dropped"; reason: string }
  | { kind: "stored"; id: string; flags: MailFlag[] };

const GMAIL_FORWARDING = "forwarding-noreply@google.com";

export async function handleInbound(message: InboundMessage, env: Bindings, deps: Pick<Deps, "now">): Promise<InboundOutcome> {
  const reject = (reason: string): InboundOutcome => {
    message.setReject(reason);
    return { kind: "rejected", reason };
  };
  const now = deps.now();

  const rcpt = parseRecipient(message.to);
  if (!rcpt || rcpt.domain !== env.MAIL_DOMAIN.toLowerCase()) return reject("Unknown recipient");

  const primary = await env.DB.prepare("SELECT * FROM addresses WHERE kind = 'primary' AND local_part = ? AND disabled_at IS NULL")
    .bind(rcpt.local)
    .first<AddressRow>();
  if (!primary) return reject("Unknown recipient");

  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(primary.user_id).first<UserRow>();
  if (!user || user.delete_requested_at) return reject("Unknown recipient");

  let addressId = primary.id;
  if (rcpt.tag) {
    const alias = await env.DB.prepare("SELECT id, disabled_at FROM addresses WHERE kind = 'alias' AND primary_id = ? AND tag = ?")
      .bind(primary.id, rcpt.tag)
      .first<{ id: string; disabled_at: string | null }>();
    if (alias?.disabled_at) return reject("Unknown recipient");
    if (!alias && user.accept_only_registered_aliases) return reject("Unknown recipient");
    if (alias) addressId = alias.id;
  }

  const limits = limitsFor(user, now);
  if (message.rawSize > limits.maxMessageBytes) return reject("Message too large");

  const counts = await env.DB.prepare(
    `SELECT
       (SELECT COALESCE(SUM(size), 0) FROM messages WHERE user_id = ?1) AS storage,
       (SELECT COUNT(*) FROM messages WHERE address_id = ?2 AND received_at > ?3) AS last_hour`,
  )
    .bind(user.id, addressId, iso(addMs(now, -HOUR)))
    .first<{ storage: number; last_hour: number }>();
  if ((counts?.storage ?? 0) + message.rawSize > limits.storageBytes) return reject("Mailbox full");

  const h = message.headers;
  const from = parseFrom(h.get("from") ?? message.from);
  const list = parseListId(h.get("list-id"));
  const senderKey = list?.id ?? (from.address || message.from.toLowerCase());
  const displayName = list?.name || from.name || from.address || senderKey;

  const flags: MailFlag[] = [];
  if ((counts?.last_hour ?? 0) >= (limits.hourlyMessagesPerAddress ?? PLAN_LIMITS.free.hourlyMessagesPerAddress)) flags.push("throttled");
  if (from.address === GMAIL_FORWARDING) flags.push("gmail-forwarding");

  const sender = await env.DB.prepare(
    `INSERT INTO senders (id, user_id, key, display_name, first_seen_at, last_seen_at, message_count, list_unsubscribe, list_unsubscribe_post)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, 1, ?6, ?7)
     ON CONFLICT (user_id, key) DO UPDATE SET
       display_name = excluded.display_name,
       last_seen_at = excluded.last_seen_at,
       message_count = senders.message_count + 1,
       list_unsubscribe = COALESCE(excluded.list_unsubscribe, senders.list_unsubscribe),
       list_unsubscribe_post = COALESCE(excluded.list_unsubscribe_post, senders.list_unsubscribe_post)
     RETURNING id, blocked_at`,
  )
    .bind(newId(), user.id, senderKey, displayName.slice(0, 200), iso(now), h.get("list-unsubscribe"), h.get("list-unsubscribe-post"))
    .first<{ id: string; blocked_at: string | null }>();
  if (!sender) throw new Error("sender upsert returned nothing");
  // Blocked senders are dropped silently (a bounce would tell them the address works).
  if (sender.blocked_at) return { kind: "dropped", reason: "blocked sender" };

  const id = newId();
  const blobKey = `u/${user.id}/${id}`;
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const sealed = await sealBlob(env.MAIL_MASTER_KEY, user.id, blobKey, raw);
  await env.MAIL.put(blobKey, sealed);

  await env.DB.prepare(
    `INSERT INTO messages (id, user_id, address_id, rcpt, plus_tag, sender_id, from_addr, message_id, subject, received_at, size, auth, flags, blob_key, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      user.id,
      addressId,
      message.to.toLowerCase(),
      rcpt.tag,
      sender.id,
      from.address,
      h.get("message-id")?.trim() || null,
      decodeEncodedWords(h.get("subject") ?? "").slice(0, 500),
      iso(now),
      raw.byteLength,
      JSON.stringify(parseAuthResults(h.get("authentication-results"))),
      JSON.stringify(flags),
      blobKey,
      iso(addMs(now, MAIL_RETENTION_DAYS * DAY)),
    )
    .run();

  return { kind: "stored", id, flags };
}
