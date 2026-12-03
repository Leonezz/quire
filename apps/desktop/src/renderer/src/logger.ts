import { invoke } from "@tauri-apps/api/core";

export type LogLevel = "debug" | "info" | "warn" | "error";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function emitClientLog(
  level: LogLevel,
  scope: string,
  message: string,
  fields?: Record<string, unknown>,
): void {
  if (!isTauriRuntime()) return;
  void invoke("client_log", {
    level,
    scope,
    message,
    ...(fields ? { fields } : {}),
  }).catch(() => undefined);
}

export interface ScopedLogger {
  debug: (message: string, fields?: Record<string, unknown>) => void;
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
}

export function createLogger(scope: string): ScopedLogger {
  return {
    debug: (msg, fields) => emitClientLog("debug", scope, msg, fields),
    info: (msg, fields) => emitClientLog("info", scope, msg, fields),
    warn: (msg, fields) => emitClientLog("warn", scope, msg, fields),
    error: (msg, fields) => emitClientLog("error", scope, msg, fields),
  };
}

let diagnosticsInstalled = false;

/** Forwards WebKit CSP violations, uncaught exceptions, and unhandled rejections into backend `tracing`. */
export function installRendererDiagnostics(): void {
  if (diagnosticsInstalled || typeof window === "undefined" || !isTauriRuntime()) return;
  diagnosticsInstalled = true;
  const sysLog = createLogger("window");

  window.addEventListener("securitypolicyviolation", (e) => {
    sysLog.error("CSP violation blocked resource", {
      directive: e.effectiveDirective || e.violatedDirective,
      blockedUri: e.blockedURI,
      sourceFile: e.sourceFile,
      lineNumber: e.lineNumber,
    });
  });

  window.addEventListener("error", (e) => {
    sysLog.error("Uncaught window error", {
      message: e.message,
      filename: e.filename,
      lineno: e.lineno,
      colno: e.colno,
    });
  });

  window.addEventListener("unhandledrejection", (e) => {
    const reason =
      e.reason instanceof Error
        ? `${e.reason.name}: ${e.reason.message}`
        : String(e.reason);
    sysLog.error("Unhandled promise rejection", { reason });
  });
}
