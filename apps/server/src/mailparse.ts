// Cheap header parsing for the inbound path. No MIME body parsing here: the
// Worker must stay well inside the Free plan's 10 ms CPU budget (see design doc).
import type { AuthVerdict, MailAuthResults } from "@read/protocol";

/** "Ann Writer" <ann@example.com>  →  { name: "Ann Writer", address: "ann@example.com" } */
export function parseFrom(raw: string | null): { name: string; address: string } {
  const value = (raw ?? "").trim();
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(value);
  if (angle) {
    const name = value
      .slice(0, angle.index)
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .replace(/\\"/g, '"')
      .trim();
    return { name: decodeEncodedWords(name), address: angle[1]!.toLowerCase() };
  }
  const bare = /([^\s<>"]+@[^\s<>"]+)/.exec(value);
  return { name: "", address: (bare?.[1] ?? "").toLowerCase() };
}

/** True when a List-Id description is empty or an opaque ESP identifier (e.g. Mailchimp hash + "mc list"). */
export function isOpaqueListName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  const stripped = trimmed.replace(/\s*(mc\s*)?list$/i, "").trim();
  return stripped.length >= 12 && /^[0-9a-f]+$/i.test(stripped);
}

/** List-Id: Stratechery <stratechery.list-id.example.com> → stratechery.list-id.example.com */
export function parseListId(raw: string | null): { id: string; name: string } | null {
  if (!raw) return null;
  const m = /<([^<>]+)>/.exec(raw);
  const id = (m?.[1] ?? raw).trim().toLowerCase();
  if (!id) return null;
  const rawName = m ? raw.slice(0, m.index).trim().replace(/^"(.*)"$/, "$1") : "";
  const decoded = decodeEncodedWords(rawName);
  return { id, name: isOpaqueListName(decoded) ? "" : decoded };
}

const VERDICTS: readonly AuthVerdict[] = ["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror"];

/** Reads spf= / dkim= / dmarc= from Authentication-Results (first occurrence of each). */
export function parseAuthResults(raw: string | null): MailAuthResults {
  const pick = (method: string): AuthVerdict => {
    const m = new RegExp(`\\b${method}=([a-z]+)`, "i").exec(raw ?? "");
    const v = m?.[1]?.toLowerCase() as AuthVerdict | undefined;
    return v && VERDICTS.includes(v) ? v : "unknown";
  };
  return { spf: pick("spf"), dkim: pick("dkim"), dmarc: pick("dmarc") };
}

/** Splits an envelope recipient into base local part, optional +tag and domain. */
export function parseRecipient(rcpt: string): { local: string; tag: string | null; domain: string } | null {
  const at = rcpt.lastIndexOf("@");
  if (at <= 0) return null;
  const localFull = rcpt.slice(0, at).toLowerCase();
  const domain = rcpt.slice(at + 1).toLowerCase();
  const plus = localFull.indexOf("+");
  if (plus === 0) return null;
  return plus > 0 ? { local: localFull.slice(0, plus), tag: localFull.slice(plus + 1) || null, domain } : { local: localFull, tag: null, domain };
}

/** RFC 2047 encoded words (=?utf-8?B?...?= / =?utf-8?Q?...?=); unknown charsets are left as-is. */
export function decodeEncodedWords(s: string): string {
  return s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=(\s+(?==\?))?/g, (whole, charset: string, enc: string, text: string) => {
    try {
      let bytes: Uint8Array;
      if (enc.toUpperCase() === "B") {
        const bin = atob(text);
        bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      } else {
        const q = text.replace(/_/g, " ");
        const out: number[] = [];
        for (let i = 0; i < q.length; i++) {
          if (q[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(q.slice(i + 1, i + 3))) {
            out.push(parseInt(q.slice(i + 1, i + 3), 16));
            i += 2;
          } else out.push(q.charCodeAt(i));
        }
        bytes = Uint8Array.from(out);
      }
      return new TextDecoder(charset.toLowerCase()).decode(bytes);
    } catch {
      return whole;
    }
  });
}

/** First https URL in List-Unsubscribe, and whether RFC 8058 one-click is advertised. */
export function unsubscribeOptions(listUnsubscribe: string | null, listUnsubscribePost: string | null) {
  const urls = [...(listUnsubscribe ?? "").matchAll(/<([^<>]+)>/g)].map((m) => m[1]!.trim());
  const https = urls.find((u) => /^https:\/\//i.test(u)) ?? null;
  const oneClick = !!https && /List-Unsubscribe=One-Click/i.test(listUnsubscribePost ?? "");
  return { https, oneClick };
}
