import { BookOpen } from "lucide-react";
import { Button, Icon, Switch, cx } from "@read/ui";
import type { UpdateState } from "../../shared/contracts";
import { AgentMarkdown } from "./AgentMarkdown";
import { SavedIndicator, SettingsGroup, SettingsRow } from "./SettingsLayout";
import { updateStore, useUpdateStore } from "./updateStore";

// Settings › About: app identity card, update state with its single primary next step, and
// automatic-check preference. Shares the global updateStore with the sidebar banner.

export const NOTES_LINES = 12;
export const APP_NAME = "Quire";

export interface AboutSectionProps {
  /** The bridge's version, shown until the update state names the running one. */
  version: string;
  autoCheck: boolean | undefined;
  disabled: boolean;
  onAutoCheck: (value: boolean) => void;
  autoCheckError?: string | undefined;
  autoCheckNote?: string | undefined;
  onOpenLink: (url: string) => void;
}

/** The first lines of the release notes, with a marker when there are more. */
export function clipNotes(notes: string, lines = NOTES_LINES): string {
  const all = notes.split("\n");
  return all.length > lines ? `${all.slice(0, lines).join("\n")}\n…` : notes;
}

function statusLine(state: UpdateState | undefined): string {
  if (!state) return "Reading the update state…";
  switch (state.phase) {
    case "idle": return "Not checked yet.";
    case "checking": return "Checking…";
    case "up-to-date": return "You're on the latest alpha.";
    case "available": return `v${state.latest} is available`;
    case "downloading": return `Downloading v${state.latest}… ${Math.round(state.percent)}%`;
    case "ready": return `v${state.latest} is downloaded. Restart to update.`;
    case "saved": return `v${state.latest} is in Downloads. Open it and drag Quire to Applications.`;
    case "error": return state.message;
  }
}

function statusDotClass(state: UpdateState | undefined): string {
  if (!state || state.phase === "idle") return "bg-label-4";
  if (state.phase === "error") return "bg-red";
  if (state.phase === "up-to-date" || state.phase === "ready") return "bg-green";
  return "bg-accent";
}

const checkLabel = (state: UpdateState | undefined) => (state?.phase === "error" ? "Retry" : "Check for updates");

export function AboutSection({ version, autoCheck, disabled, onAutoCheck, autoCheckError, autoCheckNote, onOpenLink }: AboutSectionProps) {
  const { state, actionError } = useUpdateStore();
  const busy = state?.phase === "checking" || state?.phase === "downloading";
  const canCheck = state !== undefined && !busy && state.phase !== "ready" && state.phase !== "saved";
  const isError = state?.phase === "error";

  return (
    <div className="grid gap-5">
      <div className="flex items-center justify-between gap-4 rounded-card border border-separator bg-content px-5 py-4">
        <div className="flex min-w-0 flex-1 items-center gap-3.5">
          <div className="grid size-11 shrink-0 place-items-center rounded-[12px] bg-accent-soft text-accent-text ring-1 ring-separator-soft">
            <Icon of={BookOpen} size="lg" />
          </div>
          <div className="min-w-0">
            <div className="text-[15.5px] font-semibold leading-5 tracking-[-.012em] text-label">
              {APP_NAME} {state?.current ?? version}
            </div>
            <p className="m-0 mt-0.5 text-[12px] leading-[16.5px] text-label-3">
              Local-first reading workbench for papers, feeds, podcasts, and video.
            </p>
          </div>
        </div>
        {canCheck ? (
          <Button size="sm" variant="default" className="shrink-0" onPress={() => void updateStore.check()}>
            {checkLabel(state)}
          </Button>
        ) : null}
      </div>

      <SettingsGroup title="Software update">
        <div className="grid gap-3 px-4 py-3.5">
          <div role="status" aria-live="polite" className="flex flex-wrap items-center justify-between gap-3 text-[13px] text-label">
            <div className="flex min-w-0 items-center gap-2">
              <i aria-hidden="true" className={cx("size-2 shrink-0 rounded-full", statusDotClass(state), busy && "animate-pulse")} />
              <span className={cx("min-w-0 break-words", isError ? "text-red-text" : "font-medium text-label")}>
                {statusLine(state)}
              </span>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {state?.phase === "available" ? (
                <>
                  <Button size="sm" variant="plain" onPress={() => void updateStore.openReleasePage()}>
                    Release notes ↗
                  </Button>
                  {state.canInstall ? (
                    <Button size="sm" variant="primary" onPress={() => void updateStore.install()}>
                      Install and restart
                    </Button>
                  ) : (
                    <Button size="sm" variant="primary" onPress={() => void (state.downloadUrl ? updateStore.download() : updateStore.openReleasePage())}>
                      Download
                    </Button>
                  )}
                </>
              ) : null}
              {state?.phase === "saved" ? (
                <Button size="sm" variant="primary" onPress={() => void updateStore.openDownloaded()}>
                  Open installer
                </Button>
              ) : null}
              {state?.phase === "ready" ? (
                <Button size="sm" variant="primary" onPress={() => void updateStore.install()}>
                  Restart to update
                </Button>
              ) : null}
            </div>
          </div>

          {state?.phase === "downloading" ? (
            <div className="h-1.5 w-full overflow-hidden rounded-pill bg-fill">
              <div
                className="h-full rounded-pill bg-accent transition-[width] duration-200"
                style={{ width: `${Math.max(4, Math.min(100, Math.round(state.percent)))}%` }}
              />
            </div>
          ) : null}

          {actionError ? <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{actionError}</p> : null}

          {state?.phase === "available" && state.notes ? (
            <div className="rounded-control border border-separator-soft bg-content-2 px-3.5 py-2.5">
              <AgentMarkdown text={clipNotes(state.notes)} onOpenLink={onOpenLink} onOpenMaterial={() => undefined} />
            </div>
          ) : null}
        </div>

        <SettingsRow
          label="Check automatically"
          hint="Checks GitHub Releases on launch and once a day."
          badge={<SavedIndicator text={autoCheckError ? undefined : autoCheckNote} />}
          detail={autoCheckError ? <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{autoCheckError}</p> : undefined}
        >
          <Switch
            aria-label="Check for updates automatically"
            isSelected={autoCheck ?? true}
            isDisabled={disabled}
            onChange={onAutoCheck}
          />
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
