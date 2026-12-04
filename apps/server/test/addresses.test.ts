import type { AddressesResponse } from "@read/protocol";
import { describe, expect, it } from "vitest";
import { generateLocalPart } from "../src/addresses";
import { DAY } from "../src/lib/time";
import { api, env, newGithubUser, signIn, world } from "./helpers";

type Err = { error: { code: string; details?: Record<string, unknown> } };

describe("addresses", () => {
  it("generates readable, unguessable local parts", () => {
    for (let i = 0; i < 50; i++) expect(generateLocalPart()).toMatch(/^[a-z]+-[a-z]+\.[a-km-np-z2-9]{6}$/);
  });

  it("enabling mail allocates one primary and one routing rule", async () => {
    const w = world();
    const s = await signIn(w);
    const res = await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/enable");
    expect(res.status).toBe(201);
    expect(res.body.addresses).toHaveLength(1);
    expect(res.body.addresses[0]!.kind).toBe("primary");
    expect(res.body.addresses[0]!.address).toMatch(/@quire\.zhuwenq\.cc$/);
    expect([...w.rules.values()]).toEqual([res.body.addresses[0]!.address]);
    expect(res.body.limits.activeAddresses).toBe(5);
    expect((await api<Err>(w, s.accessToken, "POST", "/v1/addresses/enable")).body.error.code).toBe("MAIL_ALREADY_ENABLED");
    expect((await api<{ mailEnabled: boolean }>(w, s.accessToken, "GET", "/v1/me")).body.mailEnabled).toBe(true);
  });

  it("aliases are +tags on the primary and never create routing rules", async () => {
    const w = world();
    const s = await signIn(w);
    const primary = (await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/enable")).body.addresses[0]!.address;
    const res = await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses", { tag: "Stratechery", label: "Stratechery" });
    expect(res.status).toBe(201);
    const alias = res.body.addresses.find((a) => a.kind === "alias")!;
    expect(alias.address).toBe(primary.replace("@", "+stratechery@"));
    expect(w.rules.size).toBe(1);
    expect((await api<Err>(w, s.accessToken, "POST", "/v1/addresses", { tag: "stratechery" })).body.error.code).toBe("ALIAS_TAKEN");
    expect((await api<Err>(w, s.accessToken, "POST", "/v1/addresses", { tag: "bad tag!" })).status).toBe(400);
  });

  it("caps active addresses at 5 and creations at 10 per 30 days", async () => {
    const w = world();
    const s = await signIn(w);
    await api(w, s.accessToken, "POST", "/v1/addresses/enable");
    let last: AddressesResponse | null = null;
    for (const tag of ["a1", "a2", "a3", "a4"]) {
      const r = await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses", { tag });
      expect(r.status).toBe(201);
      last = r.body;
    }
    expect(last!.usage.active).toBe(5);
    const sixth = await api<Err>(w, s.accessToken, "POST", "/v1/addresses", { tag: "a5" });
    expect(sixth.status).toBe(409);
    expect(sixth.body.error.code).toBe("ADDRESS_LIMIT");
    expect(sixth.body.error.details).toMatchObject({ usage: { active: 5, createdLast30Days: 5 } });

    // Disabling frees an active slot but not the creation quota.
    const list = (await api<AddressesResponse>(w, s.accessToken, "GET", "/v1/addresses")).body;
    const churn = async () => {
      const alias = (await api<AddressesResponse>(w, s.accessToken, "GET", "/v1/addresses")).body.addresses.find(
        (a) => a.kind === "alias" && !a.disabledAt,
      )!;
      await api(w, s.accessToken, "PATCH", `/v1/addresses/${alias.id}`, { disabled: true });
    };
    expect(list.usage.createdLast30Days).toBe(5);
    for (let i = 0; i < 5; i++) {
      await churn();
      expect((await api(w, s.accessToken, "POST", "/v1/addresses", { tag: `b${i}` })).status).toBe(201);
    }
    await churn();
    const eleventh = await api<Err>(w, s.accessToken, "POST", "/v1/addresses", { tag: "c0" });
    expect(eleventh.body.error.code).toBe("ADDRESS_LIMIT");

    w.clock.advance(31 * DAY);
    // Re-signing would be needed for a real client; here the access token is re-issued via a new sign-in.
    const s2 = await signIn(w);
    expect((await api(w, s2.accessToken, "POST", "/v1/addresses", { tag: "c0" })).status).toBe(201);
  });

  it("disabled addresses cannot be re-enabled, and a disabled alias tag cannot be reused", async () => {
    const w = world();
    const s = await signIn(w);
    await api(w, s.accessToken, "POST", "/v1/addresses/enable");
    const alias = (await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses", { tag: "leaky" })).body.addresses.find(
      (a) => a.kind === "alias",
    )!;
    await api(w, s.accessToken, "PATCH", `/v1/addresses/${alias.id}`, { disabled: true });
    expect((await api(w, s.accessToken, "PATCH", `/v1/addresses/${alias.id}`, { disabled: false })).status).toBe(409);
    expect((await api<Err>(w, s.accessToken, "POST", "/v1/addresses", { tag: "leaky" })).body.error.code).toBe("ALIAS_TAKEN");
  });

  it("disabling the primary deletes its rule and tombstones the local part", async () => {
    const w = world();
    const s = await signIn(w);
    const primary = (await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/enable")).body.addresses[0]!;
    await api(w, s.accessToken, "PATCH", `/v1/addresses/${primary.id}`, { disabled: true });
    expect(w.rules.size).toBe(0);
    const local = primary.address.split("@")[0]!;
    expect(await env.DB.prepare("SELECT 1 AS x FROM address_tombstones WHERE local_part = ?").bind(local).first()).not.toBeNull();
    expect((await api<{ mailEnabled: boolean }>(w, s.accessToken, "GET", "/v1/me")).body.mailEnabled).toBe(false);
  });

  it("new GitHub accounts get reduced limits", async () => {
    const w = world();
    newGithubUser(w, new Date(w.clock.t.getTime() - 2 * DAY).toISOString());
    const s = await signIn(w);
    const res = await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/enable");
    expect(res.body.limits.activeAddresses).toBe(2);
    expect(res.body.limits.creationsPer30Days).toBe(4);
    expect((await api(w, s.accessToken, "POST", "/v1/addresses", { tag: "one" })).status).toBe(201);
    expect((await api<Err>(w, s.accessToken, "POST", "/v1/addresses", { tag: "two" })).body.error.code).toBe("ADDRESS_LIMIT");
  });

  it("refuses to hand out addresses when routing is not configured (they would never receive mail)", async () => {
    const w = world();
    w.deps.routing = { configured: false, createRule: async () => null, deleteRule: async () => {} };
    const s = await signIn(w);
    const res = await api<Err>(w, s.accessToken, "POST", "/v1/addresses/enable");
    expect(res.status).toBe(503);
    const dev = await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/enable", undefined, { ROUTING_MODE: "none" });
    expect(dev.status).toBe(201);
  });

  it("stops enabling mail when the routing-rule budget is used up", async () => {
    const w = world();
    const s = await signIn(w);
    const used = (await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM addresses WHERE kind = 'primary' AND disabled_at IS NULL AND routing_rule_id IS NOT NULL",
    ).first<{ n: number }>())!.n;
    const res = await api<Err>(w, s.accessToken, "POST", "/v1/addresses/enable", undefined, { ROUTING_RULE_BUDGET: String(used) });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("MAIL_CAPACITY_FULL");
    expect(w.rules.size).toBe(0);
  });

  it("rotates the primary at most every 30 days, keeping the old one for 14 days and moving aliases", async () => {
    const w = world();
    let s = await signIn(w);
    const first = (await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/enable")).body.addresses[0]!;
    await api(w, s.accessToken, "POST", "/v1/addresses", { tag: "news" });
    const tooSoon = await api<Err>(w, s.accessToken, "POST", "/v1/addresses/rotate-primary");
    expect(tooSoon.body.error.code).toBe("ROTATION_TOO_SOON");

    w.clock.advance(31 * DAY);
    s = await signIn(w);
    const rotated = await api<AddressesResponse>(w, s.accessToken, "POST", "/v1/addresses/rotate-primary");
    expect(rotated.status).toBe(201);
    const active = rotated.body.addresses.filter((a) => !a.disabledAt && !a.retiresAt);
    const newPrimary = active.find((a) => a.kind === "primary")!;
    expect(newPrimary.address).not.toBe(first.address);
    expect(active.find((a) => a.kind === "alias")!.address).toBe(newPrimary.address.replace("@", "+news@"));
    const old = rotated.body.addresses.find((a) => a.id === first.id)!;
    expect(old.retiresAt).toBe(new Date(w.clock.t.getTime() + 14 * DAY).toISOString());
    expect(w.rules.size).toBe(2);
    // The moved alias does not count as a new creation.
    expect(rotated.body.usage.createdLast30Days).toBe(1);
    expect(rotated.body.usage.active).toBe(2);
  });
});
