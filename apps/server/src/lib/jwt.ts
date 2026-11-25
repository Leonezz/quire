// Minimal EdDSA (Ed25519) JWT for short-lived access tokens.
import { b64urlDecode, b64urlEncode } from "./crypto";

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface AccessClaims {
  sub: string; // user id
  did: string; // device id
  iat: number;
  exp: number;
}

const keyCache = new Map<string, Promise<{ priv: CryptoKey; pub: CryptoKey }>>();

function keysFrom(privateJwk: string): Promise<{ priv: CryptoKey; pub: CryptoKey }> {
  let cached = keyCache.get(privateJwk);
  if (!cached) {
    cached = (async () => {
      const jwk = JSON.parse(privateJwk) as JsonWebKey;
      const priv = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
      const { d: _d, key_ops: _ops, ...pubJwk } = jwk;
      const pub = await crypto.subtle.importKey("jwk", pubJwk, { name: "Ed25519" }, false, ["verify"]);
      return { priv, pub };
    })();
    keyCache.set(privateJwk, cached);
  }
  return cached;
}

const HEADER = b64urlEncode(enc.encode(JSON.stringify({ alg: "EdDSA", typ: "JWT" })));

export async function signAccessToken(privateJwk: string, claims: AccessClaims): Promise<string> {
  const { priv } = await keysFrom(privateJwk);
  const payload = b64urlEncode(enc.encode(JSON.stringify(claims)));
  const input = `${HEADER}.${payload}`;
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", priv, enc.encode(input)));
  return `${input}.${b64urlEncode(sig)}`;
}

export type VerifyResult = { ok: true; claims: AccessClaims } | { ok: false; reason: "malformed" | "signature" | "expired" };

export async function verifyAccessToken(privateJwk: string, token: string, nowSec: number): Promise<VerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== HEADER) return { ok: false, reason: "malformed" };
  const [h, p, s] = parts as [string, string, string];
  const { pub } = await keysFrom(privateJwk);
  let valid = false;
  try {
    valid = await crypto.subtle.verify("Ed25519", pub, b64urlDecode(s), enc.encode(`${h}.${p}`));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!valid) return { ok: false, reason: "signature" };
  let claims: AccessClaims;
  try {
    claims = JSON.parse(dec.decode(b64urlDecode(p))) as AccessClaims;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (typeof claims.exp !== "number" || claims.exp <= nowSec) return { ok: false, reason: "expired" };
  return { ok: true, claims };
}
