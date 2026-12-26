import { contentDocumentSchema, type ContentDocument } from "./document";
import { readerPlanSchema, type ReaderPlan } from "./plan";
import { validateSemantics } from "./semantic";
import { validateReaderPlan } from "./plan-validation";
import { decode, OUTPUT_LIMITS, type DecodeResult } from "./decode";

export * from "./document";
export * from "./projection";
export { compileReaderPlan, ReaderCompileError, type CompiledReader, type ReaderOptions } from "./compiler";
export { writeMarkdown, writePlainText, writeTypst, TextWriterError, type TextOutput, type TextWriterOptions, type TypstOptions } from "./writers";
export { PLAN_SCHEMA, readerPlanSchema, type ReaderPlan } from "./plan";
export { CONTENT_LIMITS, type DecodeResult } from "./decode";
export { validateReaderPlan } from "./plan-validation";
export { validateReaderProjection } from "./reader-map";
export { validateSemantics, walkContent, isInlineImageUrl, isFigureUrl, isWebUrl, type ContentNode } from "./semantic";

export function decodeDocument(input: unknown): DecodeResult<ContentDocument> {
  return decode(contentDocumentSchema, input, validateSemantics);
}

export function decodeReaderPlan(input: unknown): DecodeResult<ReaderPlan> {
  return decode(readerPlanSchema, input, validateReaderPlan, OUTPUT_LIMITS);
}
