// Mail addresses: one primary per account (owns one Email Routing rule) plus
// registered +tag aliases (no rule of their own). Limits from @read/protocol.
import {
  type AddressesResponse,
  type AddressLimits,
  type AddressRecord,
  type CreateAliasRequest,
  NEW_ACCOUNT_LIMITS,
  NEW_GITHUB_ACCOUNT_DAYS,
  PLAN_LIMITS,
  PRIMARY_RETIRE_GRACE_DAYS,
} from "@read/protocol";
import { Hono } from "hono";
import { loadUser } from "./auth";
import type { AppEnv, Bindings, Deps } from "./env";
import { newId, randomBytes } from "./lib/crypto";
import { fail } from "./lib/errors";
import { addMs, DAY, iso } from "./lib/time";
import type { UserRow } from "./users";

// prettier-ignore
const ADJECTIVES = ["amber","brisk","calm","clear","cool","dawn","deep","dry","early","even","fair","fern","fond","fresh","glad","gold","grand","green","hazel","high","ivory","keen","kind","late","light","lucid","mellow","mild","misty","noble","north","oak","open","pale","plain","proud","quick","quiet","rapid","rare","ready","round","rustic","sage","sandy","sharp","silver","slow","snowy","soft","solid","spare","still","sunny","swift","tall","tidy","true","vast","warm","west","wide","wild","young"];
// prettier-ignore
const NOUNS = ["acorn","arch","bay","birch","brook","canyon","cedar","cliff","cloud","coast","cove","creek","delta","dune","elm","field","fjord","forest","gale","glade","grove","harbor","heath","hill","island","lake","leaf","maple","marsh","meadow","mesa","moon","moss","oasis","orchard","peak","pine","plain","pond","prairie","quarry","rain","reef","ridge","river","rock","shore","sky","slope","spring","star","stone","stream","summit","thicket","tide","trail","valley","vista","wave","willow","wind","wood","yard"];
const BASE32 = "abcdefghijkmnpqrstuvwxyz23456789";

export const TAG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export function generateLocalPart(): string {
  const b = randomBytes(8);
  const adj = ADJECTIVES[b[0]! % ADJECTIVES.length]!;
  const noun = NOUNS[b[1]! % NOUNS.length]!;
  let suffix = "";
  for (let i = 2; i < 8; i++) suffix += BASE32[b[i]! % 32];
  return `${adj}-${noun}.${suffix}`;
}

export interface AddressRow {
  id: string;
  user_id: string;
  kind: "primary" | "alias";
  local_part: string;
  tag: string | null;
  primary_id: string | null;
  label: string | null;
  routing_rule_id: string | null;
  counts_toward_limit: number;
  created_at: string;
  retires_at: string | null;
  disabled_at: string | null;
  disable_reason: string | null;
}

export function formatAddress(row: Pick<AddressRow, "local_part" | "tag">, domain: string): string {
  return row.tag ? `${row.local_part}+${row.tag}@${domain}` : `${row.local_part}@${domain}`;
}

export function limitsFor(user: UserRow, now: Date): AddressLimits {
  const base = PLAN_LIMITS.free;
  const created = user.github_created_at ? Date.parse(user.github_created_at) : NaN;
  if (Number.isFinite(created) && now.getTime() - created < NEW_GITHUB_ACCOUNT_DAYS * DAY) {
    return { ...base, ...NEW_ACCOUNT_LIMITS };
  }
  return base;
}

