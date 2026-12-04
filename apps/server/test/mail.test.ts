import type { AddressesResponse, MailPage, SenderRecord } from "@read/protocol";
import { describe, expect, it } from "vitest";
import { runCleanup } from "../src/cleanup";
import { handleInbound } from "../src/inbound";
import { b64Decode } from "../src/lib/crypto";
import { DAY } from "../src/lib/time";
import { api, env, inbound, signIn, world, type FakeWorld } from "./helpers";

const RAW = (subject: string) =>
  `From: Ben Thompson <email@stratechery.com>\r\nSubject: ${subject}\r\nMessage-ID: <abc@stratechery.com>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello reader</p>\r\n`;

const HEADERS = {
  from: "Ben Thompson <email@stratechery.com>",
  subject: "=?utf-8?B?5ZGo5YiKIDQxMSDmnJ8=?=",
  "message-id": "<abc@stratechery.com>",
  "list-id": "Stratechery <stratechery.list-id.example.com>",
  "list-unsubscribe": "<mailto:unsub@example.com>, <https://example.com/unsub?u=1>",
  "list-unsubscribe-post": "List-Unsubscribe=One-Click",
  "authentication-results": "mx.cloudflare.net; dkim=pass header.d=stratechery.com; spf=pass; dmarc=pass",
};

