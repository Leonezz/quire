import { describe, expect, it } from "vitest";
import { decodeEncodedWords, isOpaqueListName, parseAuthResults, parseFrom, parseListId, parseRecipient, unsubscribeOptions } from "../src/mailparse";

describe("mail header parsing", () => {
  it("parses From with display names, quotes and encoded words", () => {
    expect(parseFrom('"Ben Thompson" <Email@Stratechery.com>')).toEqual({ name: "Ben Thompson", address: "email@stratechery.com" });
    expect(parseFrom("=?utf-8?B?6Ziu5LiA5bOw?= <yifeng@example.com>")).toEqual({ name: "阮一峰", address: "yifeng@example.com" });
    expect(parseFrom("plain@example.com")).toEqual({ name: "", address: "plain@example.com" });
    expect(parseFrom(null)).toEqual({ name: "", address: "" });
  });

  it("parses List-Id", () => {
    expect(parseListId("Lil'Log <lillog.substack.com>")).toEqual({ id: "lillog.substack.com", name: "Lil'Log" });
    expect(parseListId("Stratechery <stratechery.list-id.example.com>")).toEqual({ id: "stratechery.list-id.example.com", name: "Stratechery" });
    expect(parseListId('"fd84c1c757e02889a9b08d289mc list" <fd84c1c757e02889a9b08d289.mc.list-manage.com>')).toEqual({
      id: "fd84c1c757e02889a9b08d289.mc.list-manage.com",
      name: "",
    });
    expect(parseListId("<bare.example.com>")).toEqual({ id: "bare.example.com", name: "" });
    expect(parseListId(null)).toBeNull();
    expect(isOpaqueListName("fd84c1c757e02889a9b08d289mc list")).toBe(true);
    expect(isOpaqueListName("Stratechery")).toBe(false);
  });

  it("reads SPF / DKIM / DMARC verdicts", () => {
    expect(parseAuthResults("mx; spf=pass smtp.mailfrom=x; dkim=fail; dmarc=none")).toEqual({ spf: "pass", dkim: "fail", dmarc: "none" });
    expect(parseAuthResults(null)).toEqual({ spf: "unknown", dkim: "unknown", dmarc: "unknown" });
  });

  it("splits recipients into base, +tag and domain", () => {
    expect(parseRecipient("Quiet-River.K7M2QA+News@Quire.zhuwenq.cc")).toEqual({ local: "quiet-river.k7m2qa", tag: "news", domain: "quire.zhuwenq.cc" });
    expect(parseRecipient("a@b")).toEqual({ local: "a", tag: null, domain: "b" });
    expect(parseRecipient("+x@b")).toBeNull();
    expect(parseRecipient("nope")).toBeNull();
  });

  it("decodes Q and B encoded words and leaves unknown charsets alone", () => {
    expect(decodeEncodedWords("=?UTF-8?Q?Caf=C3=A9_au_lait?=")).toBe("Café au lait");
    expect(decodeEncodedWords("=?utf-8?B?5ZGo?= =?utf-8?B?5YiK?=")).toBe("周刊");
    expect(decodeEncodedWords("=?x-unknown?B?AAAA?=")).toBe("=?x-unknown?B?AAAA?=");
  });

  it("finds one-click unsubscribe only with an https URL and the RFC 8058 header", () => {
    expect(unsubscribeOptions("<mailto:a@b>, <https://x.example/u>", "List-Unsubscribe=One-Click")).toEqual({ https: "https://x.example/u", oneClick: true });
    expect(unsubscribeOptions("<mailto:a@b>", "List-Unsubscribe=One-Click")).toEqual({ https: null, oneClick: false });
    expect(unsubscribeOptions("<https://x.example/u>", null)).toEqual({ https: "https://x.example/u", oneClick: false });
  });
});
