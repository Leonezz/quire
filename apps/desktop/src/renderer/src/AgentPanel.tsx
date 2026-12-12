import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, BookOpen, BookOpenText, ChevronRight, Files, Highlighter, Library, ListFilter, MessageCircleQuestion, Plus, Search, ShieldCheck, Sparkles, TextQuote, X } from "lucide-react";
import { AgentToolLine, AgentTurn, Button, DialogTrigger, Icon, Popover, ShimmerText } from "@read/ui";
import type { AgentAttachment, AgentContext, AgentModelInfo, AgentSandboxMode, AgentTask, Settings } from "../../shared/contracts";
import { read } from "./api";
import { AgentComposer, taskLabel, type AgentComposerHandle } from "./AgentComposer";
import { AgentMarkdown } from "./AgentMarkdown";
import { RecentReferences, useArticleReferences } from "./AgentReferences";
import { SessionsMenu } from "./AgentSessions";
import { blocksBackgroundShortcut, truncate } from "./format";
import { useAgent, type AgentTurnState, type AskFailure } from "./useAgent";
import { contextKeyOf, useAgentSessions } from "./useAgentSessions";
import { useMaterialTitles } from "./useMaterialTitles";
import { clearQuoteJumpReport, useQuoteJumpReport } from "./quoteJump";

interface QuickAction { label: string; task: AgentTask; text?: string; /** Needs the user's words: arms the composer instead of sending. */ prompts?: boolean }
const materialActions: QuickAction[] = [
  { label: "Explain", task: "explain" },
  { label: "Verify", task: "verify" },
  { label: "Related", task: "related" },
  { label: "Summarise", task: "summary" },
  { label: "Review highlights", task: "ask", text: "Read my highlights and notes on this material. Group them by theme, distinguish my notes from the author’s claims, and link each point to its original passage. If there are no annotations, say so." },
];
const libraryActions: QuickAction[] = [
  { label: "Brief recent", task: "summary" },
  { label: "Find related to…", task: "related", prompts: true },
  { label: "Synthesise", task: "synthesis" },
];

function actionIcon(task: AgentTask) {
  switch (task) {
    case "explain": return MessageCircleQuestion;
    case "verify": return ShieldCheck;
    case "related": return Search;
    case "summary": return BookOpenText;
    case "synthesis": return Files;
    default: return Highlighter;
  }
}

function contextLabel(context: AgentContext, subject: string): string {
  if (context.kind === "library") return "Library";
  if (context.kind === "material") return subject;
  return `selection: «${truncate(context.quote, 40)}»`;
}

/** What the user bubble says: the words as typed, or the canned task and its subject. */
export function promptLabel(task: AgentTask, text: string, context: AgentContext, subject: string, referenceCount = 0): string {
  if (text.trim()) return task === "ask" ? text.trim() : `${taskLabel[task]}: ${text.trim()}`;
  if (context.kind === "library" && referenceCount) {
    return `${taskLabel[task]} ${referenceCount === 1 ? "the referenced article" : "the referenced articles"}`;
  }
  const about = context.kind === "library" ? "the library" : context.kind === "selection" ? "this selection" : subject;
  return `${taskLabel[task]} ${about}`;
}

export interface AgentPanelProps {
  /** Decided by the caller: the shell passes the library, a reader its material or the selected passage. */
  context: AgentContext;
  /** The material's title, for the pill and the canned prompts (truncated to ~40 characters here). */
  subject?: string | undefined;
  /** Open this stored conversation instead of the context's most recent one; a new value opens that one (a reader's rebuild names its session). */
  sessionId?: string | undefined;
  startFresh?: boolean;
  onSessionChange?: ((sessionId: string | undefined) => void) | undefined;
  /** Offers "Open material" in the context row (the Agent view, where the material is not on screen). */
  openMaterialButton?: boolean | undefined;
  /** Wider transcript for a full-pane layout. */
  wide?: boolean | undefined;
  /** Opens a cited material; a citation that quotes a passage passes it, so the reader can jump there. */
  onOpenMaterial: (id: string, quote?: string) => void;
  onOpenLink: (url: string) => void;
  onClearSelection?: (() => void) | undefined;
  /** Opens the Settings sheet at the Agent section (Codex path, model), offered when the agent is unavailable. */
  onOpenSettings?: (() => void) | undefined;
}

