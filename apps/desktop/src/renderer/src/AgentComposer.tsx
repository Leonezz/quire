import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, AtSign, Check, ChevronDown, ChevronLeft, ChevronRight, FileText, Paperclip, RotateCcw, Shield, ShieldAlert, Square, X } from "lucide-react";
import { Button, DialogTrigger, Icon, MenuSelect, Popover, type MenuSelectOption } from "@read/ui";
import type { AgentAttachment, AgentModelInfo, AgentSandboxMode, AgentStatus, AgentTask, Settings } from "../../shared/contracts";
import { MAX_REFERENCES, ReferenceChips, useReferencePicker, type ArticleReferences } from "./AgentReferences";

export const taskLabel: Record<AgentTask, string> = { ask: "Ask", explain: "Explain", verify: "Verify", related: "Find related", summary: "Summarise", synthesis: "Synthesise", rebuild: "Rebuild", cleanup_transcript: "Clean up transcript" };

const MAX_COMPOSER_HEIGHT = 152;
const MAX_ATTACHMENTS = 8;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const FALLBACK_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

interface PendingAttachment extends AgentAttachment {
  id: string;
  previewUrl?: string | undefined;
}

const EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? (effort ? `${effort[0]!.toUpperCase()}${effort.slice(1)}` : "Default");
}

function effortToneClass(effort: string): string {
  if (effort === "ultra" || effort === "max") return "text-purple-text font-medium";
  if (effort === "xhigh" || effort === "high") return "text-accent-text font-medium";
  return "text-label-3";
}

const SANDBOX_OPTIONS: readonly MenuSelectOption[] = [
  { id: "readOnly", label: "Read-only" },
  { id: "workspaceWrite", label: "Workspace write" },
  { id: "dangerFullAccess", label: "Full access" },
];

const SANDBOX_SHORT: Record<AgentSandboxMode, string> = {
  readOnly: "Read-only",
  workspaceWrite: "Workspace",
  dangerFullAccess: "Full access",
};

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function readAttachmentFile(file: File): Promise<PendingAttachment> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const mediaType = file.type || "application/octet-stream";
  const dataBase64 = bytesToBase64(bytes);
  const isImage = mediaType.startsWith("image/");
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || (isImage ? "image.png" : "file"),
    mediaType,
    dataBase64,
    previewUrl: isImage ? `data:${mediaType};base64,${dataBase64}` : undefined,
  };
}

export interface AgentComposerHandle {
  focus: () => void;
  submit: (action?: { task: AgentTask; text?: string }) => void;
}

export interface AgentComposerProps {
  references?: ArticleReferences;
  spacious?: boolean;
  loadingSession?: boolean;
  status: AgentStatus | undefined;
  statusError: string | undefined;
  /** The agent is signed out (a turn said so, or the status reason reads like it). */
  authRequired: boolean;
  /** This conversation's turn is in flight: the field waits and the button stops it; other conversations are not held. */
  running: boolean;
  /** "Ask about X…" when nothing is armed. */
  placeholder: string;
  armedTask: AgentTask;
  onArmedTaskChange: (task: AgentTask) => void;
  /** A refused start can put the original draft back into this composer. */
  onSend: (task: AgentTask, text: string, attachments?: AgentAttachment[]) => void | Promise<boolean>;
  onStop: () => void;
  onLogin: () => Promise<void>;
  onOpenSettings?: (() => void) | undefined;
  composerRef: React.RefObject<AgentComposerHandle | null>;
  /** Dynamically fetched Codex models (`model/list`). */
  models?: readonly AgentModelInfo[] | undefined;
  model?: string | undefined;
  onModelChange?: ((model: string) => void) | undefined;
  effort?: Settings["agentReasoningEffort"] | undefined;
  onEffortChange?: ((effort: Settings["agentReasoningEffort"]) => void) | undefined;
  sandboxMode?: AgentSandboxMode | undefined;
  onSandboxModeChange?: ((mode: AgentSandboxMode) => void) | undefined;
}

/**
 * The bottom of the agent panel: what stands in the way (unavailable, sign-in), then a unified
 * composer card with optional armed task / attachments, an auto-sizing text area, and a compact
 * toolbar for attachments, Codex-style unified model + effort picker, native sandbox permissions, and Send / Stop.
 */
