import type { ApiErrorCode } from "@read/protocol";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export class ApiFailure extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const fail = (status: ContentfulStatusCode, code: ApiErrorCode, message: string, details?: Record<string, unknown>) =>
  new ApiFailure(status, code, message, details);
