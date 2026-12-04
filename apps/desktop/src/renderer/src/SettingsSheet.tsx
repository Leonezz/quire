import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  Copy,
  Flag,
  HardDrive,
  Info,
  Keyboard,
  Mic,
  RotateCcw,
  Rss,
  Sparkles,
  User,
  X,
} from "lucide-react";
import {
  Button,
  Kbd,
  NumberField,
  Search,
  Segment,
  Segmented,
  Sheet,
  SheetWindow,
  Sidebar,
  SidebarItem,
  SidebarSection,
  Switch,
  TextField,
  cx,
} from "@read/ui";
import type {
  AgentStatus,
  AsrModelDownloadProgress,
  AsrModelStatus,
  AsrProvider,
  Settings,
  SettingsPatch,
  StorageUsage,
} from "../../shared/contracts";
import { AboutSection } from "./AboutSection";
import { AccountSection } from "./AccountSection";
import { FeedbackSection } from "./FeedbackSection";
import { agentStore, needsSignIn, useAgentStatus } from "./agentStore";
import { read } from "./api";
import { bytesLabel } from "./InfoFacts";
import { KEYBOARD_MAP } from "./keyboardMap";
import { DEFAULT_PREFS, useReadingPrefs } from "./readingPrefs";
import { ReadingSettingsPane, isDefaultReadingPrefs } from "./ReadingSettings";
import { SavedIndicator, SettingsFieldRow, SettingsGroup, SettingsRow, StatusBadge } from "./SettingsLayout";
import { useUpdateStore } from "./updateStore";

type Patch = SettingsPatch;
type Field = keyof Patch;
/** The one-line privacy note of the Jev judge, from the Settings contract. */
export const JEV_PRIVACY_NOTE =
  "Jev refines the blocks the rules are unsure about over the network; the page text of those blocks leaves the machine.";
type FieldErrors = Partial<Record<Field, string>>;
export type SettingsSection =
  | "reading"
  | "sources"
  | "account"
  | "agent"
  | "transcription"
  | "storage"
  | "feedback"
  | "keyboard"
  | "about";

interface SectionMeta {
  id: SettingsSection;
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  group: "preferences" | "intelligence" | "system";
}

const SECTIONS: SectionMeta[] = [
  { id: "reading", title: "Reading", subtitle: "Theme, typography, and page geometry", icon: <BookOpen />, group: "preferences" },
  { id: "sources", title: "Sources", subtitle: "Feed refresh cadence and site sessions", icon: <Rss />, group: "preferences" },
  { id: "account", title: "Account", subtitle: "GitHub sign-in, newsletter addresses, and signed-in Macs", icon: <User />, group: "preferences" },
  { id: "agent", title: "Agent", subtitle: "Local Codex runtime and PDF reflow judge", icon: <Sparkles />, group: "intelligence" },
  { id: "transcription", title: "Transcription", subtitle: "Speech-to-text provider and local Whisper weights", icon: <Mic />, group: "intelligence" },
  { id: "storage", title: "Storage", subtitle: "Local library footprint, media cache, and retention", icon: <HardDrive />, group: "system" },
  { id: "feedback", title: "Feedback", subtitle: "Saved rendering reports and diagnostic bundles", icon: <Flag />, group: "system" },
  { id: "keyboard", title: "Keyboard", subtitle: "Shortcuts across the library, inbox, and reader", icon: <Keyboard />, group: "system" },
  { id: "about", title: "About", subtitle: "Version, release notes, and automatic updates", icon: <Info />, group: "system" },
];

const SECTION_IDS = new Set<SettingsSection>(SECTIONS.map((entry) => entry.id));
function isSettingsSection(value: string): value is SettingsSection {
  return SECTION_IDS.has(value as SettingsSection);
}

const USAGE_PARTS: { key: "materials" | "images" | "figures" | "database"; label: string; color: string }[] = [
  { key: "materials", label: "Materials", color: "bg-tint-paper" },
  { key: "images", label: "Images", color: "bg-tint-web" },
  { key: "figures", label: "Figures", color: "bg-purple" },
  { key: "database", label: "Database", color: "bg-tint-code" },
];

/** Visual proportion bar + exact key-value list of data directory bytes by category and total. */
function StorageUsageBreakdown({ usage }: { usage: StorageUsage }) {
  const extraParts: { label: string; bytes: number; color: string }[] = [
    ...(usage.media !== undefined ? [{ label: "Media", bytes: usage.media, color: "bg-orange" }] : []),
    ...(usage.models !== undefined ? [{ label: "Models", bytes: usage.models, color: "bg-green" }] : []),
  ];
  const parts = [
    ...USAGE_PARTS.map((part) => ({ label: part.label, bytes: usage[part.key], color: part.color })),
    ...extraParts,
  ];
  const totalBytes = parts.reduce((sum, part) => sum + part.bytes, 0);
  const nonZeroParts = parts.filter((part) => part.bytes > 0);

  return (
    <div className="grid gap-3.5 px-4 py-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12.5px] font-medium text-label-2">Local library usage</span>
        <strong className="text-[16px] font-semibold tabular-nums tracking-[-.015em] text-label">
          {bytesLabel(totalBytes)}
        </strong>
      </div>

      <div aria-hidden="true" className="flex h-2 w-full gap-0.5 overflow-hidden rounded-pill bg-fill">
        {nonZeroParts.map((part) => (
          <div
            key={part.label}
            className={cx("h-full min-w-[4px] first:rounded-l-pill last:rounded-r-pill", part.color)}
            style={{ flexGrow: part.bytes, flexBasis: 0 }}
          />
        ))}
      </div>

      <dl aria-label="Storage used" className="m-0 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[13px]">
        {parts.map((part) => (
          <Fragment key={part.label}>
            <dt className="flex items-center gap-2 text-label-2">
              <i aria-hidden="true" className={cx("size-2 shrink-0 rounded-full", part.color)} />
              {part.label}
            </dt>
            <dd className="m-0 text-right tabular-nums text-label">{bytesLabel(part.bytes)}</dd>
          </Fragment>
        ))}
        <dt className="mt-1 border-t border-separator-soft pt-2 font-semibold text-label">Total</dt>
        <dd className="m-0 mt-1 border-t border-separator-soft pt-2 text-right font-semibold tabular-nums text-label">
          {bytesLabel(totalBytes)}
        </dd>
      </dl>
    </div>
  );
}

