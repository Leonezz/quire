// Small crypto and encoding helpers on top of WebCrypto (no Node APIs).

const enc = new TextEncoder();

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  return b64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  return b64Decode(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
}

export function b64Encode(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function b64Decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomToken(bytes = 32): string {
  return b64urlEncode(randomBytes(bytes));
}

export function newId(): string {
  return b64urlEncode(randomBytes(12));
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const input = typeof data === "string" ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const d = await sha256(data);
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** RFC 7636 S256 code challenge. */
export async function pkceChallenge(verifier: string): Promise<string> {
  return b64urlEncode(await sha256(verifier));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Mail at-rest encryption: per-user key = HKDF-SHA256(master, salt = user id).
// Blob layout: 0x01 | 12-byte IV | AES-256-GCM ciphertext+tag. AAD = blob key.
// ---------------------------------------------------------------------------

const BLOB_VERSION = 1;

async function userKey(masterKeyB64: string, userId: string): Promise<CryptoKey> {
  const master = await crypto.subtle.importKey("raw", b64Decode(masterKeyB64), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(userId), info: enc.encode("quire-mail-v1") },
    master,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function sealBlob(masterKeyB64: string, userId: string, blobKey: string, plain: Uint8Array): Promise<Uint8Array> {
  const key = await userKey(masterKeyB64, userId);
  const iv = randomBytes(12);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(blobKey) }, key, plain),
  );
  const out = new Uint8Array(1 + iv.length + ct.length);
  out[0] = BLOB_VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + iv.length);
  return out;
}

export async function openBlob(masterKeyB64: string, userId: string, blobKey: string, sealed: Uint8Array): Promise<Uint8Array> {
  if (sealed[0] !== BLOB_VERSION) throw new Error(`Unknown blob version ${sealed[0]}`);
  const key = await userKey(masterKeyB64, userId);
  const iv = sealed.subarray(1, 13);
  const ct = sealed.subarray(13);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(blobKey) }, key, ct),
  );
}