async function setup() {
  const w = world();
  const s = await signIn(w);
  const primary = (await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/enable")).body.addresses[0]!.address;
  return { w, s, primary };
}

const deliver = (w: FakeWorld, to: string, raw = RAW("hi"), headers: Record<string, string> = HEADERS) => {
  const msg = inbound(to, raw, headers);
  return handleInbound(msg, env, { now: w.clock.now }).then((outcome) => ({ outcome, rejected: msg.rejected }));
};

describe("inbound mail", () => {
  it("stores mail sealed in R2 and serves it back byte-for-byte through /v1/mail", async () => {
    const { w, s, primary } = await setup();
    const raw = RAW("周刊");
    const { outcome } = await deliver(w, primary, raw);
    expect(outcome.kind).toBe("stored");

    const row = await env.DB.prepare("SELECT blob_key FROM messages WHERE id = ?").bind((outcome as { id: string }).id).first<{ blob_key: string }>();
    const stored = new Uint8Array(await (await env.MAIL.get(row!.blob_key))!.arrayBuffer());
    expect(new TextDecoder().decode(stored)).not.toContain("Hello reader");

    const page = await api<MailPage>(w, s.accessToken, "GET", "/v1/mail?after=0");
    expect(page.body.messages).toHaveLength(1);
    const m = page.body.messages[0]!;
    expect(new TextDecoder().decode(b64Decode(m.raw))).toBe(raw);
    expect(m.subject).toBe("周刊 411 期");
    expect(m.sender).toMatchObject({ key: "stratechery.list-id.example.com", displayName: "Stratechery" });
    expect(m.from).toBe("email@stratechery.com");
    expect(m.auth).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" });
    expect(m.flags).toEqual([]);
    expect(page.body.next).toBe(m.seq);
    expect(page.body.hasMore).toBe(false);

    const empty = await api<MailPage>(w, s.accessToken, "GET", `/v1/mail?after=${m.seq}`);
    expect(empty.body.messages).toEqual([]);
    expect(empty.body.next).toBeNull();
  });

  it("pages in seq order and only returns the caller's mail", async () => {
    const { w, s, primary } = await setup();
    for (let i = 0; i < 3; i++) await deliver(w, primary);
    const other = await setup();
    await deliver(other.w, other.primary);

    const p1 = await api<MailPage>(w, s.accessToken, "GET", "/v1/mail?after=0&limit=2");
    expect(p1.body.messages).toHaveLength(2);
    expect(p1.body.hasMore).toBe(true);
    const p2 = await api<MailPage>(w, s.accessToken, "GET", `/v1/mail?after=${p1.body.next}&limit=2`);
    expect(p2.body.messages).toHaveLength(1);
    expect(p2.body.hasMore).toBe(false);
  });

  it("rejects unknown recipients, other domains and disabled aliases", async () => {
    const { w, s, primary } = await setup();
    expect((await deliver(w, "nobody.aaaaaa@quire.zhuwenq.cc")).rejected).toBeTruthy();
    expect((await deliver(w, primary.replace("quire.zhuwenq.cc", "elsewhere.example"))).rejected).toBeTruthy();

    const alias = (await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses", { tag: "leaky" })).body.addresses.find(
      (a) => a.kind === "alias",
    )!;
    expect((await deliver(w, alias.address)).outcome.kind).toBe("stored");
    await api(w, s.accessToken, "PATCH", `/v1/addresses/${alias.id}`, { disabled: true });
    expect((await deliver(w, alias.address)).rejected).toBeTruthy();
  });

  it("accepts unregistered +tags unless the account only accepts registered aliases", async () => {
    const { w, s, primary } = await setup();
    const tagged = primary.replace("@", "+random@");
    const ok = await deliver(w, tagged);
    expect(ok.outcome.kind).toBe("stored");
    const page = await api<MailPage>(w, s.accessToken, "GET", "/v1/mail?after=0");
    expect(page.body.messages[0]!.plusTag).toBe("random");

    await api(w, s.accessToken, "PUT", "/v1/addresses/settings", { acceptOnlyRegisteredAliases: true });
    expect((await deliver(w, tagged)).rejected).toBeTruthy();
    expect((await deliver(w, primary)).outcome.kind).toBe("stored");
  });

  it("drops mail from blocked senders silently and offers RFC 8058 one-click unsubscribe", async () => {
    const { w, s, primary } = await setup();
    await deliver(w, primary);
    const senders = await api<{ senders: SenderRecord[] }>(w, s.accessToken, "GET", "/v1/senders");
    const sender = senders.body.senders[0]!;
    expect(sender.canOneClickUnsubscribe).toBe(true);
    expect(sender.unsubscribeUrl).toBe("https://example.com/unsub?u=1");

    const unsub = await api<{ method: string; ok: boolean }>(w, s.accessToken, "POST", `/v1/senders/${sender.id}/unsubscribe`);
    expect(unsub.body).toEqual({ method: "one-click", ok: true });
    expect(w.oneClickCalls).toEqual(["https://example.com/unsub?u=1"]);

    await api(w, s.accessToken, "PATCH", `/v1/senders/${sender.id}`, { blocked: true });
    const dropped = await deliver(w, primary);
    expect(dropped.outcome.kind).toBe("dropped");
    expect(dropped.rejected).toBeNull();
  });

  it("falls back to the browser when a sender has no one-click unsubscribe", async () => {
    const { w, s, primary } = await setup();
    await deliver(w, primary, RAW("x"), { ...HEADERS, "list-id": "Other <other.example>", "list-unsubscribe-post": "" });
    const sender = (await api<{ senders: SenderRecord[] }>(w, s.accessToken, "GET", "/v1/senders")).body.senders[0]!;
    const unsub = await api<{ method: string; url: string }>(w, s.accessToken, "POST", `/v1/senders/${sender.id}/unsubscribe`);
    expect(unsub.body).toMatchObject({ method: "browser", url: "https://example.com/unsub?u=1" });
  });

  it("flags Gmail forwarding confirmations and rejects oversized mail", async () => {
    const { w, primary } = await setup();
    const g = await deliver(w, primary, RAW("Gmail Forwarding Confirmation"), { from: "Gmail Team <forwarding-noreply@google.com>", subject: "x" });
    expect(g.outcome).toMatchObject({ kind: "stored", flags: ["gmail-forwarding"] });

    const big = inbound(primary, "x");
    Object.defineProperty(big, "rawSize", { value: 11 * 1024 * 1024 });
    await handleInbound(big, env, { now: w.clock.now });
    expect(big.rejected).toBe("Message too large");
  });

  it("rejects mail for accounts pending deletion", async () => {
    const { w, s, primary } = await setup();
    await api(w, s.accessToken, "DELETE", "/v1/me");
    expect((await deliver(w, primary)).rejected).toBeTruthy();
  });

  it("device cursors only move forward", async () => {
    const { w, s } = await setup();
    await api(w, s.accessToken, "PUT", "/v1/devices/self/cursor", { seq: 10 });
    await api(w, s.accessToken, "PUT", "/v1/devices/self/cursor", { seq: 4 });
    const row = await env.DB.prepare("SELECT mail_cursor FROM devices WHERE id = ?").bind(s.deviceId).first<{ mail_cursor: number }>();
    expect(row!.mail_cursor).toBe(10);
  });
});

describe("cleanup", () => {
  it("purges mail after 30 days, from R2 and D1", async () => {
    const { w, s, primary } = await setup();
    const { outcome } = await deliver(w, primary);
    const id = (outcome as { id: string }).id;
    const key = (await env.DB.prepare("SELECT blob_key FROM messages WHERE id = ?").bind(id).first<{ blob_key: string }>())!.blob_key;
    w.clock.advance(31 * DAY);
    const report = await runCleanup(env, w.deps);
    expect(report.expiredMessages).toBeGreaterThanOrEqual(1);
    expect(await env.MAIL.get(key)).toBeNull();
    expect(await env.DB.prepare("SELECT 1 AS x FROM messages WHERE id = ?").bind(id).first()).toBeNull();
    void s;
  });

  it("retires a rotated primary after the grace period", async () => {
    const { w, primary } = await setup();
    w.clock.advance(31 * DAY);
    const s2 = await signIn(w);
    await api(w, s2.accessToken, "POST", "/v1/addresses/rotate-primary");
    expect((await deliver(w, primary)).outcome.kind).toBe("stored");
    w.clock.advance(15 * DAY);
    await runCleanup(env, w.deps);
    expect(w.rules.size).toBe(1);
    expect((await deliver(w, primary)).rejected).toBeTruthy();
  });

  it("hard-deletes accounts 7 days after a deletion request, keeping tombstones", async () => {
    const { w, s, primary } = await setup();
    await deliver(w, primary);
    await api(w, s.accessToken, "DELETE", "/v1/me");
    w.clock.advance(8 * DAY);
    const report = await runCleanup(env, w.deps);
    expect(report.deletedUsers).toBeGreaterThanOrEqual(1);
    expect(await env.DB.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(s.user.id).first()).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE user_id = ?").bind(s.user.id).first<{ n: number }>()).toEqual({ n: 0 });
    expect(w.rules.size).toBe(0);
    const local = primary.split("@")[0]!;
    expect(await env.DB.prepare("SELECT 1 AS x FROM address_tombstones WHERE local_part = ?").bind(local).first()).not.toBeNull();
  });
});