/** The Agent panel: context row (pill, canned actions, new conversation, history), the transcript, the composer. */
export function AgentPanel({ context, subject: rawSubject, sessionId, startFresh, onSessionChange, openMaterialButton = false, wide = false, onOpenMaterial, onOpenLink, onClearSelection, onOpenSettings }: AgentPanelProps) {
  const { titles, summaries, error: titlesError, titleOf } = useMaterialTitles();
  const subject = truncate(rawSubject ?? (context.kind === "library" ? "the library" : (titles?.get(context.materialId) ?? "this material")), 40);
  const labelOf = useCallback((task: AgentTask, text: string, count?: number) => promptLabel(task, text, context, subject, count), [context, subject]);
  const agent = useAgent(context, { sessionId, startFresh, labelOf, onSessionChange });
  const { status, statusError, turns, running, sessionError, loadingSession, askFailure, stopError, authRequired, ask, retry, stop, login, loadSession, newConversation } = agent;
  const sessions = useAgentSessions();
  const [armedTask, setArmedTask] = useState<AgentTask>("ask");
  const [actionsOpen, setActionsOpen] = useState(false);
  const references = useArticleReferences(summaries, context.kind === "library" ? undefined : context.materialId);
  const composerKey = `${contextKeyOf(context)}/${agent.sessionId ?? "new"}`;
  // A panel may switch conversations in place through History.
  useEffect(() => {
    references.clear();
    setArmedTask("ask");
    setActionsOpen(false);
  }, [composerKey]);
  const [models, setModels] = useState<AgentModelInfo[]>([]);
  const [composerSettings, setComposerSettings] = useState<{ model: string; effort: Settings["agentReasoningEffort"]; sandboxMode: AgentSandboxMode }>({
    model: "",
    effort: "",
    sandboxMode: "readOnly",
  });
  const transcriptRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<AgentComposerHandle>(null);
  const [restoredFailure, setRestoredFailure] = useState<AskFailure>();
  const actions = context.kind === "library" ? libraryActions : materialActions;
  const available = status?.available === true;
  const canSend = available && !running && !references.missing && !loadingSession;

  const loadComposerConfig = useCallback(() => {
    read.getSettings?.()
      .then((loaded) => {
        setComposerSettings({
          model: loaded.agentModel,
          effort: loaded.agentReasoningEffort,
          sandboxMode: loaded.agentSandboxMode ?? "readOnly",
        });
      })
      .catch(() => undefined);
  }, []);

  const loadModels = useCallback(() => {
    if (!available) return;
    read.agentModels?.()
      .then((list) => { if (Array.isArray(list)) setModels(list); })
      .catch(() => undefined);
  }, [available]);

  useEffect(() => {
    loadComposerConfig();
    return read.onAgentStatusChanged?.(() => {
      loadComposerConfig();
      loadModels();
    });
  }, [loadComposerConfig, loadModels]);

  useEffect(() => {
    loadModels();
  }, [loadModels]);

  const updateComposerSetting = useCallback(async (patch: Partial<Pick<Settings, "agentModel" | "agentReasoningEffort" | "agentSandboxMode">>) => {
    setComposerSettings((current) => ({
      model: patch.agentModel ?? current.model,
      effort: patch.agentReasoningEffort ?? current.effort,
      sandboxMode: patch.agentSandboxMode ?? current.sandboxMode,
    }));
    try {
      const next = await read.updateSettings(patch);
      setComposerSettings({
        model: next.agentModel,
        effort: next.agentReasoningEffort,
        sandboxMode: next.agentSandboxMode ?? "readOnly",
      });
    } catch {
      loadComposerConfig();
    }
  }, [loadComposerConfig]);
  const contextSessions = useMemo(() => sessions.forContext(context), [sessions, context]);
  // A citation with a quote asked the reader to jump: the reader reports whether the passage was there.
  const jumpReport = useQuoteJumpReport();
  const openCitation = useCallback((id: string, quote?: string) => { clearQuoteJumpReport(); if (quote) onOpenMaterial(id, quote); else onOpenMaterial(id); }, [onOpenMaterial]);

  // Follow the stream: the transcript stays pinned to its end unless the reader scrolled up.
  const lastLength = useMemo(() => turns.reduce((sum, turn) => sum + turn.answer.length + turn.tools.length, 0), [turns]);
  useEffect(() => {
    const node = transcriptRef.current;
    if (!node) return;
    const nearEnd = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
    if (nearEnd) node.scrollTop = node.scrollHeight;
  }, [lastLength, turns.length]);

  // ⌘. stops the running turn from anywhere in the window.
  useEffect(() => {
    if (!running) return;
    const onKey = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.key === "." && !blocksBackgroundShortcut(event)) { event.preventDefault(); void stop(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, stop]);

  const send = async (task: AgentTask, text: string, attachments?: AgentAttachment[]) => {
    const response = ask(task, text.trim(), attachments, references.ids);
    references.clear();
    setArmedTask("ask");
    setRestoredFailure(undefined);
    const failure = await response;
    // A refused turn never entered history. Keep its files and references editable.
    if (failure && (references.ids.length || attachments?.length)) {
      references.ids.forEach(references.add);
      setArmedTask(task);
      setRestoredFailure(failure);
      return false;
    }
    return true;
  };

  const focusComposer = () => composerRef.current?.focus();
  const quick = (action: QuickAction) => {
    setActionsOpen(false);
    if (action.prompts) { setArmedTask(action.task); requestAnimationFrame(focusComposer); return; }
    composerRef.current?.submit(action);
  };
  const empty = !loadingSession && !turns.length && !askFailure && !sessionError;
  const welcome = empty && wide && context.kind === "library";
  const placeholder = !available ? "The agent is not available" : armedTask !== "ask" ? `${taskLabel[armedTask]}…`
    : welcome ? "Ask a question, or type @ to reference an article…"
    : context.kind === "library" ? "Ask your library or type @…" : `Ask about ${context.kind === "selection" ? "this selection" : subject}…`;
  const ContextIcon = context.kind === "library" ? Library : context.kind === "selection" ? TextQuote : BookOpen;
  const actionButtons = (menu: boolean) => actions.map((action) => {
    const Glyph = actionIcon(action.task);
    return (
      <Button key={action.label} size="sm" variant="quiet" isDisabled={!canSend} onPress={() => quick(action)}
        className={menu ? "w-full justify-start rounded-control px-2 text-label" : "h-8 gap-1.5 border border-separator bg-content px-3 text-label-2 shadow-[inset_0_0_0_1px_var(--separator)]"}>
        <Glyph className="text-label-2" />{references.ids.length && action.label === "Brief recent" ? "Summarise" : action.label}
      </Button>
    );
  });

  return (
    <div data-agent-panel="" className={`@container/agent flex min-h-0 min-w-0 flex-1 flex-col gap-3 ${welcome ? "list-scroll overflow-y-auto px-1" : ""}`}>
      {!welcome ? (
        <div className="flex min-w-0 shrink-0 items-center gap-1.5">
          <Icon of={ContextIcon} className="text-label-2" />
          <span className="min-w-0 truncate text-[13px] font-medium text-label" title={context.kind === "selection" ? context.quote : rawSubject}>{contextLabel(context, subject)}</span>
          {context.kind === "selection" && onClearSelection ? <Button variant="quiet" size="sm" aria-label="Drop the selection" onPress={onClearSelection}><X /></Button> : null}
          {openMaterialButton && context.kind !== "library" ? <Button variant="quiet" size="sm" aria-label="Open material" onPress={() => onOpenMaterial(context.materialId)}><ArrowUpRight /></Button> : null}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {turns.length ? (
              <DialogTrigger isOpen={actionsOpen} onOpenChange={setActionsOpen}>
                <Button variant="quiet" size="sm" aria-label="Quick actions" className="gap-1.5 px-1.5"><ListFilter /><span className="@max-[379px]/agent:hidden">Actions</span></Button>
                <Popover aria-label="Quick actions" placement="bottom end" className="grid min-w-44 gap-px p-1.5">{actionButtons(true)}</Popover>
              </DialogTrigger>
            ) : null}
            {!wide ? (
              <>
                <Button variant="quiet" size="sm" aria-label="New conversation" isDisabled={running || (!turns.length && !askFailure)} onPress={newConversation}><Plus /></Button>
                <SessionsMenu sessions={contextSessions} currentId={agent.sessionId} onOpen={(id) => void loadSession(id)} onDelete={async (id) => { await sessions.remove(id); if (id === agent.sessionId) newConversation(); }} />
              </>
            ) : null}
          </div>
        </div>
      ) : null}
      <div ref={transcriptRef} className={welcome ? "mx-auto mt-auto w-full max-w-[650px] shrink-0 pt-4" : "list-scroll -mx-1 flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-1 pb-1"}>
        <div className={`flex min-w-0 flex-col gap-5 ${wide ? "mx-auto w-full max-w-[720px]" : ""} ${empty && !welcome ? "my-auto" : ""}`}>
          {loadingSession ? <p className="text-[12px] text-label-3">Opening the conversation…</p> : null}
          {empty ? (
            <div className={`flex flex-col items-center text-center ${welcome ? "mb-3" : "py-4"}`}>
              <div aria-hidden="true" className="relative mb-4 grid size-11 place-items-center rounded-[14px] bg-accent-soft text-accent-text">
                <Icon of={BookOpen} size="lg" />
                <Icon of={Sparkles} size="sm" className="absolute right-1 top-1 bg-accent-soft" />
              </div>
              <h2 className={`m-0 font-serif font-medium tracking-[-.025em] text-label ${welcome ? "text-[34px] leading-[1.15]" : "text-[23px] leading-7"}`}>
                {context.kind === "library" ? "Ask your library" : context.kind === "selection" ? "Explore this passage" : "Ask about this article"}
              </h2>
              {!welcome ? (
                <>
                  <p className="mt-2 max-w-[28ch] text-[13px] leading-5 text-label-2">Type @ to bring other articles into the conversation.</p>
                  <div className="mt-5 flex flex-wrap justify-center gap-2">{actionButtons(false)}</div>
                </>
              ) : null}
            </div>
          ) : null}
          {sessions.error ? <p role="alert" className="t-text-in text-[12.5px] text-red-text">{sessions.error}</p> : null}
          {sessionError ? <p role="alert" className="t-text-in text-[12.5px] text-red-text">{sessionError}</p> : null}
          {titlesError ? <p role="alert" className="t-text-in text-[12.5px] text-red-text">{titlesError}</p> : null}
          {turns.map((turn) => <TurnView key={turn.id} turn={turn} titleOf={titleOf} onOpenLink={onOpenLink} onOpenMaterial={openCitation} onRetry={canSend ? () => void retry(turn) : undefined} />)}
          {jumpReport && !jumpReport.found ? <p role="status" className="t-text-in text-[12px] text-label-3">Opened; the quoted passage was not found</p> : null}
          {askFailure ? <AskFailureLine failure={askFailure} onRetry={canSend ? () => {
            if (askFailure === restoredFailure) composerRef.current?.submit();
            else void retry({ task: askFailure.task, prompt: askFailure.text, referenceIds: askFailure.referenceIds });
          } : undefined} /> : null}
          {stopError ? <p role="alert" className="t-text-in text-[12.5px] text-red-text">{stopError}</p> : null}
        </div>
      </div>

      <div className={welcome ? "mx-auto mb-auto w-full max-w-[650px] shrink-0 pb-8" : wide ? "mx-auto w-full max-w-[720px]" : "min-w-0"}>
        <AgentComposer key={composerKey} references={references} spacious={welcome} loadingSession={loadingSession} status={status} statusError={statusError} authRequired={authRequired} running={running} placeholder={placeholder}
          armedTask={armedTask} onArmedTaskChange={setArmedTask} onSend={send} onStop={() => void stop()} onLogin={login} onOpenSettings={onOpenSettings} composerRef={composerRef}
          models={models} model={composerSettings.model} onModelChange={(next) => void updateComposerSetting({ agentModel: next })}
          effort={composerSettings.effort} onEffortChange={(next) => void updateComposerSetting({ agentReasoningEffort: next })}
          sandboxMode={composerSettings.sandboxMode} onSandboxModeChange={(next) => void updateComposerSetting({ agentSandboxMode: next })} />
        {welcome ? (
          <>
            <div className="mt-4 flex flex-wrap justify-center gap-2">{actionButtons(false)}</div>
            {available ? <RecentReferences references={references} onPick={(id) => {
              if (references.ids.includes(id)) references.remove(id); else references.add(id);
              focusComposer();
            }} /> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** The bridge would not start the question: why, in one line, and Retry once it can. "Still answering" is this session's own turn, which the composer already shows. */
function AskFailureLine({ failure, onRetry }: { failure: AskFailure; onRetry: (() => void) | undefined }) {
  const text = failure.code === "TURN_RUNNING" ? "Still answering — wait for this conversation's turn to finish, or stop it."
    : failure.code === "AGENT_UNAVAILABLE" ? "The agent is not available — see below."
    : failure.code === "AUTH_REQUIRED" ? "Sign in first — see below."
    : failure.message;
  return (
    <p role="alert" className="t-text-in flex flex-wrap items-center gap-2 text-[12.5px] text-red-text">
      <span>{text}</span>
      {onRetry && failure.code !== "AGENT_UNAVAILABLE" && failure.code !== "AUTH_REQUIRED" ? <Button size="sm" onPress={onRetry}>Retry</Button> : null}
    </p>
  );
}

/** Leave live activity and errors visible, tuck successful calls behind a disclosure. */
function TurnActivity({ turn }: { turn: AgentTurnState }) {
  if (!turn.tools.length) return null;
  const rows = <div className="grid gap-1">{turn.tools.map((tool) => <AgentToolLine key={tool.key} name={tool.name} status={tool.status} summary={tool.summary} count={tool.count} />)}</div>;
  if (turn.status !== "done" || turn.tools.some((tool) => tool.status !== "done")) return rows;
  const count = turn.tools.reduce((sum, tool) => sum + (tool.count ?? 1), 0);
  return (
    <details className="group min-w-0 text-[12px] text-label-2">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-control outline-none hover:text-label focus-visible:ring-2 focus-visible:ring-accent-ring group-open:mb-2 [&::-webkit-details-marker]:hidden">
        <Icon of={ChevronRight} size="sm" className="group-open:rotate-90" />{count} {count === 1 ? "step" : "steps"}
      </summary>
      {rows}
    </details>
  );
}

/** One exchange: the user bubble, the tool lines, the answer (streaming or final), and how it ended. */
function TurnView({ turn, titleOf, onOpenLink, onOpenMaterial, onRetry }: { turn: AgentTurnState; titleOf: (id: string) => string | undefined; onOpenLink: (url: string) => void; onOpenMaterial: (id: string, quote?: string) => void; onRetry: (() => void) | undefined }) {
  const timedOut = turn.status === "failed" && turn.code === "TURN_TIMEOUT";
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      <div className="grid min-w-0 gap-1.5">
        {turn.referenceIds?.length ? (
          <div className="flex min-w-0 flex-wrap justify-end gap-1.5" role="group" aria-label="Referenced articles">
            {turn.referenceIds.map((id) => {
              const title = titleOf(id);
              return (
                <button key={id} type="button" title={title} disabled={!title} aria-label={title ? `Open reference: ${title}` : "Article unavailable"}
                  className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-[8px] bg-accent-soft px-2 text-[12px] font-medium text-accent-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent-ring disabled:bg-fill disabled:text-label-3"
                  onClick={() => onOpenMaterial(id)}>
                  <Icon of={BookOpen} size="sm" />
                  <span className="max-w-[30ch] truncate">{title ?? "Article unavailable"}</span>
                  {title ? <Icon of={ArrowUpRight} size="sm" /> : null}
                </button>
              );
            })}
          </div>
        ) : null}
        <AgentTurn role="user" className="[&>p]:min-w-0 [&>p]:rounded-[15px] [&>p]:text-[14px] [&>p]:leading-[21px]">{turn.label}</AgentTurn>
      </div>
      <TurnActivity turn={turn} />
      {turn.answer || turn.status === "running" ? (
        <AgentTurn role="agent">
          {turn.answer ? <AgentMarkdown text={turn.answer} className={`!text-[14px] !leading-[1.6] @min-[520px]/agent:!text-[15px] ${turn.status === "running" ? "t-stream" : ""}`} onOpenLink={onOpenLink} onOpenMaterial={onOpenMaterial} titleOf={titleOf} sources={turn.sources} /> : null}
          {turn.status === "running" ? (
            // The caret alone while the answer streams; with "Thinking…" while the bridge has not started the turn yet.
            <span role="status" aria-label={turn.pending ? "Thinking" : "Answering"} className="mt-1 inline-flex items-center gap-1.5 align-text-bottom text-[12.5px] text-label-3">
              <i aria-hidden="true" className="inline-block h-[15px] w-[7px] animate-pulse rounded-[2px] bg-label-3" />
              {turn.pending ? <ShimmerText>Thinking…</ShimmerText> : null}
            </span>
          ) : null}
        </AgentTurn>
      ) : null}
      {turn.status === "interrupted" ? <p className="text-[12.5px] text-label-3">Stopped{turn.error ? ` · ${turn.error}` : "."}</p> : null}
      {timedOut ? (
        <p role="alert" className="t-text-in flex flex-wrap items-center gap-2 text-[12.5px] text-label-2">
          <span>The agent took too long to answer.</span>
          {onRetry ? <Button size="sm" onPress={onRetry}>Retry</Button> : null}
        </p>
      ) : turn.status === "failed" ? (
        <p role="alert" className="t-text-in text-[12.5px] text-red-text">{turn.error ?? "The agent did not answer."}</p>
      ) : null}
    </div>
  );
}
