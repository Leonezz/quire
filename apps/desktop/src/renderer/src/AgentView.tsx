import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquareText, SquarePen, Trash2 } from "lucide-react";
import { Button, Icon, ItemList, ItemRow, Kbd, ShimmerText } from "@read/ui";
import type { AgentContext, AgentSessionSummary } from "../../shared/contracts";
import { AgentPanel } from "./AgentPanel";
import { DeleteSessionSheet, sessionMeta } from "./AgentSessions";
import { useAgentRuns } from "./agentStore";
import { ContentToolbar } from "./AppToolbar";
import { ContentColumn, ContentPane, EmptySentence, ListColumn, type ShellSlots } from "./ContentPane";
import { ErrorBoundary } from "./ErrorBoundary";
import { InlineError } from "./ItemPreview";
import { blocksBackgroundShortcut, isTypingTarget, relativeTime } from "./format";
import type { AgentSessions } from "./useAgentSessions";
import { sessionContextLabel } from "./useAgentSessions";
import { useLayout } from "./useLayoutMode";
import { useMaterialTitles } from "./useMaterialTitles";

const LIBRARY: AgentContext = { kind: "library" };

/** What the right pane shows: a stored session, or a fresh conversation in the Library context. `key` remounts the panel on every explicit choice. */
type Shown = { key: number; sessionId: string | undefined; context: AgentContext };

export interface AgentViewProps {
  sessions: AgentSessions;
  /** A session the shell was asked to show (a notification was clicked); each request carries a fresh nonce. */
  requestedSession?: { id: string; nonce: number } | undefined;
  onOpenMaterial: (id: string) => void;
  onOpenLink: (url: string) => void;
  onOpenSettings: () => void;
  shell: ShellSlots;
}

/** The sessions with a turn in flight first (they are what the reader came to see), the rest as stored: most recent first. */
export function orderSessions(sessions: readonly AgentSessionSummary[], running: ReadonlySet<string>): AgentSessionSummary[] {
  return [...sessions.filter((session) => running.has(session.id)), ...sessions.filter((session) => !running.has(session.id))];
}

/**
 * The Agent scope: every conversation on the left (title, what it is about, when, how many turns; the ones
 * answering right now first), the chosen one on the right in a full-width panel; "New conversation" in the
 * toolbar. ⌫ deletes the selected conversation after asking.
 */
