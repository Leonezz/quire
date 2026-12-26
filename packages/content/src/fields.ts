import { z } from "zod";

// Shared wire primitives only. The plan entry point must not transitively load document logic.
export const id = z.string().max(96).regex(/^[a-zA-Z][a-zA-Z0-9_.:-]*$/u);
export const tag = z.string().max(128).regex(/^[a-z][a-z0-9_.-]*$/u);
export const nonEmpty = z.string().min(1);
export const direction = z.enum(["ltr", "rtl", "auto"]);
export const positive = z.int().positive();
export const count = z.int().nonnegative();
export const uniqueIds = z.array(id).refine((values) => new Set(values).size === values.length);
export type Id = z.infer<typeof id>;
export type Dir = z.infer<typeof direction>;
