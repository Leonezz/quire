import { useEffect, useState, useSyncExternalStore } from "react";
import { RefreshCw } from "lucide-react";
import { Button, Icon, cx } from "@read/ui";
import type { UpdateState } from "../../shared/contracts";
import { read } from "./api";
import { applyTheme, loadPrefs } from "./readingPrefs";
import { updateStore, type UpdateStore } from "./updateStore";

export interface NewerSchemaParams {
  found: number;
  supported: number;
}

export function parseNewerSchemaQuery(search: string): NewerSchemaParams | undefined {
  const params = new URLSearchParams(search);
  const rawFound = params.get("newerSchema");
  if (rawFound === null) return undefined;
  const found = Number(rawFound);
  const supported = Number(params.get("supported") ?? "");
  if (!Number.isInteger(found) || found <= 0 || !Number.isInteger(supported) || supported < 0) {
    return undefined;
  }
  return { found, supported };
}

function statusDotClass(state: UpdateState | undefined): string {
  if (!state || state.phase === "idle" || state.phase === "checking") return "bg-accent";
  if (state.phase === "error") return "bg-red";
  if (state.phase === "ready" || state.phase === "saved") return "bg-green";
  if (state.phase === "up-to-date") return "bg-label-3";
  return "bg-accent";
}

function statusLine(state: UpdateState | undefined): string {
  if (!state || state.phase === "idle" || state.phase === "checking") {
    return "Checking for the latest release…";
  }
  switch (state.phase) {
    case "available":
      if (state.canInstall) return `Quire v${state.latest} is ready to install and restart.`;
      if (state.downloadUrl) return `Quire v${state.latest} is available to download.`;
      return `Quire v${state.latest} is available on GitHub Releases.`;
    case "downloading":
      return state.percent >= 100
        ? `Verifying and installing v${state.latest}…`
        : `Downloading v${state.latest}… ${Math.round(state.percent)}%`;
    case "ready":
      return `Restarting into Quire v${state.latest}…`;
    case "saved":
      return `v${state.latest} is in Downloads. Open it and drag Quire to Applications.`;
    case "up-to-date":
      return `No release newer than v${state.current} is published yet.`;
    case "error":
      return state.message;
  }
}

export interface NewerSchemaRecoveryProps extends NewerSchemaParams {
  store?: UpdateStore | undefined;
  version?: string | undefined;
  onQuit?: (() => void) | undefined;
}

