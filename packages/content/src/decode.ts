import type { ZodType } from "zod";
import { utf8ByteCount } from "./identity";

export type DecodeResult<T> =
  | { ok: true; value: T }
  | { ok: false; stage: "budget" | "json" | "structure" | "semantic"; errors: string[] };

export const CONTENT_LIMITS = Object.freeze({
  maxBytes: 8 * 1024 * 1024, maxDepth: 96, maxRecords: 100_000,
  // A 2 MiB decoded inline image needs more than 2 MiB of Base64.
  maxStringBytes: 3 * 1024 * 1024,
});
type Limits = { [K in keyof typeof CONTENT_LIMITS]: number };
export const OUTPUT_LIMITS: Limits = { ...CONTENT_LIMITS, maxBytes: 32 * 1024 * 1024, maxRecords: 600_000 };

// Bound the JSON *before* recursive structure validation, including opaque extension payloads.
// Counting every occurrence also bounds a caller supplying shared subtrees instead of JSON.
function bounded(root: unknown, limits: Limits, encoded: boolean): boolean {
  let records = 0;
  let entries = 0;
  let bytes = 0;
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 1 }];
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (depth > limits.maxDepth || bytes > limits.maxBytes) return false;
    if (typeof value === "string") {
      if (value.length > limits.maxStringBytes) return false;
      if (!encoded || value.length * 3 > limits.maxStringBytes) {
        const length = utf8ByteCount(value);
        if (length > limits.maxStringBytes) return false;
        bytes += length;
      }
    } else if (value && typeof value === "object") {
      if (++records > limits.maxRecords) return false;
      const array = Array.isArray(value);
      if (array && value.length > limits.maxRecords) return false;
      if (!encoded && !array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
      const keys = Object.keys(value);
      if (array && keys.length !== value.length) return false;
      entries += keys.length;
      if (entries > limits.maxRecords * 12) return false;
      for (const key of keys) {
        if (key === "__proto__" || key.length > limits.maxStringBytes) return false;
        if (!encoded) {
          if (key === "toJSON" || Object.getOwnPropertyDescriptor(value, key)?.get) return false;
          bytes += key.length;
        }
        stack.push({ value: (value as Record<string, unknown>)[key], depth: depth + 1 });
      }
    } else if (value !== null && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
      return false;
    }
  }
  if (encoded) return true;
  return bytes <= limits.maxBytes && utf8ByteCount(JSON.stringify(root)) <= limits.maxBytes;
}

export function decode<T>(
  schema: ZodType<T>, input: unknown, check: (value: T) => string[], limits: Limits = CONTENT_LIMITS,
): DecodeResult<T> {
  const exceeded: DecodeResult<T> = { ok: false, stage: "budget", errors: ["payload-limit"] };
  try {
    let value = input;
    const encoded = typeof input === "string";
    if (encoded) {
      if (input.length > limits.maxBytes || utf8ByteCount(input) > limits.maxBytes) return exceeded;
      value = JSON.parse(input) as unknown;
    }
    if (!bounded(value, limits, encoded)) return exceeded;
    const result = schema.safeParse(value);
    if (!result.success) {
      const issue = result.error.issues[0];
      return { ok: false, stage: "structure", errors: ["schema", ...(issue ? [issue.path.join(".")] : [])] };
    }
    const errors = check(result.data);
    return errors.length ? { ok: false, stage: "semantic", errors } : { ok: true, value: result.data };
  } catch {
    return { ok: false, stage: "json", errors: ["invalid-json"] };
  }
}