export function AgentView({ sessions, requestedSession, onOpenMaterial, onOpenLink, onOpenSettings, shell }: AgentViewProps) {
  const { mode, showContent } = useLayout();
  const { titles, titleOf } = useMaterialTitles();
  const runs = useAgentRuns();
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [shown, setShown] = useState<Shown>({ key: 0, sessionId: undefined, context: LIBRARY });
  const [deleting, setDeleting] = useState<AgentSessionSummary | undefined>(undefined);
  const byId = useMemo(() => new Map(sessions.sessions.map((session) => [session.id, session])), [sessions.sessions]);
  const running = useMemo(() => new Set([...runs.values()].filter((run) => !run.outcome).map((run) => run.sessionId)), [runs]);
  const ordered = useMemo(() => orderSessions(sessions.sessions, running), [sessions.sessions, running]);
  const current = selected ? byId.get(selected) : undefined;
  const subject = shown.context.kind === "library" ? undefined : titles?.get(shown.context.materialId);

  const show = (session: AgentSessionSummary) => { setSelected(session.id); setShown((previous) => ({ key: previous.key + 1, sessionId: session.id, context: session.context })); };
  const fresh = () => { setSelected(undefined); setShown((previous) => ({ key: previous.key + 1, sessionId: undefined, context: LIBRARY })); };
  // The first conversation is shown once the list arrives, so the pane is never empty for no reason.
  useEffect(() => {
    if (selected !== undefined || shown.sessionId !== undefined) return;
    const first = ordered[0];
    if (first && shown.key === 0) show(first);
  }, [ordered, selected, shown]);
  // A requested session is shown once (per request) as soon as the list knows it.
  const handledRequest = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!requestedSession || handledRequest.current === requestedSession.nonce) return;
    const session = byId.get(requestedSession.id);
    if (!session) return;
    handledRequest.current = requestedSession.nonce;
    show(session);
    if (mode === "compact") showContent();
  }, [requestedSession, byId, mode, showContent]);

  // ⌫ / Delete on the selected conversation asks to delete it, unless the focus is in a text field.
  useEffect(() => {
    if (!current) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.key !== "Backspace" && event.key !== "Delete") || blocksBackgroundShortcut(event) || isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      setDeleting(current);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current]);

  const remove = async (id: string) => {
    await sessions.remove(id);
    if (selected === id) fresh();
  };

  const footer = current ? (
    <div className="flex items-center gap-2 border-t border-separator px-3 py-1.5 text-[12.5px] text-label-2">
      <span className="min-w-0 truncate">{sessionMeta(current)}</span>
      <Button size="sm" variant="quiet" className="ml-auto shrink-0 whitespace-nowrap text-red-text" onPress={() => setDeleting(current)}><Trash2 />Delete <Kbd className="@max-[299px]/list:hidden">⌫</Kbd></Button>
    </div>
  ) : undefined;
  const start = () => { fresh(); if (mode === "compact") showContent(); };
  const compose = <Button size="sm" variant="plain" className="gap-1.5" onPress={start}><SquarePen />New conversation</Button>;
  const toolbar = <ContentToolbar actions={compose} trailing={shell.trailing} />;

  return (
    <>
      <ListColumn family="agent" toolbar={shell.listToolbar} footer={footer}>
        {sessions.error ? <div className="p-3"><InlineError title="The conversations could not be loaded." message={sessions.error} /></div> : null}
        {/* `dependencies`: the collection caches rows by item, so the context label must be told when the titles arrive. */}
        {sessions.sessions.length ? (
          <ItemList aria-label="Conversations" items={ordered} dependencies={[titles, running]} selectionMode="single" selectionBehavior="replace" selectedKeys={selected ? new Set([selected]) : new Set()}
            onSelectionChange={(keys) => { const key = keys === "all" ? undefined : [...keys][0]; const session = key === undefined ? undefined : byId.get(String(key)); if (session && session.id !== selected) { show(session); if (mode === "compact") showContent(); } }} className="flex-1">
            {(session) => (
              <ItemRow id={session.id} title={session.title} source={sessionContextLabel(session.context, titleOf)} time={relativeTime(session.updatedAt)} state="read" signals={[`${session.turnCount} ${session.turnCount === 1 ? "turn" : "turns"}`]}
                detail={running.has(session.id) ? <span role="status" className="t-text-in text-[12px] [--shimmer-base:var(--purple-text)]"><ShimmerText>answering…</ShimmerText></span> : undefined} />
            )}
          </ItemList>
        ) : sessions.loaded && !sessions.error ? (
          <div className="m-auto flex max-w-[254px] flex-col items-center gap-1.5 px-5 text-center">
            <Icon of={MessageSquareText} size="lg" className="mb-2 text-label-3" />
            <h3 className="text-[14px] font-medium text-label">No conversations yet</h3>
            <p className="text-[13px] leading-5 text-label-2">Press ⌘J while reading to ask about an article or a selected passage.</p>
            {mode === "compact" ? compose : null}
          </div>
        ) : null}
      </ListColumn>
      <ContentColumn>
        <ContentPane toolbar={toolbar}>
          <section aria-label="Conversation" className="flex h-full min-h-0 flex-col px-5 pb-4 pt-4">
            {/* The panel labels stored turns with the material's title, so it mounts once the titles are known. */}
            {titles === undefined ? <EmptySentence>Opening…</EmptySentence> : (
              <ErrorBoundary key={shown.key} label="The agent panel">
                <AgentPanel key={shown.key} context={shown.context} subject={subject} sessionId={shown.sessionId} startFresh={shown.sessionId === undefined} onSessionChange={(id) => { if (id) setSelected(id); }} openMaterialButton wide
                  onOpenMaterial={onOpenMaterial} onOpenLink={onOpenLink} onOpenSettings={onOpenSettings} />
              </ErrorBoundary>
            )}
          </section>
        </ContentPane>
      </ContentColumn>
      <DeleteSessionSheet session={deleting} onDelete={remove} onClose={() => setDeleting(undefined)} />
    </>
  );
}