export function NewerSchemaRecovery({
  found,
  supported,
  store = updateStore,
  version,
  onQuit,
}: NewerSchemaRecoveryProps) {
  const { state, actionError } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [autoUpdatePending, setAutoUpdatePending] = useState(false);

  useEffect(() => {
    applyTheme(loadPrefs().theme);
  }, []);

  useEffect(() => {
    let active = true;
    void store.start().then(() => {
      if (!active) return;
      const cur = store.getState().state;
      if (!cur || cur.phase === "idle") {
        void store.check();
      }
    });
    return () => {
      active = false;
    };
  }, [store]);

  useEffect(() => {
    if (!autoUpdatePending || !state) return;
    if (state.phase === "available") {
      setAutoUpdatePending(false);
      if (state.canInstall) void store.install();
      else if (state.downloadUrl) void store.download();
      else void store.openReleasePage();
    } else if (state.phase === "error" || state.phase === "up-to-date" || state.phase === "ready" || state.phase === "saved") {
      setAutoUpdatePending(false);
    }
  }, [autoUpdatePending, state, store]);

  const quit = () => {
    if (onQuit) {
      onQuit();
      return;
    }
    if (read.quitApp) {
      void read.quitApp();
      return;
    }
    window.close();
  };

  const handlePrimary = () => {
    if (!state || state.phase === "idle" || state.phase === "checking") {
      setAutoUpdatePending(true);
      if (!state || state.phase === "idle") void store.check();
      return;
    }
    switch (state.phase) {
      case "available":
        if (state.canInstall) void store.install();
        else if (state.downloadUrl) void store.download();
        else void store.openReleasePage();
        break;
      case "ready":
        void store.install();
        break;
      case "saved":
        void store.openDownloaded();
        break;
      case "error":
      case "up-to-date":
        void store.check();
        break;
      case "downloading":
        break;
    }
  };

  const runningVersion = state?.current ?? version ?? read.version;
  const checking = !state || state.phase === "idle" || state.phase === "checking";
  const downloading = state?.phase === "downloading";
  const swapping = (downloading && state.percent >= 100) || state?.phase === "ready";
  const busy = checking || downloading;
  const isError = state?.phase === "error";
  const showFallbackReleasesLink = state?.phase === "error" || state?.phase === "up-to-date";

  let primaryLabel = "Update and restart";
  let primaryDisabled = false;
  if (checking) {
    primaryLabel = autoUpdatePending ? "Checking…" : "Update and restart";
    primaryDisabled = autoUpdatePending;
  } else if (state.phase === "available") {
    if (state.canInstall) primaryLabel = `Update to v${state.latest} and restart`;
    else if (state.downloadUrl) primaryLabel = `Download v${state.latest}`;
    else primaryLabel = "Open release page ↗";
  } else if (state.phase === "downloading") {
    primaryLabel = state.percent >= 100 ? "Installing…" : "Updating…";
    primaryDisabled = true;
  } else if (state.phase === "ready") {
    primaryLabel = "Restart to update";
  } else if (state.phase === "saved") {
    primaryLabel = "Open installer";
  } else if (state.phase === "error") {
    primaryLabel = "Retry";
  } else if (state.phase === "up-to-date") {
    primaryLabel = "Check again";
  }

  return (
    <div className="flex h-screen flex-col select-none bg-window text-label">
      <div className="titlebar-drag h-11 shrink-0" />

      <main className="flex min-h-0 flex-1 flex-col justify-between gap-4 px-6 pb-6 pt-1">
        <div className="grid gap-4">
          <div className="flex items-start gap-3.5">
            <div className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-accent-soft text-accent-text ring-1 ring-separator-soft">
              <Icon of={RefreshCw} size="md" />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <h1 className="m-0 text-[16px] font-semibold leading-5 tracking-[-.014em] text-label">
                Update Quire to open your library
              </h1>
              <p className="m-0 text-[12.5px] leading-[18px] text-label-2">
                Your local library database uses format v{found}, which is newer than Quire {runningVersion} supports (up to v{supported}). Your library data has not been modified.
              </p>
            </div>
          </div>

          <div className="grid gap-2.5 rounded-card border border-separator bg-content px-4 py-3">
            <div role="status" aria-live="polite" className="flex items-center gap-2 text-[12.5px]">
              <i
                aria-hidden="true"
                className={cx("size-2 shrink-0 rounded-full", statusDotClass(state), busy && "animate-pulse")}
              />
              <span className={cx("min-w-0 break-words", isError ? "text-red-text" : "font-medium text-label")}>
                {statusLine(state)}
              </span>
            </div>

            {downloading ? (
              <div className="h-1.5 w-full overflow-hidden rounded-pill bg-fill">
                <div
                  className="h-full rounded-pill bg-accent transition-[width] duration-200"
                  style={{ width: `${Math.max(4, Math.min(100, Math.round(state.percent)))}%` }}
                />
              </div>
            ) : null}

            {actionError ? (
              <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">
                {actionError}
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {showFallbackReleasesLink ? (
              <Button size="sm" variant="plain" onPress={() => void store.openReleasePage()}>
                Open releases ↗
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="default" isDisabled={swapping} onPress={quit}>
              Quit
            </Button>
            <Button size="sm" variant="primary" isDisabled={primaryDisabled} onPress={handlePrimary}>
              {primaryLabel}
            </Button>
          </div>
        </div>
      </main>
    </div>
  );
}