async function usage(db: D1Database, userId: string, now: Date) {
  const r = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM addresses WHERE user_id = ?1 AND disabled_at IS NULL AND retires_at IS NULL) AS active,
         (SELECT COUNT(*) FROM addresses WHERE user_id = ?1 AND counts_toward_limit = 1 AND created_at > ?2) AS created,
         (SELECT COALESCE(SUM(size), 0) FROM messages WHERE user_id = ?1) AS storage`,
    )
    .bind(userId, iso(addMs(now, -30 * DAY)))
    .first<{ active: number; created: number; storage: number }>();
  return { active: r?.active ?? 0, createdLast30Days: r?.created ?? 0, storageBytes: r?.storage ?? 0 };
}

async function rulesInUse(db: D1Database): Promise<number> {
  const r = await db
    .prepare("SELECT COUNT(*) AS n FROM addresses WHERE kind = 'primary' AND disabled_at IS NULL AND routing_rule_id IS NOT NULL")
    .first<{ n: number }>();
  return r?.n ?? 0;
}

async function activePrimary(db: D1Database, userId: string): Promise<AddressRow | null> {
  return db
    .prepare("SELECT * FROM addresses WHERE user_id = ? AND kind = 'primary' AND disabled_at IS NULL AND retires_at IS NULL")
    .bind(userId)
    .first<AddressRow>();
}

async function assertQuota(db: D1Database, user: UserRow, now: Date, { needsActiveSlot }: { needsActiveSlot: boolean }) {
  const limits = limitsFor(user, now);
  const u = await usage(db, user.id, now);
  if (u.createdLast30Days >= limits.creationsPer30Days || (needsActiveSlot && u.active >= limits.activeAddresses)) {
    throw fail(409, "ADDRESS_LIMIT", "You have reached the address limit.", { limits, usage: u });
  }
}

/** Creates a primary with a fresh, never-used local part and its routing rule. */
async function createPrimary(env: Bindings, deps: Deps, userId: string, now: Date, countsTowardLimit = true): Promise<AddressRow> {
  if (!deps.routing.configured && env.ROUTING_MODE !== "none") {
    // Without a routing rule the address would silently never receive mail.
    throw fail(503, "MAIL_CAPACITY_FULL", "Mail addresses are not available yet. Everything else in Quire keeps working.");
  }
  const budget = Number(env.ROUTING_RULE_BUDGET) || 150;
  if ((await rulesInUse(env.DB)) >= budget) {
    throw fail(503, "MAIL_CAPACITY_FULL", "Mail addresses are full for now. Everything else in Quire keeps working; try again later.");
  }
  let local = "";
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = generateLocalPart();
    const taken = await env.DB.prepare(
      "SELECT 1 FROM addresses WHERE kind = 'primary' AND local_part = ?1 UNION SELECT 1 FROM address_tombstones WHERE local_part = ?1",
    )
      .bind(candidate)
      .first();
    if (!taken) {
      local = candidate;
      break;
    }
  }
  if (!local) throw fail(500, "INTERNAL", "Could not allocate an address. Try again.");

  const ruleId = await deps.routing.createRule(`${local}@${env.MAIL_DOMAIN}`);
  const row: AddressRow = {
    id: newId(),
    user_id: userId,
    kind: "primary",
    local_part: local,
    tag: null,
    primary_id: null,
    label: null,
    routing_rule_id: ruleId,
    counts_toward_limit: countsTowardLimit ? 1 : 0,
    created_at: iso(now),
    retires_at: null,
    disabled_at: null,
    disable_reason: null,
  };
  try {
    await env.DB.prepare(
      `INSERT INTO addresses (id, user_id, kind, local_part, routing_rule_id, counts_toward_limit, created_at)
       VALUES (?, ?, 'primary', ?, ?, ?, ?)`,
    )
      .bind(row.id, userId, local, ruleId, row.counts_toward_limit, row.created_at)
      .run();
  } catch (e) {
    if (ruleId) await deps.routing.deleteRule(ruleId).catch(() => {});
    throw e;
  }
  return row;
}

/** Disables a primary and its aliases, deletes its routing rule, and tombstones its local part. */
export async function retirePrimary(env: Bindings, deps: Deps, primary: AddressRow, reason: string, now: Date) {
  if (primary.routing_rule_id) await deps.routing.deleteRule(primary.routing_rule_id);
  await env.DB.batch([
    env.DB.prepare("UPDATE addresses SET disabled_at = ?, disable_reason = ? WHERE id = ? AND disabled_at IS NULL").bind(iso(now), reason, primary.id),
    env.DB.prepare("UPDATE addresses SET disabled_at = ?, disable_reason = ? WHERE primary_id = ? AND disabled_at IS NULL").bind(iso(now), reason, primary.id),
    env.DB.prepare("INSERT OR IGNORE INTO address_tombstones (local_part, retired_at) VALUES (?, ?)").bind(primary.local_part, iso(now)),
  ]);
}

function toRecord(row: AddressRow, domain: string): AddressRecord {
  return {
    id: row.id,
    kind: row.kind,
    address: formatAddress(row, domain),
    label: row.label,
    createdAt: row.created_at,
    disabledAt: row.disabled_at,
    retiresAt: row.retires_at,
  };
}

async function listing(env: Bindings, user: UserRow, now: Date): Promise<AddressesResponse> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM addresses WHERE user_id = ? ORDER BY kind = 'alias', disabled_at IS NOT NULL, created_at DESC",
  )
    .bind(user.id)
    .all<AddressRow>();
  return {
    addresses: results.map((r) => toRecord(r, env.MAIL_DOMAIN)),
    limits: limitsFor(user, now),
    usage: await usage(env.DB, user.id, now),
    acceptOnlyRegisteredAliases: user.accept_only_registered_aliases === 1,
  };
}

function assertNotDeleting(user: UserRow) {
  if (user.delete_requested_at) throw fail(409, "ACCOUNT_DELETION_PENDING", "This account is scheduled for deletion.");
}

export const addressRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    return c.json(await listing(c.env, user, c.var.deps.now()));
  })

  /** Opt in to mail: allocates the primary address (one routing rule). */
  .post("/enable", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    assertNotDeleting(user);
    const now = c.var.deps.now();
    if (await activePrimary(c.env.DB, user.id)) throw fail(409, "MAIL_ALREADY_ENABLED", "Mail is already enabled.");
    await assertQuota(c.env.DB, user, now, { needsActiveSlot: true });
    await createPrimary(c.env, c.var.deps, user.id, now);
    return c.json(await listing(c.env, user, now), 201);
  })

  .post("/", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    assertNotDeleting(user);
    const body = await c.req.json<Partial<CreateAliasRequest>>().catch(() => ({}) as Partial<CreateAliasRequest>);
    const tag = typeof body.tag === "string" ? body.tag.trim().toLowerCase() : "";
    if (!TAG_RE.test(tag)) throw fail(400, "BAD_REQUEST", "Use 1–32 lowercase letters, digits or dashes.");
    const now = c.var.deps.now();
    const primary = await activePrimary(c.env.DB, user.id);
    if (!primary) throw fail(409, "MAIL_NOT_ENABLED", "Enable mail first.");
    const taken = await c.env.DB.prepare("SELECT 1 FROM addresses WHERE kind = 'alias' AND primary_id = ? AND tag = ?").bind(primary.id, tag).first();
    if (taken) throw fail(409, "ALIAS_TAKEN", "That alias exists or was used before.");
    await assertQuota(c.env.DB, user, now, { needsActiveSlot: true });
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : null;
    await c.env.DB.prepare(
      `INSERT INTO addresses (id, user_id, kind, local_part, tag, primary_id, label, created_at)
       VALUES (?, ?, 'alias', ?, ?, ?, ?, ?)`,
    )
      .bind(newId(), user.id, primary.local_part, tag, primary.id, label, iso(now))
      .run();
    return c.json(await listing(c.env, user, now), 201);
  })

  .patch("/:id", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    const body = await c.req.json<{ disabled?: unknown; label?: unknown }>().catch(() => ({}) as { disabled?: unknown; label?: unknown });
    const row = await c.env.DB.prepare("SELECT * FROM addresses WHERE id = ? AND user_id = ?").bind(c.req.param("id"), user.id).first<AddressRow>();
    if (!row) throw fail(404, "NOT_FOUND", "No such address.");
    const now = c.var.deps.now();
    if (typeof body.label === "string" || body.label === null) {
      const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : null;
      await c.env.DB.prepare("UPDATE addresses SET label = ? WHERE id = ?").bind(label, row.id).run();
    }
    if (body.disabled === true && !row.disabled_at) {
      if (row.kind === "primary") {
        await retirePrimary(c.env, c.var.deps, row, "user", now);
      } else {
        await c.env.DB.prepare("UPDATE addresses SET disabled_at = ?, disable_reason = 'user' WHERE id = ?").bind(iso(now), row.id).run();
      }
    } else if (body.disabled === false && row.disabled_at) {
      throw fail(409, "BAD_REQUEST", "A disabled address cannot be turned back on. Create a new one instead.");
    }
    return c.json(await listing(c.env, user, now));
  })

  /** New primary now; the old one keeps receiving for the grace period, and aliases move over. */
  .post("/rotate-primary", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    assertNotDeleting(user);
    const now = c.var.deps.now();
    const old = await activePrimary(c.env.DB, user.id);
    if (!old) throw fail(409, "MAIL_NOT_ENABLED", "Enable mail first.");
    const limits = limitsFor(user, now);
    const nextAllowed = addMs(new Date(old.created_at), limits.primaryRotationDays * DAY);
    if (nextAllowed > now) {
      throw fail(409, "ROTATION_TOO_SOON", "The primary address can be changed once every 30 days.", { nextAllowedAt: iso(nextAllowed) });
    }
    await assertQuota(c.env.DB, user, now, { needsActiveSlot: false });
    const fresh = await createPrimary(c.env, c.var.deps, user.id, now);
    const retiresAt = iso(addMs(now, PRIMARY_RETIRE_GRACE_DAYS * DAY));
    const { results: aliases } = await c.env.DB.prepare("SELECT * FROM addresses WHERE primary_id = ? AND disabled_at IS NULL")
      .bind(old.id)
      .all<AddressRow>();
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE addresses SET retires_at = ? WHERE id = ? OR (primary_id = ? AND disabled_at IS NULL)").bind(retiresAt, old.id, old.id),
      ...aliases.map((a) =>
        c.env.DB.prepare(
          `INSERT INTO addresses (id, user_id, kind, local_part, tag, primary_id, label, counts_toward_limit, created_at)
           VALUES (?, ?, 'alias', ?, ?, ?, ?, 0, ?)`,
        ).bind(newId(), user.id, fresh.local_part, a.tag, fresh.id, a.label, iso(now)),
      ),
    ]);
    return c.json(await listing(c.env, user, now), 201);
  })

  .put("/settings", async (c) => {
    const user = await loadUser(c.env.DB, c.var.userId);
    const body = await c.req.json<{ acceptOnlyRegisteredAliases?: unknown }>().catch(() => ({}) as { acceptOnlyRegisteredAliases?: unknown });
    if (typeof body.acceptOnlyRegisteredAliases !== "boolean") throw fail(400, "BAD_REQUEST", "acceptOnlyRegisteredAliases must be a boolean.");
    await c.env.DB.prepare("UPDATE users SET accept_only_registered_aliases = ? WHERE id = ?").bind(body.acceptOnlyRegisteredAliases ? 1 : 0, user.id).run();
    return c.json(await listing(c.env, { ...user, accept_only_registered_aliases: body.acceptOnlyRegisteredAliases ? 1 : 0 }, c.var.deps.now()));
  });
