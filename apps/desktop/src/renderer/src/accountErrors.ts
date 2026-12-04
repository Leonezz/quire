import type { AccountErrorInfo } from "../../shared/contracts";

/**
 * Account and mail calls reject with the server's `{ code, message }` as JSON (Tauri passes the
 * Rust error string through). Anything else becomes a generic error with the given fallback.
 */
export function accountErrorOf(cause: unknown, fallback = "That did not go through."): AccountErrorInfo {
  const raw = typeof cause === "string" ? cause : cause instanceof Error ? cause.message : undefined;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<AccountErrorInfo>;
      if (parsed && typeof parsed.code === "string" && typeof parsed.message === "string") return parsed as AccountErrorInfo;
    } catch { /* not JSON: a plain message */ }
    return { code: "UNKNOWN", message: raw };
  }
  return { code: "UNKNOWN", message: fallback };
}