function ShortcutChords({ keys }: { keys: string }) {
  const chords = keys.split(" · ");
  return (
    <span className="inline-flex flex-wrap items-center">
      {chords.map((chord, index) => (
        <Fragment key={`${chord}-${index}`}>
          {index > 0 ? <span className="px-1 text-[11px] text-label-3">{" · "}</span> : null}
          <Kbd className="rounded-[6px] border border-separator bg-content-2 px-1.5 py-0.5 text-[11.5px] font-medium text-label shadow-[0_1px_0_var(--separator)]">
            {chord}
          </Kbd>
        </Fragment>
      ))}
    </span>
  );
}

function agentLine(status: AgentStatus | undefined, error: string | undefined): string {
  if (error) return error;
  if (!status) return "Checking the agent…";
  if (status.available) {
    return `Codex ${status.version ?? ""}${status.account ? ` · ${status.account}` : ""}${status.reason ? ` · ${status.reason}` : ""}${status.running === 1 ? " · answering" : status.running > 1 ? ` · answering ${status.running}` : ""}`
      .replace(/\s+/g, " ")
      .trim();
  }
  return status.reason ?? "The agent is not available.";
}

function agentDotClass(status: AgentStatus | undefined, error: string | undefined): string {
  if (error) return "bg-red";
  if (!status) return "bg-label-4";
  if (!status.available) return "bg-red";
  if (needsSignIn(status)) return "bg-orange";
  return "bg-green";
}

/**
 * ⌘, — Two-pane macOS Settings window: keyboard-navigable section rail on the left,
 * grouped setting cards on the right. Reading prefs apply live; engine settings save per field.
 */