export function AgentComposer({
  references, spacious = false, loadingSession = false,
  status, statusError, authRequired, running, placeholder, armedTask, onArmedTaskChange,
  onSend, onStop, onLogin, onOpenSettings, composerRef,
  models = [], model = "", onModelChange, effort = "", onEffortChange, sandboxMode = "readOnly", onSandboxModeChange,
}: AgentComposerProps) {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [pickerView, setPickerView] = useState<"effort" | "model">("effort");
  const [dragEffortIndex, setDragEffortIndex] = useState<number | null>(null);
  const draggingEffortRef = useRef(false);
  const sliderTrackRef = useRef<HTMLDivElement>(null);
  const modelListboxRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const supportsFieldSizing = typeof CSS !== "undefined" && Boolean(CSS.supports?.("field-sizing", "content"));
  const picker = useReferencePicker(references, draft, setDraft, textareaRef);
  const hasReferences = !!references?.ids.length;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const available = status?.available === true;
  const disabled = !available || running || loadingSession;
  const readyToSend = !disabled && !picker.visible && !references?.missing && (draft.trim().length > 0 || attachments.length > 0 || hasReferences);

  const resize = useCallback(() => {
    if (supportsFieldSizing) return;
    const node = textareaRef.current;
    if (!node) return;
    if (!node.value) {
      if (node.style.height) node.style.height = "";
      if (node.style.overflowY !== "hidden") node.style.overflowY = "hidden";
      return;
    }
    node.style.height = "auto";
    const scrollHeight = node.scrollHeight;
    const next = Math.min(scrollHeight, MAX_COMPOSER_HEIGHT);
    if (next > 0) node.style.height = `${next}px`;
    node.style.overflowY = scrollHeight > MAX_COMPOSER_HEIGHT ? "auto" : "hidden";
  }, [supportsFieldSizing]);

  useLayoutEffect(resize, [draft, resize]);

  useEffect(() => {
    if (pickerView !== "model") return;
    const box = modelListboxRef.current;
    if (box && !box.contains(document.activeElement)) {
      box.querySelector<HTMLElement>('[role="option"][tabindex="0"]')?.focus({ preventScroll: true });
    }
  }, [pickerView]);

  useEffect(() => {
    if (supportsFieldSizing) return;
    const node = textareaRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    let lastWidth = -1;
    let frame = 0;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? node.clientWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      if (!node.value) return;
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        resize();
      });
    });
    observer.observe(node);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [resize, supportsFieldSizing]);

  const addFiles = useCallback(async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    setAttachmentError(undefined);
    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      setAttachmentError(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }
    const accepted = files.slice(0, remaining);
    if (files.length > remaining) {
      setAttachmentError(`Only the first ${MAX_ATTACHMENTS} attachments were kept.`);
    }
    const added: PendingAttachment[] = [];
    for (const file of accepted) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setAttachmentError(`${file.name || "File"} exceeds the 10 MB limit.`);
        continue;
      }
      try {
        added.push(await readAttachmentFile(file));
      } catch {
        setAttachmentError(`Could not read ${file.name || "the attached file"}.`);
      }
    }
    if (added.length) {
      setAttachments((current) => [...current, ...added].slice(0, MAX_ATTACHMENTS));
      textareaRef.current?.focus();
    }
  }, [attachments.length]);

  const removeAttachment = (id: string) => {
    setAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentError(undefined);
  };

  const submit: AgentComposerHandle["submit"] = (action) => {
    if (disabled || references?.missing || picker.visible || (!action && !readyToSend)) return;
    const payload: AgentAttachment[] | undefined = attachments.length
      ? attachments.map(({ name, mediaType, dataBase64 }) => ({ name, mediaType, dataBase64 }))
      : undefined;
    const question = action?.text ? [action.text, draft.trim()].filter(Boolean).join("\n\n") : draft;
    const task = action?.task ?? armedTask;
    const summary = hasReferences && !question.trim() && !payload && task === "ask";
    const sent = onSend(summary ? "summary" : task, question, payload);
    setDraft("");
    setAttachments([]);
    setAttachmentError(undefined);
    void sent?.then((accepted) => {
      if (!accepted) {
        setDraft(question);
        setAttachments(attachments);
      }
    });
  };
  useImperativeHandle(composerRef, () => ({ focus: () => textareaRef.current?.focus(), submit }));

  const login = async () => { setSigningIn(true); try { await onLogin(); } finally { setSigningIn(false); } };
  const signIn = <Button size="sm" variant="primary" isDisabled={signingIn} onPress={() => void login()}>{signingIn ? "Waiting for the browser…" : "Sign in to Codex"}</Button>;

  const activeModelInfo = useMemo(
    () => models.find((entry) => entry.model === model) ?? models.find((entry) => entry.isDefault) ?? models[0],
    [models, model],
  );

  const modelOptions = useMemo<MenuSelectOption[]>(() => {
    const def = models.find((entry) => entry.isDefault);
    const list: MenuSelectOption[] = [
      { id: "", label: def ? `Default (${def.displayName})` : "Default" },
      ...models.map((entry) => ({ id: entry.model, label: entry.displayName })),
    ];
    if (model && !list.some((entry) => entry.id === model)) {
      list.push({ id: model, label: model });
    }
    return list;
  }, [models, model]);

  const supportedEfforts = useMemo<readonly string[]>(() => {
    const fromModel = activeModelInfo?.supportedReasoningEfforts;
    const base = fromModel && fromModel.length > 0 ? fromModel : FALLBACK_EFFORTS;
    return effort && !base.includes(effort) ? [...base, effort] : base;
  }, [activeModelInfo, effort]);

  const defaultEffort = activeModelInfo?.defaultReasoningEffort ?? supportedEfforts[0] ?? "medium";
  const effectiveEffort = effort || defaultEffort;
  const committedEffortIndex = Math.max(0, supportedEfforts.indexOf(effectiveEffort));
  const activeEffortIndex = dragEffortIndex !== null ? Math.min(dragEffortIndex, Math.max(0, supportedEfforts.length - 1)) : committedEffortIndex;
  const displayEffort = supportedEfforts[activeEffortIndex] ?? effectiveEffort;
  const sliderRatio = supportedEfforts.length > 1 ? activeEffortIndex / (supportedEfforts.length - 1) : 1;

  const indexFromClientX = useCallback((clientX: number): number => {
    const track = sliderTrackRef.current;
    if (!track || supportedEfforts.length <= 1) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const thumbRadius = 14;
    const usable = Math.max(1, rect.width - thumbRadius * 2);
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left - thumbRadius) / usable));
    return Math.round(ratio * (supportedEfforts.length - 1));
  }, [supportedEfforts.length]);

  const commitEffortIndex = useCallback((idx: number) => {
    const next = supportedEfforts[idx];
    if (next !== undefined && next !== effectiveEffort) {
      onEffortChange?.(next as Settings["agentReasoningEffort"]);
    }
  }, [supportedEfforts, effectiveEffort, onEffortChange]);

  const modelDisplayLabel = useMemo(() => {
    if (!model) {
      const def = models.find((entry) => entry.isDefault);
      return def ? def.displayName : "Default";
    }
    return models.find((entry) => entry.model === model)?.displayName ?? model;
  }, [models, model]);

  const effectiveEffortLabel = effortLabel(effectiveEffort);
  const displayEffortLabel = effortLabel(displayEffort);
  const isCustomEffort = effort !== "" && effort !== defaultEffort;

  const selectModel = (nextModel: string) => {
    onModelChange?.(nextModel);
    // If the user's current effort override isn't supported by the newly selected model, reset to that model's default.
    if (effort && onEffortChange) {
      const nextInfo = models.find((entry) => entry.model === nextModel) ?? models.find((entry) => entry.isDefault);
      if (nextInfo && nextInfo.supportedReasoningEfforts.length > 0 && !nextInfo.supportedReasoningEfforts.includes(effort)) {
        onEffortChange("");
      }
    }
    setPickerView("effort");
  };

  return (
    <div className="@container/composer grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
      {statusError ? <p role="alert" className="t-text-in text-[12.5px] text-red-text">{statusError}</p> : null}
      {status === undefined && !statusError ? <p className="text-[12px] text-label-3">Checking the agent…</p> : null}
      {status && !available ? (
        <div className="grid gap-2 rounded-card bg-content-2 p-3 text-[12.5px] text-label-2">
          <span>{status.reason ?? "The agent is not available."}</span>
          <div className="flex flex-wrap gap-1.5">
            {authRequired ? signIn : null}
            {onOpenSettings ? <Button size="sm" onPress={onOpenSettings}>Agent settings…</Button> : null}
          </div>
        </div>
      ) : null}
      {available && authRequired ? (
        <div className="grid justify-items-start gap-1.5 text-[12.5px] text-label-2">
          {status.reason ? <span>{status.reason}</span> : null}
          {signIn}
        </div>
      ) : null}
      {attachmentError ? <p role="alert" className="t-text-in text-[12px] text-red-text">{attachmentError}</p> : null}
      <div
        onDragOver={(event) => {
          if (disabled) return;
          if (event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          setDragging(false);
          if (disabled) return;
          if (event.dataTransfer.files.length) {
            event.preventDefault();
            void addFiles(event.dataTransfer.files);
          }
        }}
        onMouseDown={(event) => {
          if (disabled) return;
          const target = event.target as HTMLElement | null;
          if (target && target !== textareaRef.current && !target.closest("button")) {
            event.preventDefault();
            textareaRef.current?.focus();
          }
        }}
        className={[
          "relative flex min-w-0 flex-col rounded-[17px] bg-content shadow-[0_0_0_1px_var(--separator),0_3px_14px_rgba(18,27,48,.06)] transition-[background-color,box-shadow] duration-150",
          disabled
            ? "opacity-75"
            : dragging
              ? "bg-accent-soft/40 shadow-[0_0_0_1.5px_var(--accent),0_0_0_4px_var(--accent-soft)]"
              : "hover:shadow-[0_0_0_1px_var(--label-4),0_3px_14px_rgba(18,27,48,.08)] focus-within:shadow-[0_0_0_1px_color-mix(in_srgb,var(--accent)_55%,var(--separator)),0_0_0_3px_var(--accent-soft)]",
        ].join(" ")}
      >
        {picker.menu}
        {references ? <ReferenceChips references={references} onRemove={(id) => { references.remove(id); textareaRef.current?.focus(); }} /> : null}
        {armedTask !== "ask" ? (
          <div className="flex items-center px-3 pt-2.5">
            <button
              type="button"
              className="inline-flex h-[22px] shrink-0 cursor-default items-center gap-1 rounded-pill border-0 bg-purple-soft px-2 text-[11.5px] font-medium text-purple-text transition-colors duration-100 hover:bg-purple/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
              aria-label={`${taskLabel[armedTask]} — press to clear`}
              onClick={() => { onArmedTaskChange("ask"); textareaRef.current?.focus(); }}
            >
              {taskLabel[armedTask]}
              <Icon of={X} size="sm" />
            </button>
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5">
            {attachments.map((att) => att.previewUrl ? (
              <div key={att.id} className="group relative size-10 shrink-0 overflow-hidden rounded-[8px] bg-fill shadow-[0_0_0_1px_var(--separator)]">
                <img src={att.previewUrl} alt={att.name} className="size-full object-cover" />
                <button
                  type="button"
                  aria-label={`Remove ${att.name}`}
                  onClick={() => removeAttachment(att.id)}
                  className="absolute right-0.5 top-0.5 grid size-4 place-items-center rounded-full bg-label/80 text-content opacity-90 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
                >
                  <Icon of={X} size="sm" />
                </button>
              </div>
            ) : (
              <span key={att.id} className="inline-flex h-[24px] max-w-[180px] items-center gap-1 rounded-pill bg-fill px-2 text-[11.5px] text-label-2">
                <Icon of={FileText} size="sm" className="shrink-0 opacity-75" />
                <span className="truncate">{att.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${att.name}`}
                  onClick={() => removeAttachment(att.id)}
                  className="ml-0.5 inline-flex shrink-0 items-center text-label-3 hover:text-label focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
                >
                  <Icon of={X} size="sm" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          ref={textareaRef}
          rows={spacious ? 3 : 2}
          aria-label="Ask the agent"
          {...picker.fieldProps}
          placeholder={running ? "Still answering…" : hasReferences && armedTask === "ask" ? "Summarise your references, or ask a question…" : placeholder}
          value={draft}
          disabled={disabled}
          onChange={(event) => picker.change(event.currentTarget)}
          onBlur={picker.dismiss}
          onPointerDown={picker.dismiss}
          onPaste={(event) => {
            if (disabled) return;
            const files: File[] = [];
            for (const item of Array.from(event.clipboardData.items)) {
              if (item.kind === "file") {
                const file = item.getAsFile();
                if (file) files.push(file);
              }
            }
            if (files.length) {
              event.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || picker.keyDown(event)) return;
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); submit(); }
            if (event.key === "Escape" && armedTask !== "ask") { event.stopPropagation(); onArmedTaskChange("ask"); }
            if (event.key === "Backspace" && draft === "" && armedTask !== "ask") { event.preventDefault(); onArmedTaskChange("ask"); }
            else if (event.key === "Backspace" && draft === "" && hasReferences && !event.repeat) { event.preventDefault(); references.remove(references.ids.at(-1)!); }
          }}
          className={[
            "list-scroll block w-full resize-none border-0 bg-transparent px-3.5 pb-1 text-label outline-none [field-sizing:content] placeholder:text-label-3 disabled:cursor-default",
            supportsFieldSizing ? "overflow-y-auto" : "overflow-y-hidden",
            spacious ? "min-h-[76px] text-[15px] leading-[22px]" : "min-h-[54px] text-[14px] leading-[21px]",
            armedTask !== "ask" || attachments.length > 0 || hasReferences ? "pt-2" : "pt-3",
          ].join(" ")}
          style={{ maxHeight: `${MAX_COMPOSER_HEIGHT}px` }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          aria-hidden="true"
          tabIndex={-1}
          className="hidden"
          onChange={(event) => {
            if (event.target.files) void addFiles(event.target.files);
            event.target.value = "";
          }}
        />
        <div className="flex items-center justify-between gap-1 px-2.5 pb-2.5 pt-1">
          <div className="flex min-w-0 flex-1 items-center gap-0.5">
            {references ? (
              <Button size="sm" variant="plain" aria-label="Reference a library article" aria-haspopup="listbox"
                aria-expanded={picker.visible} isDisabled={disabled || references.full}
                onPress={picker.open} className="h-7 shrink-0 gap-1 !rounded-[8px] !bg-accent-soft !px-2 data-[hovered]:!bg-accent/15 @max-[455px]/composer:!px-1.5">
                <AtSign />
                <span className="@max-[455px]/composer:hidden">Reference</span>
                {references.ids.length >= 4 ? <span className="text-[11px] tabular-nums">{references.ids.length}/{MAX_REFERENCES}</span> : null}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="quiet"
              aria-label="Attach image or file"
              isDisabled={disabled}
              className="shrink-0 text-label-2"
              onPress={() => fileInputRef.current?.click()}
            >
              <Paperclip />
            </Button>
            {onModelChange || onEffortChange ? (
              <DialogTrigger onOpenChange={(open) => { if (!open) setPickerView("effort"); }}>
                <Button
                  size="sm"
                  variant="quiet"
                  isDisabled={disabled}
                  aria-label={`Model & thinking effort: ${modelDisplayLabel} ${effectiveEffortLabel}`}
                  className="ml-auto h-7 min-w-0 gap-1 px-1.5 text-[12px] text-label-2"
                >
                  <span className="truncate text-label">{modelDisplayLabel}</span>
                  <span className={`shrink-0 @max-[309px]/composer:hidden ${effortToneClass(effectiveEffort)}`}>{effectiveEffortLabel}</span>
                  <Icon of={ChevronDown} size="sm" className="shrink-0 opacity-50" />
                </Button>
                <Popover placement="top start" offset={8} aria-label="Model and thinking effort" className="w-[264px] rounded-[16px] p-3">
                  {pickerView === "model" && onModelChange ? (
                    <div className="grid gap-1.5">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setPickerView("effort")}
                          className="inline-flex h-6 cursor-default items-center gap-0.5 rounded-control px-1.5 text-[11.5px] font-medium text-label-2 hover:bg-fill hover:text-label focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
                        >
                          <Icon of={ChevronLeft} size="sm" />
                          Back
                        </button>
                        <span className="ml-auto pr-1 text-[10.5px] font-semibold uppercase tracking-[.06em] text-label-3">Model</span>
                      </div>
                      <div
                        ref={modelListboxRef}
                        role="listbox"
                        aria-label="Model"
                        onKeyDown={(event) => {
                          const options = Array.from(modelListboxRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
                          if (!options.length) return;
                          const current = options.indexOf(document.activeElement as HTMLButtonElement);
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            setPickerView("effort");
                            return;
                          }
                          let next = -1;
                          if (event.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % options.length;
                          else if (event.key === "ArrowUp") next = current <= 0 ? options.length - 1 : current - 1;
                          else if (event.key === "Home") next = 0;
                          else if (event.key === "End") next = options.length - 1;
                          if (next >= 0) {
                            event.preventDefault();
                            options[next]?.focus();
                          }
                        }}
                        className="list-scroll grid max-h-[210px] gap-0.5 overflow-y-auto"
                      >
                        {modelOptions.map((opt, index) => {
                          const selected = opt.id === model;
                          const hasSelected = modelOptions.some((entry) => entry.id === model);
                          const focusable = selected || (!hasSelected && index === 0);
                          return (
                            <button
                              key={opt.id || "__default__"}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              tabIndex={focusable ? 0 : -1}
                              onClick={() => selectModel(opt.id)}
                              className={[
                                "flex w-full cursor-default items-center gap-2 rounded-control px-2 py-1.5 text-left text-[12.5px] outline-none transition-colors duration-100",
                                selected ? "bg-accent-soft font-medium text-accent-text" : "text-label hover:bg-fill",
                                "focus-visible:ring-2 focus-visible:ring-accent-ring",
                              ].join(" ")}
                            >
                              <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                              {selected ? <Icon of={Check} size="sm" className="shrink-0" /> : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div className="grid gap-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <span className="size-6 shrink-0" aria-hidden="true" />
                        <div className="grid min-w-0 flex-1 justify-items-center gap-0.5 text-center">
                          <span className={`text-[15px] font-semibold leading-tight ${effortToneClass(displayEffort) === "text-label-3" ? "text-label" : effortToneClass(displayEffort)}`}>
                            {displayEffortLabel}
                          </span>
                          {onModelChange ? (
                            <button
                              type="button"
                              aria-label={`Choose model (${modelDisplayLabel})`}
                              onClick={() => setPickerView("model")}
                              className="inline-flex max-w-full cursor-default items-center gap-0.5 rounded-pill px-1.5 py-0.5 text-[12px] text-label-2 transition-colors hover:bg-fill hover:text-label focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
                            >
                              <span className="truncate">{modelDisplayLabel}</span>
                              <Icon of={ChevronRight} size="sm" className="shrink-0 opacity-60" />
                            </button>
                          ) : (
                            <span className="truncate text-[12px] text-label-2">{modelDisplayLabel}</span>
                          )}
                        </div>
                        <button
                          type="button"
                          aria-label="Reset thinking effort to model default"
                          disabled={!isCustomEffort || !onEffortChange}
                          onClick={() => onEffortChange?.("")}
                          className="grid size-6 shrink-0 cursor-default place-items-center rounded-pill text-label-3 transition-colors hover:bg-fill hover:text-label disabled:opacity-30 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
                        >
                          <Icon of={RotateCcw} size="sm" />
                        </button>
                      </div>
                      {onEffortChange ? (
                        <div className="grid gap-1.5">
                          <div
                            ref={sliderTrackRef}
                            role="slider"
                            tabIndex={0}
                            aria-label="Thinking effort"
                            aria-valuemin={0}
                            aria-valuemax={Math.max(0, supportedEfforts.length - 1)}
                            aria-valuenow={activeEffortIndex}
                            aria-valuetext={displayEffortLabel}
                            onPointerDown={(event) => {
                              event.preventDefault();
                              event.currentTarget.focus();
                              draggingEffortRef.current = true;
                              try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* jsdom */ }
                              setDragEffortIndex(indexFromClientX(event.clientX));
                            }}
                            onPointerMove={(event) => {
                              if (!draggingEffortRef.current) return;
                              setDragEffortIndex(indexFromClientX(event.clientX));
                            }}
                            onPointerUp={(event) => {
                              if (!draggingEffortRef.current) return;
                              draggingEffortRef.current = false;
                              const finalIdx = indexFromClientX(event.clientX);
                              try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* jsdom */ }
                              setDragEffortIndex(null);
                              commitEffortIndex(finalIdx);
                            }}
                            onPointerCancel={() => { draggingEffortRef.current = false; setDragEffortIndex(null); }}
                            onKeyDown={(event) => {
                              const max = Math.max(0, supportedEfforts.length - 1);
                              if (event.key === "ArrowRight" || event.key === "ArrowUp") {
                                event.preventDefault();
                                commitEffortIndex(Math.min(max, activeEffortIndex + 1));
                              } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
                                event.preventDefault();
                                commitEffortIndex(Math.max(0, activeEffortIndex - 1));
                              } else if (event.key === "Home") {
                                event.preventDefault();
                                commitEffortIndex(0);
                              } else if (event.key === "End") {
                                event.preventDefault();
                                commitEffortIndex(max);
                              }
                            }}
                            className="relative flex h-7 cursor-pointer touch-none select-none items-center rounded-pill bg-fill p-0.5 outline-none focus-visible:ring-[3px] focus-visible:ring-accent-ring"
                          >
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-y-0.5 left-0.5 rounded-pill transition-[width,background] duration-100"
                              style={{
                                width: `calc(24px + ${sliderRatio} * (100% - 28px))`,
                                background:
                                  displayEffort === "ultra" || displayEffort === "max"
                                    ? "linear-gradient(90deg, var(--accent) 0%, var(--purple) 100%)"
                                    : "linear-gradient(90deg, var(--accent) 0%, var(--accent-2) 100%)",
                              }}
                            />
                            <div aria-hidden="true" className="pointer-events-none relative z-[1] flex w-full items-center justify-between px-2.5">
                              {supportedEfforts.map((level, idx) => (
                                <span
                                  key={level}
                                  className={[
                                    "block size-1 rounded-full transition-opacity",
                                    idx === activeEffortIndex ? "opacity-0" : idx < activeEffortIndex ? "bg-on-accent/60" : "bg-label-4",
                                  ].join(" ")}
                                />
                              ))}
                            </div>
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute top-0.5 z-[2] size-6 rounded-full bg-content shadow-[0_1px_3px_rgba(15,17,21,.22)] transition-[left] duration-100"
                              style={{ left: `calc(${sliderRatio} * (100% - 28px) + 2px)` }}
                            />
                          </div>
                          <div className="flex items-center justify-between px-1 text-[10.5px] text-label-3">
                            <span>{effortLabel(supportedEfforts[0] ?? "low")}</span>
                            <span>{effortLabel(supportedEfforts[supportedEfforts.length - 1] ?? "ultra")}</span>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
                </Popover>
              </DialogTrigger>
            ) : null}
            {onSandboxModeChange ? (
              <MenuSelect
                aria-label="Permissions"
                value={sandboxMode}
                options={SANDBOX_OPTIONS.map((opt) => ({ ...opt, label: SANDBOX_SHORT[opt.id as AgentSandboxMode] ?? opt.label }))}
                icon={<Icon of={sandboxMode === "dangerFullAccess" ? ShieldAlert : Shield} size="sm" className="shrink-0 opacity-75" />}
                isDisabled={disabled}
                onChange={(next) => onSandboxModeChange(next as AgentSandboxMode)}
                className={`h-7 shrink-0 px-1.5 text-[12px] @max-[409px]/composer:[&>span]:hidden @max-[409px]/composer:[&>svg:last-child]:hidden ${sandboxMode === "dangerFullAccess" ? "text-orange-text" : "text-label-2"}`}
              />
            ) : null}
          </div>
          {running ? (
            <Button
              size="sm"
              aria-label="Stop (⌘.)"
              className="shrink-0 !bg-label !text-content data-[hovered]:!bg-label data-[hovered]:opacity-90"
              onPress={onStop}
            >
              <Icon of={Square} size="sm" className="fill-current" />
            </Button>
          ) : (
            <Button
              size="sm"
              variant={readyToSend ? "primary" : "default"}
              aria-label="Send (↵)"
              className="size-8 shrink-0 rounded-full"
              isDisabled={!readyToSend}
              onPress={() => submit()}
            >
              <ArrowUp />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