export function SettingsSheet({
  open,
  onClose,
  section,
  onOpenLink,
}: {
  open: boolean;
  onClose: () => void;
  section?: SettingsSection | undefined;
  onOpenLink: (url: string) => void;
}) {
  const [activeSection, setActiveSection] = useState<SettingsSection>(section ?? "reading");
  const paneRef = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useReadingPrefs();
  const [settings, setSettings] = useState<Settings | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saved, setSaved] = useState<Field | undefined>(undefined);
  const { status: agent, statusError: agentError } = useAgentStatus();
  const refreshAgent = agentStore.refreshStatus;
  const { state: updateState } = useUpdateStore();
  const [copied, setCopied] = useState(false);
  const [usage, setUsage] = useState<{ value?: StorageUsage; error?: string }>({});
  const [asrModelInfo, setAsrModelInfo] = useState<AsrModelStatus | undefined>(undefined);
  const [downloadingModel, setDownloadingModel] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<AsrModelDownloadProgress | undefined>(undefined);
  const [asrModelError, setAsrModelError] = useState<string | undefined>(undefined);
  const [asrTest, setAsrTest] = useState<{ busy?: boolean; ok?: string; error?: string } | undefined>(undefined);
  const [youtubeAuth, setYoutubeAuth] = useState<{ busy?: boolean; error?: string } | undefined>(undefined);
  const [shortcutQuery, setShortcutQuery] = useState("");
  const [drafts, setDrafts] = useState<{
    codexPath: string;
    agentModel: string;
    syncIntervalMinutes: number;
    typesafeApiKey: string;
    asrBaseUrl: string;
    asrModel: string;
    asrApiKey: string;
  }>({
    codexPath: "",
    agentModel: "",
    syncIntervalMinutes: 30,
    typesafeApiKey: "",
    asrBaseUrl: "",
    asrModel: "",
    asrApiKey: "",
  });

  useEffect(() => {
    if (!open) return;
    setActiveSection(section ?? "reading");
  }, [open, section]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadError(undefined);
    setErrors({});
    setSaved(undefined);
    setCopied(false);
    setUsage({});
    setShortcutQuery("");
    setAsrModelInfo(undefined);
    setAsrModelError(undefined);
    setAsrTest(undefined);
    setYoutubeAuth(undefined);

    read.getSettings()
      .then((loaded) => {
        if (cancelled) return;
        setSettings(loaded);
        setDrafts({
          codexPath: loaded.codexPath,
          agentModel: loaded.agentModel,
          syncIntervalMinutes: loaded.syncIntervalMinutes,
          typesafeApiKey: "",
          asrBaseUrl: loaded.asrBaseUrl ?? "",
          asrModel: loaded.asrModel ?? "",
          asrApiKey: "",
        });
        if (loaded.asrProvider === "local") {
          read.asrModelStatus().then((status) => { if (!cancelled) setAsrModelInfo(status); }).catch(() => undefined);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(cause instanceof Error ? cause.message : "Could not load the settings.");
      });

    read.storageUsage()
      .then((value) => { if (!cancelled) setUsage({ value }); })
      .catch((cause: unknown) => {
        if (!cancelled) setUsage({ error: cause instanceof Error ? cause.message : "Could not measure the storage." });
      });

    void refreshAgent();
    return () => { cancelled = true; };
  }, [open, refreshAgent]);

  const chooseSection = (next: SettingsSection) => {
    setActiveSection(next);
    if (paneRef.current) paneRef.current.scrollTop = 0;
  };

  const save = async (field: Field, value: Patch[Field]) => {
    if (field !== "typesafeApiKey" && field !== "asrApiKey" && settings && settings[field] === value) return;
    setErrors((current) => ({ ...current, [field]: undefined }));
    try {
      const next = await read.updateSettings({ [field]: value } as Patch);
      setSettings(next);
      setDrafts({
        codexPath: next.codexPath,
        agentModel: next.agentModel,
        syncIntervalMinutes: next.syncIntervalMinutes,
        typesafeApiKey: "",
        asrBaseUrl: next.asrBaseUrl ?? "",
        asrModel: next.asrModel ?? "",
        asrApiKey: "",
      });
      setSaved(field);
      if (field === "codexPath" || field === "agentModel" || field === "agentReasoningEffort") void refreshAgent();
      if (field === "asrProvider" || field === "localWhisperModel") {
        if (next.asrProvider === "local") {
          read.asrModelStatus().then(setAsrModelInfo).catch(() => undefined);
        }
      }
    } catch (cause: unknown) {
      setErrors((current) => ({ ...current, [field]: cause instanceof Error ? cause.message : `Could not save ${field}.` }));
    }
  };

  const login = agentStore.login;
  const copyDirectory = async () => {
    if (!settings) return;
    await navigator.clipboard.writeText(settings.dataDirectory);
    setCopied(true);
  };
  const savedNote = (field: Field) => (saved === field && !errors[field] ? "Saved." : undefined);
  const enterSaves = (field: "codexPath" | "agentModel" | "asrBaseUrl" | "asrModel") => (event: React.KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void save(field, drafts[field]);
    }
  };
  const storeKey = () => { if (drafts.typesafeApiKey.trim()) void save("typesafeApiKey", drafts.typesafeApiKey); };
  const storeAsrKey = () => { if (drafts.asrApiKey.trim()) void save("asrApiKey", drafts.asrApiKey); };
  const asrProvider: AsrProvider = settings?.asrProvider ?? "openai_compatible";

  const runAsrTest = async () => {
    if (!settings) return;
    setAsrTest({ busy: true });
    try {
      const pendingPatch: SettingsPatch = {};
      if (drafts.asrBaseUrl !== (settings.asrBaseUrl ?? "")) pendingPatch.asrBaseUrl = drafts.asrBaseUrl;
      if (drafts.asrModel !== (settings.asrModel ?? "")) pendingPatch.asrModel = drafts.asrModel;
      if (drafts.asrApiKey.trim()) pendingPatch.asrApiKey = drafts.asrApiKey;
      if (Object.keys(pendingPatch).length > 0) {
        const next = await read.updateSettings(pendingPatch);
        setSettings(next);
        setDrafts((current) => ({ ...current, asrBaseUrl: next.asrBaseUrl ?? "", asrModel: next.asrModel ?? "", asrApiKey: "" }));
      }
      const res = await read.testAsrConnection();
      setAsrTest({
        ok: `Connected (${res.latencyMs} ms · ${res.supportsVerboseJson ? "segment timestamps" : "chunk timestamps"})`,
      });
    } catch (cause: unknown) {
      setAsrTest({ error: cause instanceof Error ? cause.message : "Connection test failed." });
    }
  };

  const downloadWhisperModel = async () => {
    if (!settings) return;
    setDownloadingModel(true);
    setDownloadProgress(undefined);
    setAsrModelError(undefined);
    const unsub = read.onAsrModelProgress?.((progress) => {
      setDownloadProgress(progress);
    });
    try {
      const model = settings.localWhisperModel ?? "base";
      const status = await read.downloadAsrModel(model);
      setAsrModelInfo(status);
      read.storageUsage().then((value) => setUsage({ value })).catch(() => undefined);
    } catch (cause: unknown) {
      const message =
        cause instanceof Error
          ? cause.message
          : typeof cause === "string" && cause.trim()
            ? cause
            : "Could not download Whisper model.";
      setAsrModelError(message);
    } finally {
      unsub?.();
      setDownloadingModel(false);
      setDownloadProgress(undefined);
    }
  };

  const clearCachedMedia = async () => {
    try {
      await read.clearMediaCache();
      const value = await read.storageUsage();
      setUsage({ value });
    } catch (cause: unknown) {
      setUsage({ error: cause instanceof Error ? cause.message : "Could not clear cached media." });
    }
  };

  const connectYoutube = async () => {
    setYoutubeAuth({ busy: true });
    try {
      const next = await read.signInYoutube();
      setSettings(next);
      setYoutubeAuth(undefined);
    } catch (cause: unknown) {
      const msg = cause instanceof Error ? cause.message : "Could not sign in to YouTube.";
      if (/cancelled/i.test(msg)) {
        setYoutubeAuth(undefined);
      } else {
        setYoutubeAuth({ error: msg });
      }
    }
  };

  const disconnectYoutube = async () => {
    setYoutubeAuth({ busy: true });
    try {
      const next = await read.signOutYoutube();
      setSettings(next);
      setYoutubeAuth(undefined);
    } catch (cause: unknown) {
      setYoutubeAuth({ error: cause instanceof Error ? cause.message : "Could not disconnect YouTube." });
    }
  };

  const filteredShortcuts = useMemo(() => {
    const q = shortcutQuery.trim().toLowerCase();
    if (!q) return KEYBOARD_MAP;
    return KEYBOARD_MAP
      .map((group) => ({
        ...group,
        shortcuts: group.shortcuts.filter(
          (entry) =>
            entry.keys.toLowerCase().includes(q) ||
            entry.action.toLowerCase().includes(q) ||
            group.title.toLowerCase().includes(q),
        ),
      }))
      .filter((group) => group.shortcuts.length > 0);
  }, [shortcutQuery]);

  const activeMeta = SECTIONS.find((entry) => entry.id === activeSection) ?? SECTIONS[0]!;
  const updateAttention =
    updateState?.phase === "available" || updateState?.phase === "ready" || updateState?.phase === "saved";

  const sidebar = (
    <Sidebar
      aria-label="Settings sections"
      selectedKeys={new Set([activeSection])}
      onSelectionChange={(keys) => {
        const key = keys === "all" ? undefined : [...keys][0];
        if (key !== undefined) {
          const next = String(key);
          if (isSettingsSection(next)) chooseSection(next);
        }
      }}
    >
      <SidebarSection>
        {SECTIONS.filter((s) => s.group === "preferences").map((entry) => (
          <SidebarItem key={entry.id} id={entry.id} icon={entry.icon} label={entry.title} />
        ))}
      </SidebarSection>
      <SidebarSection title="Intelligence">
        {SECTIONS.filter((s) => s.group === "intelligence").map((entry) => (
          <SidebarItem key={entry.id} id={entry.id} icon={entry.icon} label={entry.title} />
        ))}
      </SidebarSection>
      <SidebarSection title="System">
        {SECTIONS.filter((s) => s.group === "system").map((entry) => (
          <SidebarItem
            key={entry.id}
            id={entry.id}
            icon={entry.icon}
            label={entry.title}
            attention={entry.id === "about" && updateAttention}
          />
        ))}
      </SidebarSection>
    </Sidebar>
  );

  const header = (
    <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-separator bg-content pl-6 pr-3.5">
      <div className="flex min-w-0 items-baseline gap-2.5">
        <h2 id="settings-pane-title" className="m-0 shrink-0 text-[15px] font-semibold leading-5 tracking-[-.012em] text-label">
          {activeMeta.title}
        </h2>
        <span className="truncate text-[12px] text-label-3">{activeMeta.subtitle}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {activeSection === "reading" && !isDefaultReadingPrefs(prefs) ? (
          <Button variant="quiet" size="sm" className="gap-1" onPress={() => setPrefs(DEFAULT_PREFS)}>
            <RotateCcw />Reset defaults
          </Button>
        ) : null}
        <Button variant="quiet" size="sm" aria-label="Close settings" onPress={onClose}>
          <X />
        </Button>
      </div>
    </header>
  );

  return (
    <Sheet isOpen={open} onOpenChange={(next) => { if (!next) onClose(); }} size="xl">
      <SheetWindow
        title="Settings"
        titleTrailing={<Kbd className="rounded-[5px] border border-separator bg-content px-1.5 py-0.5 text-[10.5px] text-label-3">⌘,</Kbd>}
        sidebar={sidebar}
        header={header}
      >
        <div ref={paneRef} className="list-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {loadError ? (
            <p role="alert" className="t-text-in m-0 mb-4 rounded-card bg-red-soft px-3.5 py-2.5 text-[12.5px] text-red-text">
              {loadError}
            </p>
          ) : null}

          <section key={activeSection} id={`settings-${activeSection}`} aria-labelledby="settings-pane-title" className="reader-enter grid gap-5">
            {activeSection === "reading" ? (
              <ReadingSettingsPane prefs={prefs} onChange={setPrefs} />
            ) : null}

            {activeSection === "sources" ? (
              <>
                <SettingsGroup title="Synchronization">
                  <SettingsRow
                    label="Sync interval"
                    hint="Minutes between automatic refreshes of the same feed or arXiv category (5–1440)."
                    badge={<SavedIndicator text={savedNote("syncIntervalMinutes")} />}
                    detail={
                      errors.syncIntervalMinutes ? (
                        <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.syncIntervalMinutes}</p>
                      ) : undefined
                    }
                  >
                    <NumberField
                      aria-label="Sync interval in minutes"
                      value={drafts.syncIntervalMinutes}
                      onChange={(value) => {
                        setDrafts((current) => ({ ...current, syncIntervalMinutes: value }));
                        void save("syncIntervalMinutes", value);
                      }}
                      formatOptions={{ maximumFractionDigits: 0 }}
                      unit="min"
                      isDisabled={!settings}
                      isInvalid={errors.syncIntervalMinutes !== undefined}
                    />
                  </SettingsRow>
                </SettingsGroup>

                <SettingsGroup
                  title="Connected accounts"
                  footer="Credentials are encrypted on disk with a local key stored in macOS Keychain (“Quire — Local Encryption Key”)."
                >
                  <SettingsRow
                    label="YouTube account"
                    align="start"
                    hint="Optional sign-in when your network or proxy triggers YouTube bot checks for captions, storyboards, or audio."
                    badge={
                      settings?.youtubeConnected ? (
                        <StatusBadge tone="ok">Signed in</StatusBadge>
                      ) : (
                        <StatusBadge tone="neutral" dot={false}>Not signed in</StatusBadge>
                      )
                    }
                    detail={
                      youtubeAuth?.busy || youtubeAuth?.error ? (
                        <div className="grid gap-1.5">
                          {youtubeAuth.busy ? (
                            <p className="m-0 rounded-control bg-content-2 px-3 py-2 text-[11.5px] leading-[16.5px] text-label-2">
                              Finish signing in inside the YouTube window (it closes automatically afterward). If macOS asks for Keychain access (“Quire — Local Encryption Key”), choose Always Allow.
                            </p>
                          ) : null}
                          {youtubeAuth.error ? (
                            <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{youtubeAuth.error}</p>
                          ) : null}
                        </div>
                      ) : undefined
                    }
                  >
                    {settings?.youtubeConnected ? (
                      <Button size="sm" variant="quiet" isDisabled={youtubeAuth?.busy === true} onPress={() => void disconnectYoutube()}>
                        {youtubeAuth?.busy ? "Disconnecting…" : "Disconnect"}
                      </Button>
                    ) : (
                      <Button size="sm" variant="default" isDisabled={!settings || youtubeAuth?.busy === true} onPress={() => void connectYoutube()}>
                        {youtubeAuth?.busy ? "Waiting for sign-in…" : "Sign in to YouTube…"}
                      </Button>
                    )}
                  </SettingsRow>
                </SettingsGroup>
              </>
            ) : null}

            {activeSection === "account" ? (
              <AccountSection />
            ) : null}

            {activeSection === "agent" ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-separator bg-content px-4 py-3.5">
                  <div className="flex min-w-[220px] flex-1 items-center gap-3">
                    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-fill">
                      <i aria-hidden="true" className={cx("size-2.5 rounded-full", agentDotClass(agent, agentError))} />
                    </span>
                    <div className="min-w-0">
                      <div className="text-[11px] font-semibold uppercase tracking-[.06em] text-label-3">Codex runtime</div>
                      <div className={cx("break-words text-[13.5px] font-medium leading-5", agentError ? "text-red-text" : "text-label")}>
                        {agentLine(agent, agentError)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {needsSignIn(agent) ? (
                      <Button size="sm" variant="primary" onPress={() => void login()}>Sign in</Button>
                    ) : null}
                    <Button size="sm" variant="default" onPress={() => void refreshAgent()}>Check again</Button>
                  </div>
                </div>

                <SettingsGroup title="Codex configuration">
                  <SettingsRow
                    label="Reasoning effort"
                    hint="Thinking budget Codex spends before answering."
                    badge={<SavedIndicator text={savedNote("agentReasoningEffort")} />}
                    detail={
                      errors.agentReasoningEffort ? (
                        <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.agentReasoningEffort}</p>
                      ) : undefined
                    }
                  >
                    <Segmented
                      aria-label="Reasoning effort"
                      selectedKeys={[settings?.agentReasoningEffort === "" ? "none" : (settings?.agentReasoningEffort ?? "none")]}
                      isDisabled={!settings}
                      onSelectionChange={(keys) => {
                        const key = [...keys][0];
                        if (key !== undefined) void save("agentReasoningEffort", key === "none" ? "" : (key as Settings["agentReasoningEffort"]));
                      }}
                    >
                      <Segment id="none">None</Segment>
                      <Segment id="low">Low</Segment>
                      <Segment id="medium">Medium</Segment>
                      <Segment id="high">High</Segment>
                    </Segmented>
                  </SettingsRow>

                  <SettingsFieldRow
                    label="Model"
                    hint="Leave empty to use Codex’s configured default model."
                    status={<SavedIndicator text={savedNote("agentModel")} />}
                  >
                    <TextField
                      aria-label="Model"
                      placeholder="Codex default"
                      value={drafts.agentModel}
                      onChange={(value) => setDrafts((current) => ({ ...current, agentModel: value }))}
                      onBlur={() => void save("agentModel", drafts.agentModel)}
                      onKeyDown={enterSaves("agentModel")}
                      isDisabled={!settings}
                      errorMessage={errors.agentModel}
                      className="[&_input]:font-mono [&_input]:text-[13px]"
                    />
                  </SettingsFieldRow>

                  <SettingsFieldRow
                    label="Codex path"
                    hint="Leave empty to auto-detect the codex binary on PATH."
                    status={<SavedIndicator text={savedNote("codexPath")} />}
                  >
                    <TextField
                      aria-label="Codex path"
                      placeholder="auto-detect"
                      value={drafts.codexPath}
                      onChange={(value) => setDrafts((current) => ({ ...current, codexPath: value }))}
                      onBlur={() => void save("codexPath", drafts.codexPath)}
                      onKeyDown={enterSaves("codexPath")}
                      isDisabled={!settings}
                      errorMessage={errors.codexPath}
                      className="[&_input]:font-mono [&_input]:text-[13px]"
                    />
                  </SettingsFieldRow>
                </SettingsGroup>

                <SettingsGroup title="PDF reflow judge">
                  <SettingsRow
                    label="PDF reflow judge"
                    align="start"
                    hint={JEV_PRIVACY_NOTE}
                    badge={<SavedIndicator text={savedNote("reflowJudge")} />}
                    detail={
                      !settings?.typesafeApiKeySet || errors.reflowJudge ? (
                        <div className="grid gap-1">
                          {!settings?.typesafeApiKeySet ? (
                            <span className="text-[11.5px] text-label-3">Jev needs a stored TypeSafe API key.</span>
                          ) : null}
                          {errors.reflowJudge ? (
                            <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.reflowJudge}</p>
                          ) : null}
                        </div>
                      ) : undefined
                    }
                  >
                    <Segmented
                      aria-label="PDF reflow judge"
                      selectedKeys={[settings?.reflowJudge ?? "rules"]}
                      isDisabled={!settings}
                      onSelectionChange={(keys) => {
                        const key = [...keys][0];
                        if (key === "rules" || key === "jev") void save("reflowJudge", key);
                      }}
                    >
                      <Segment id="rules">Rules</Segment>
                      <Segment id="jev" isDisabled={!settings?.typesafeApiKeySet}>Jev</Segment>
                    </Segmented>
                  </SettingsRow>

                  <SettingsFieldRow
                    label="TypeSafe API key"
                    hint="Kept encrypted on this machine; used only by the PDF reflow judge."
                    status={<SavedIndicator text={savedNote("typesafeApiKey")} />}
                  >
                    {settings?.typesafeApiKeySet ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-content-2 px-3 py-2 text-[13px] text-label">
                        <StatusBadge tone="ok">Key stored</StatusBadge>
                        <Button size="sm" variant="quiet" onPress={() => void save("typesafeApiKey", "")}>Remove</Button>
                      </div>
                    ) : (
                      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                        <TextField
                          aria-label="TypeSafe API key"
                          type="password"
                          placeholder="Paste the key and press Enter"
                          value={drafts.typesafeApiKey}
                          onChange={(value) => setDrafts((current) => ({ ...current, typesafeApiKey: value }))}
                          onBlur={storeKey}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              storeKey();
                            }
                          }}
                          isDisabled={!settings}
                        />
                        <Button size="md" variant="default" isDisabled={!settings || !drafts.typesafeApiKey.trim()} onPress={storeKey}>
                          Save key
                        </Button>
                      </div>
                    )}
                    {errors.typesafeApiKey ? (
                      <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.typesafeApiKey}</p>
                    ) : null}
                  </SettingsFieldRow>
                </SettingsGroup>
              </>
            ) : null}

            {activeSection === "transcription" ? (
              <>
                <SettingsGroup title="Engine">
                  <SettingsRow
                    label="Provider"
                    hint="Used when a podcast episode or video has no publisher transcript."
                    badge={<SavedIndicator text={savedNote("asrProvider")} />}
                    detail={
                      errors.asrProvider ? (
                        <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.asrProvider}</p>
                      ) : undefined
                    }
                  >
                    <Segmented
                      aria-label="Transcription provider"
                      selectedKeys={[asrProvider]}
                      isDisabled={!settings}
                      onSelectionChange={(keys) => {
                        const key = [...keys][0];
                        if (key === "local" || key === "openai_compatible") void save("asrProvider", key);
                      }}
                    >
                      <Segment id="openai_compatible">OpenAI Compatible</Segment>
                      <Segment id="local">Built-in Local</Segment>
                    </Segmented>
                  </SettingsRow>
                </SettingsGroup>

                {asrProvider === "openai_compatible" ? (
                  <SettingsGroup title="OpenAI-compatible endpoint">
                    <SettingsFieldRow
                      label="ASR base URL"
                      hint="HTTPS endpoint, or http://localhost for local whisper.cpp / mlx-audio."
                      status={<SavedIndicator text={savedNote("asrBaseUrl")} />}
                    >
                      <TextField
                        aria-label="ASR base URL"
                        placeholder="https://api.groq.com/openai/v1"
                        value={drafts.asrBaseUrl}
                        onChange={(value) => { setDrafts((current) => ({ ...current, asrBaseUrl: value })); setAsrTest(undefined); }}
                        onBlur={() => void save("asrBaseUrl", drafts.asrBaseUrl)}
                        onKeyDown={enterSaves("asrBaseUrl")}
                        isDisabled={!settings}
                        errorMessage={errors.asrBaseUrl}
                        className="[&_input]:font-mono [&_input]:text-[13px]"
                      />
                    </SettingsFieldRow>

                    <SettingsFieldRow
                      label="ASR model"
                      hint="Model identifier sent to /audio/transcriptions."
                      status={<SavedIndicator text={savedNote("asrModel")} />}
                    >
                      <TextField
                        aria-label="ASR model"
                        placeholder="whisper-large-v3-turbo"
                        value={drafts.asrModel}
                        onChange={(value) => { setDrafts((current) => ({ ...current, asrModel: value })); setAsrTest(undefined); }}
                        onBlur={() => void save("asrModel", drafts.asrModel)}
                        onKeyDown={enterSaves("asrModel")}
                        isDisabled={!settings}
                        errorMessage={errors.asrModel}
                        className="[&_input]:font-mono [&_input]:text-[13px]"
                      />
                    </SettingsFieldRow>

                    <SettingsFieldRow
                      label="ASR API key"
                      hint="Stored encrypted in macOS Keychain; optional for localhost."
                      status={<SavedIndicator text={savedNote("asrApiKey")} />}
                    >
                      {settings?.asrApiKeySet ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-content-2 px-3 py-2 text-[13px] text-label">
                          <StatusBadge tone="ok">ASR key stored</StatusBadge>
                          <Button size="sm" variant="quiet" onPress={() => void save("asrApiKey", "")}>Remove ASR key</Button>
                        </div>
                      ) : (
                        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                          <TextField
                            aria-label="ASR API key"
                            type="password"
                            placeholder="Paste key (optional for localhost)"
                            value={drafts.asrApiKey}
                            onChange={(value) => { setDrafts((current) => ({ ...current, asrApiKey: value })); setAsrTest(undefined); }}
                            onBlur={storeAsrKey}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                storeAsrKey();
                              }
                            }}
                            isDisabled={!settings}
                          />
                          <Button size="md" variant="default" isDisabled={!settings || !drafts.asrApiKey.trim()} onPress={storeAsrKey}>
                            Save key
                          </Button>
                        </div>
                      )}
                      {errors.asrApiKey ? (
                        <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.asrApiKey}</p>
                      ) : null}
                    </SettingsFieldRow>

                    <SettingsRow
                      label="Connection"
                      hint="Saves pending endpoint edits and probes timestamp support."
                      detail={
                        asrTest?.ok || asrTest?.error ? (
                          <div>
                            {asrTest.ok ? <span role="status" className="text-[12.5px] text-label-2">{asrTest.ok}</span> : null}
                            {asrTest.error ? <span role="alert" className="text-[12.5px] text-red-text">{asrTest.error}</span> : null}
                          </div>
                        ) : undefined
                      }
                    >
                      <Button size="sm" variant="default" isDisabled={!settings || asrTest?.busy === true} onPress={() => void runAsrTest()}>
                        {asrTest?.busy ? "Testing…" : "Test connection"}
                      </Button>
                    </SettingsRow>
                  </SettingsGroup>
                ) : (
                  <SettingsGroup title="Local Whisper weights">
                    <SettingsRow
                      label="Whisper model"
                      hint="GGUF weights stored locally in the data directory."
                      badge={<SavedIndicator text={savedNote("localWhisperModel")} />}
                    >
                      <Segmented
                        aria-label="Local Whisper model"
                        selectedKeys={[settings?.localWhisperModel ?? "base"]}
                        isDisabled={!settings}
                        onSelectionChange={(keys) => {
                          const key = [...keys][0];
                          if (typeof key === "string") void save("localWhisperModel", key);
                        }}
                      >
                        <Segment id="base">Base</Segment>
                        <Segment id="small">Small</Segment>
                        <Segment id="large-v3-turbo">Large v3 Turbo</Segment>
                      </Segmented>
                    </SettingsRow>

                    <SettingsRow
                      label="Weights status"
                      hint={
                        asrModelInfo?.downloaded
                          ? `Downloaded${asrModelInfo.sizeBytes ? ` (${bytesLabel(asrModelInfo.sizeBytes)})` : ""} · Ready`
                          : downloadingModel && downloadProgress
                            ? `Downloading ${bytesLabel(downloadProgress.downloadedBytes)}${downloadProgress.totalBytes ? ` / ${bytesLabel(downloadProgress.totalBytes)} (${Math.min(100, Math.round((downloadProgress.downloadedBytes / downloadProgress.totalBytes) * 100))}%)` : ""}…`
                            : "Weights not downloaded yet."
                      }
                      badge={asrModelInfo?.downloaded ? <StatusBadge tone="ok">Ready</StatusBadge> : undefined}
                      detail={
                        (downloadingModel && downloadProgress?.totalBytes) || asrModelError ? (
                          <div className="grid gap-1.5">
                            {downloadingModel && downloadProgress?.totalBytes ? (
                              <div className="h-1.5 w-full overflow-hidden rounded-pill bg-fill">
                                <div
                                  className="h-full rounded-pill bg-accent transition-[width] duration-150"
                                  style={{
                                    width: `${Math.max(4, Math.min(100, Math.round((downloadProgress.downloadedBytes / downloadProgress.totalBytes) * 100)))}%`,
                                  }}
                                />
                              </div>
                            ) : null}
                            {asrModelError ? <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{asrModelError}</p> : null}
                          </div>
                        ) : undefined
                      }
                    >
                      {!asrModelInfo?.downloaded ? (
                        <Button size="sm" variant="primary" isDisabled={!settings || downloadingModel} onPress={() => void downloadWhisperModel()}>
                          {downloadingModel ? "Downloading…" : "Download model"}
                        </Button>
                      ) : null}
                    </SettingsRow>
                  </SettingsGroup>
                )}
              </>
            ) : null}

            {activeSection === "storage" ? (
              <>
                <SettingsGroup
                  title="Disk usage"
                  footer="Materials include records, captured pages, PDFs, and extracted views; images are cached remote pictures."
                >
                  {usage.value ? (
                    <>
                      <StorageUsageBreakdown usage={usage.value} />
                      {(usage.value.media ?? 0) > 0 ? (
                        <SettingsRow label="Offline media cache" hint="Downloaded podcast audio and video cached for offline playback.">
                          <Button size="sm" variant="default" onPress={() => void clearCachedMedia()}>
                            Clear cached media
                          </Button>
                        </SettingsRow>
                      ) : null}
                    </>
                  ) : usage.error ? (
                    <div className="px-4 py-3.5">
                      <p role="alert" className="t-text-in m-0 text-[12.5px] text-red-text">{usage.error}</p>
                    </div>
                  ) : (
                    <div className="px-4 py-4 text-[13px] text-label-3">Measuring…</div>
                  )}
                </SettingsGroup>

                <SettingsGroup title="Library location">
                  <SettingsFieldRow label="Data directory" hint="Local directory containing materials, cached images, and SQLite database.">
                    <div className="flex items-center justify-between gap-2.5 rounded-control border border-separator-soft bg-content-2 px-3 py-2">
                      <code className="min-w-0 flex-1 break-words font-mono text-[12px] leading-[17px] text-label">
                        {settings?.dataDirectory ?? "…"}
                      </code>
                      <Button size="sm" variant="default" className="shrink-0 gap-1" isDisabled={!settings} onPress={() => void copyDirectory()}>
                        {copied ? <Check /> : <Copy />}
                        {copied ? "Copied" : "Copy path"}
                      </Button>
                    </div>
                  </SettingsFieldRow>
                </SettingsGroup>

                <SettingsGroup title="Retention rules">
                  <SettingsRow
                    label="Raw page capture"
                    hint="Keeps the fetched HTML alongside each record so the agent can rebuild it."
                    badge={<SavedIndicator text={savedNote("keepCapture")} />}
                    detail={
                      errors.keepCapture ? (
                        <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.keepCapture}</p>
                      ) : undefined
                    }
                  >
                    <Switch
                      aria-label="Keep raw page capture"
                      isSelected={settings?.keepCapture ?? true}
                      isDisabled={!settings}
                      onChange={(value) => void save("keepCapture", value)}
                    />
                  </SettingsRow>

                  <SettingsRow
                    label="Remove cached media after finishing"
                    hint="Automatically deletes downloaded offline audio and video once an episode is finished."
                    badge={<SavedIndicator text={savedNote("removeCachedMediaAfterFinish")} />}
                    detail={
                      errors.removeCachedMediaAfterFinish ? (
                        <p role="alert" className="t-text-in m-0 text-[12px] text-red-text">{errors.removeCachedMediaAfterFinish}</p>
                      ) : undefined
                    }
                  >
                    <Switch
                      aria-label="Remove cached media after finishing"
                      isSelected={settings?.removeCachedMediaAfterFinish ?? false}
                      isDisabled={!settings}
                      onChange={(value) => void save("removeCachedMediaAfterFinish", value)}
                    />
                  </SettingsRow>
                </SettingsGroup>
              </>
            ) : null}

            {activeSection === "feedback" ? (
              <FeedbackSection onOpenLink={onOpenLink} />
            ) : null}

            {activeSection === "keyboard" ? (
              <div className="grid gap-4">
                <Search
                  aria-label="Filter shortcuts"
                  placeholder="Filter shortcuts by key or action…"
                  surface="content"
                  value={shortcutQuery}
                  onChange={setShortcutQuery}
                />
                {filteredShortcuts.length === 0 ? (
                  <div className="rounded-card border border-separator bg-content px-5 py-8 text-center text-[13px] text-label-3">
                    No shortcuts match “{shortcutQuery.trim()}”.
                  </div>
                ) : (
                  filteredShortcuts.map((group) => (
                    <SettingsGroup key={group.title} title={group.title}>
                      <table className="w-full border-collapse text-[13px]">
                        <caption className="sr-only">{group.title}</caption>
                        <tbody className="divide-y divide-separator-soft">
                          {group.shortcuts.map((shortcut) => (
                            <tr key={shortcut.keys}>
                              <td className="w-[172px] py-2.5 pl-4 pr-3 align-top">
                                <ShortcutChords keys={shortcut.keys} />
                              </td>
                              <td className="py-2.5 pr-4 leading-[18.5px] text-label-2">{shortcut.action}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </SettingsGroup>
                  ))
                )}
              </div>
            ) : null}

            {activeSection === "about" ? (
              <AboutSection
                version={read.version}
                autoCheck={settings?.checkUpdatesAutomatically}
                disabled={!settings}
                onAutoCheck={(value) => void save("checkUpdatesAutomatically", value)}
                autoCheckError={errors.checkUpdatesAutomatically}
                autoCheckNote={savedNote("checkUpdatesAutomatically")}
                onOpenLink={onOpenLink}
              />
            ) : null}
          </section>
        </div>
      </SheetWindow>
    </Sheet>
  );
}
