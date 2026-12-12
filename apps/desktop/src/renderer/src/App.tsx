import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, SplitGroup, SplitPanel, SplitSeparator, useSplitPanelRef, useSplitSizes, type Selection } from "@read/ui";
import type { AgentContext } from "../../shared/contracts";
import { AddSheet } from "./AddSheet";
import { AgentPanel } from "./AgentPanel";
import { AgentView } from "./AgentView";
import { AppSidebar } from "./AppSidebar";
import { ListToolbar, ShellActions } from "./AppToolbar";
import type { ShellSlots } from "./ContentPane";
import { InboxView } from "./InboxView";
import { LibraryView, type LibraryNotice } from "./LibraryView";
import { QueueView } from "./QueueView";
import { SearchPalette } from "./SearchPalette";
import { SettingsSheet, type SettingsSection } from "./SettingsSheet";
import { SourcesView } from "./SourcesView";
import { YoutubeBridgeHost } from "./YoutubeBridgeHost";
import { agentStore, onAgentOpenSession, useAgentRunning } from "./agentStore";
import { updateStore } from "./updateStore";
import { read } from "./api";
import { isTypingTarget } from "./format";
import { applyTheme, loadPrefs } from "./readingPrefs";
import { useAgentSessions } from "./useAgentSessions";
import { useLibrary, type LibraryFocus } from "./useLibrary";
import { useLists } from "./useLists";
import type { MaterialQuoteJump } from "./quoteJump";
import { LayoutContext, useWindowLayoutMode, type CompactPane } from "./useLayoutMode";
import { CUT_LABELS, scopeFamily, useScope, type Scope } from "./useScope";

const SIDEBAR_KEY = "read:layout:sidebar-collapsed";
const SIDEBAR_MIN = 180;
const SIDEBAR_DEFAULT = 220;
const LIBRARY_CONTEXT: AgentContext = { kind: "library" };
const ALREADY_IN_LIBRARY = "Already in your library";

function loadSidebarCollapsed(): boolean {
  try { return localStorage.getItem(SIDEBAR_KEY) === "1"; } catch { return false; }
}
function saveSidebarCollapsed(collapsed: boolean) {
  try { localStorage.setItem(SIDEBAR_KEY, collapsed ? "1" : "0"); } catch { /* storage may be unavailable; the sidebar simply starts open next time */ }
}
/** How long the sidebar slide runs: read from the motion token that times it (styles.css), so the two never drift.
    The built stylesheet may write the token in seconds (".25s"). */
function slideMs(): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue("--duration-fast").trim();
  const amount = parseFloat(value);
  if (Number.isNaN(amount)) return 250;
  return value.endsWith("ms") ? amount : amount * 1000;
}
/** The part of the scope the Library answers to. */
function focusOf(scope: Scope): LibraryFocus {
  if (scope.kind === "library") return { cut: scope.id, tag: undefined };
  if (scope.kind === "tag") return { cut: "all", tag: scope.id };
  return { cut: "all", tag: undefined };
}

export function App() {
  const [scope, setScope] = useScope();
  const [askOpen, setAskOpen] = useState(false);
  const lists = useLists(scope.kind === "source" ? scope.id : undefined);
  const focus = useMemo(() => focusOf(scope), [scope]);
  const library = useLibrary(focus);
  const agentSessions = useAgentSessions();
  const agentRunning = useAgentRunning();
  const [agentStartError, setAgentStartError] = useState<string | undefined>(undefined);
  // A session the main process asked the window to show (a notification was clicked): the Agent scope selects it.
  const [requestedSession, setRequestedSession] = useState<{ id: string; nonce: number } | undefined>(undefined);
  const [inboxSelected, setInboxSelected] = useState<string | undefined>(undefined);
  const [queueSelected, setQueueSelected] = useState<string | undefined>(undefined);
  const [sourceSelected, setSourceSelected] = useState<string | undefined>(undefined);
  const [librarySelected, setLibrarySelected] = useState<Selection>(new Set());
  const [addOpen, setAddOpen] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | undefined>();
  // Adding a page or file that is in the library already opens the stored one and says so.
  const [addNotice, setAddNotice] = useState<LibraryNotice | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settings, setSettings] = useState<{ open: boolean; section?: SettingsSection | undefined }>({ open: false });
  const [routeError, setRouteError] = useState<string | undefined>(undefined);
  // A citation that quotes a passage: the reader of that material jumps to it once its body is up (see quoteJump.ts).
  const [quoteJump, setQuoteJump] = useState<MaterialQuoteJump | undefined>(undefined);
  const jumpNonce = useRef(0);
  const layoutMode = useWindowLayoutMode();
  const [userSidebarCollapsed, setUserSidebarCollapsed] = useState(loadSidebarCollapsed);
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false);
  const [compactPane, setCompactPane] = useState<CompactPane>("list");
  const sidebarRef = useSplitPanelRef();
  const shellSizes = useSplitSizes("shell");
  const storedSidebar = shellSizes.sizeOf("sidebar", SIDEBAR_DEFAULT);
  const sidebarWidth = storedSidebar >= SIDEBAR_MIN ? storedSidebar : SIDEBAR_DEFAULT;
  const inlineSidebarCollapsed = layoutMode !== "wide" || userSidebarCollapsed;
  const autoCollapsingRef = useRef(false);

  // Sync the inline sidebar panel when crossing the wide breakpoint without overwriting the user's wide-mode preference.
  useEffect(() => {
    const panel = sidebarRef.current;
    if (layoutMode === "wide") {
      setSidebarDrawerOpen(false);
      if (panel) {
        autoCollapsingRef.current = true;
        if (userSidebarCollapsed) panel.collapse();
        else if (panel.isCollapsed()) panel.resize(lastSidebarWidth.current);
        window.setTimeout(() => { autoCollapsingRef.current = false; }, 50);
      }
    } else if (panel && !panel.isCollapsed()) {
      autoCollapsingRef.current = true;
      panel.collapse();
      window.setTimeout(() => { autoCollapsingRef.current = false; }, 50);
    }
  }, [layoutMode, sidebarRef, userSidebarCollapsed]);

  // The reading theme applies to the whole window, whether or not a reader is open.
  useEffect(() => { applyTheme(loadPrefs().theme); }, []);
  // The agent store outlives every panel: it is started once here and follows the bridge's runs from then on.
  useEffect(() => {
    agentStore.start().catch((cause: unknown) => { setAgentStartError(cause instanceof Error ? cause.message : "Could not read the agent's runs."); });
    // The update store never rejects: a failed seed is shown in Settings › About and the sidebar stays quiet.
    void updateStore.start();
    return onAgentOpenSession((id) => { setRequestedSession({ id, nonce: Date.now() }); setScope({ kind: "agent" }); });
  }, [setScope]);
  // The panel library sizes panes with flex-grow and jumps on collapse; a transition on that property, enabled
  // only for the toggle, turns the jump into a slide without fighting the library's own layout or drag resizing.
  const [sidebarSliding, setSidebarSliding] = useState(false);
  const slidingRef = useRef(false);
  // The sidebar's content fills the panel, except during the slide, when it is pinned to this width so it moves behind the edge instead of squashing.
  const [slideWidth, setSlideWidth] = useState<number | undefined>(undefined);
  // The width the sidebar comes back at: the last one the user dragged to, never a slide frame.
  const lastSidebarWidth = useRef(sidebarWidth);
  const toggleSidebar = useCallback(() => {
    if (layoutMode !== "wide") {
      setSidebarDrawerOpen((open) => !open);
      return;
    }
    const panel = sidebarRef.current;
    if (!panel || slidingRef.current) return;
    const expanding = panel.isCollapsed();
    const width = expanding ? lastSidebarWidth.current : Math.round(panel.getSize().inPixels);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) { slidingRef.current = true; setSidebarSliding(true); setSlideWidth(width); }
    // The transition class lands on the next paint; the size change follows it so the first frame animates too.
    window.setTimeout(() => {
      if (expanding) panel.resize(width); else panel.collapse();
      // The collapsed state is read back from the panel itself once it settled, whatever the resize callbacks reported.
      window.setTimeout(() => {
        slidingRef.current = false; setSidebarSliding(false); setSlideWidth(undefined);
        const collapsed = panel.isCollapsed();
        setUserSidebarCollapsed(collapsed); saveSidebarCollapsed(collapsed);
      }, reduced ? 0 : slideMs() + 40);
    }, reduced ? 0 : 16);
  }, [layoutMode, sidebarRef]);
  const openSettings = useCallback((section?: SettingsSection) => setSettings({ open: true, section }), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Esc closes the sidebar drawer first, then the shell's Agent panel, then returns to list in compact mode.
      if (event.key === "Escape" && !event.defaultPrevented && !isTypingTarget(event.target)) {
        if (sidebarDrawerOpen) { setSidebarDrawerOpen(false); return; }
        if (askOpen) { setAskOpen(false); return; }
        if (layoutMode === "compact" && compactPane === "content") { setCompactPane("list"); return; }
      }
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key === "[" && layoutMode === "compact" && compactPane === "content") { event.preventDefault(); setCompactPane("list"); return; }
      if (event.key === "n") { event.preventDefault(); setAddOpen(true); }
      if (event.key === "k") { event.preventDefault(); setSearchOpen(true); }
      if (event.key === ",") { event.preventDefault(); openSettings(); }
      if (event.key === "\\") { event.preventDefault(); toggleSidebar(); }
      if (event.key.toLowerCase() === "j" && event.shiftKey) { event.preventDefault(); setScope({ kind: "agent" }); setCompactPane("list"); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [askOpen, compactPane, layoutMode, openSettings, setScope, sidebarDrawerOpen, toggleSidebar]);
  // ⌘J toggles the shell's Agent panel (the Library context); an open reader (listening on `document`, which fires
  // first) takes it for its material instead. In the Agent scope the conversation is the whole pane: ⌘J focuses its composer.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== "j" || event.shiftKey || event.defaultPrevented) return;
      event.preventDefault();
      if (scope.kind === "agent") { document.querySelector<HTMLTextAreaElement>('section[aria-label="Conversation"] textarea')?.focus(); return; }
      setAskOpen((open) => !open);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [scope.kind]);

  const inboxItems = scope.kind === "source" ? lists.sourceItems ?? [] : lists.inbox;
  // The first row is selected once a list arrives (or the selection left the visible list), so Enter / k / q / e have something to act on.
  useEffect(() => { if (inboxSelected === undefined || !inboxItems.some((item) => item.id === inboxSelected)) setInboxSelected(inboxItems[0]?.id); }, [inboxItems, inboxSelected]);
  useEffect(() => { if (queueSelected === undefined && lists.queue[0]) setQueueSelected(lists.queue[0].id); }, [lists.queue, queueSelected]);
  useEffect(() => { if (sourceSelected === undefined && lists.sources[0]) setSourceSelected(lists.sources[0].id); }, [lists.sources, sourceSelected]);

  // Opening a material from elsewhere (search, a citation, "Open in Library") must show it, whatever the Library was narrowed to.
  // A quote rides along as a jump request; the same material stays mounted, so the jump happens in place.
  const showMaterial = useCallback((id: string, quote?: string) => {
    library.setQuery(""); setScope({ kind: "library", id: "all" }); setLibrarySelected(new Set([id])); setAddNotice(undefined);
    setCompactPane("content");
    jumpNonce.current += 1;
    setQuoteJump(quote ? { materialId: id, quote, nonce: jumpNonce.current } : undefined);
  }, [library, setScope]);
  const submitUrl = async (url: string) => {
    setAddBusy(true); setAddError(undefined);
    const result = await read.openUrl(url);
    setAddBusy(false);
    if (!result.ok) { setAddError(result.message); return; }
    setAddOpen(false);
    await library.refresh();
    showMaterial(result.material.id);
    if (result.existing) setAddNotice({ materialId: result.material.id, text: ALREADY_IN_LIBRARY });
  };
  const submitFile = async (file: File) => {
    setAddBusy(true); setAddError(undefined);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await read.openFile({ name: file.name, mediaType: file.type, bytes });
    setAddBusy(false);
    if (!result.ok) { setAddOpen(true); setAddError(result.message); return; }
    setAddOpen(false);
    await library.refresh();
    showMaterial(result.material.id);
    if (result.existing) setAddNotice({ materialId: result.material.id, text: ALREADY_IN_LIBRARY });
  };
  const subscribed = async ({ source, added }: { source: { id: string }; added: number }) => {
    setAddOpen(false);
    await lists.refresh();
    if (added > 0) { setScope({ kind: "source", id: source.id }); return; }
    setSourceSelected(source.id); setScope({ kind: "sources" });
  };
  const openItemHit = async (id: string) => {
    setRouteError(undefined);
    try {
      const item = await read.getItem(id);
      if (!item) { setRouteError("That item is no longer in the inbox."); return; }
      if (item.queuedAt) { setQueueSelected(id); setScope({ kind: "queue" }); setCompactPane("content"); return; }
      setInboxSelected(id); setScope({ kind: "inbox" }); setCompactPane("content");
    } catch (cause: unknown) { setRouteError(cause instanceof Error ? cause.message : "Could not open that item."); }
  };
  useEffect(() => {
    const over = (event: DragEvent) => { event.preventDefault(); };
    const drop = (event: DragEvent) => {
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file) void submitFile(file);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", drop); };
  });
  const openLink = (url: string) => { window.open(url, "_blank", "noopener"); };

  const libraryScope = scope.kind === "library" || scope.kind === "tag";
  const source = scope.kind === "source" ? lists.sources.find((entry) => entry.id === scope.id) : undefined;
  const heading = (() => {
    switch (scope.kind) {
      case "inbox": return { title: "Inbox", count: inboxItems.length };
      case "queue": return { title: "Queue", count: lists.queue.length };
      case "agent": return { title: "Agent", count: agentSessions.sessions.length };
      case "sources": return { title: "Sources", count: lists.sources.length };
      case "source": return { title: source?.title ?? "Source", count: inboxItems.length };
      case "library": return { title: CUT_LABELS[scope.id], count: library.materials.length };
      case "tag": return { title: scope.id, count: library.materials.length };
    }
  })();
  const shellError = lists.error ?? routeError ?? agentStartError;
  const shell: ShellSlots = {
    listToolbar: <ListToolbar title={heading.title} count={heading.count} inset={inlineSidebarCollapsed} onShowSidebar={toggleSidebar}
      sort={libraryScope ? { value: library.sort, onChange: library.setSort } : undefined} />,
    trailing: <ShellActions addOpen={addOpen} onAdd={setAddOpen} searchOpen={searchOpen} onSearch={setSearchOpen} />,
    // The shell's Agent (the Library context) stands wherever no reader with its own panel is open; the Agent scope is the conversation itself.
    agentPanel: askOpen ? (
      <Panel title="Agent" onClose={() => setAskOpen(false)} className="h-full">
        <AgentPanel context={LIBRARY_CONTEXT} onOpenMaterial={showMaterial} onOpenLink={openLink} onOpenSettings={() => openSettings("agent")} />
      </Panel>
    ) : undefined,
  };
  const showContent = useCallback(() => setCompactPane("content"), []);
  const showList = useCallback(() => setCompactPane("list"), []);
  const layoutContext = useMemo(() => ({
    mode: layoutMode,
    compactPane,
    contentInset: layoutMode === "compact" && compactPane === "content",
    listTitle: heading.title,
    showContent,
    showList,
    toggleSidebar,
  }), [compactPane, heading.title, layoutMode, showContent, showList, toggleSidebar]);
  const chooseScope = useCallback((next: Scope) => {
    setScope(next);
    setCompactPane("list");
    setSidebarDrawerOpen(false);
  }, [setScope]);
  const view = (() => {
    switch (scope.kind) {
      case "inbox": case "source":
        return <InboxView key={scope.kind === "source" ? `source:${scope.id}` : "inbox"} sourceView={scope.kind === "source"} items={inboxItems} selectedId={inboxSelected} onSelect={setInboxSelected} refresh={lists.refresh} onOpenLink={openLink} onOpenMaterial={showMaterial} shell={shell} error={shellError}
          empty={scope.kind === "source" ? (lists.sourceItems ? "No articles from this source yet." : "Loading…") : "Inbox zero — sources bring new items here; ⌘N adds one."} />;
      case "queue":
        return <QueueView items={lists.queue} selectedId={queueSelected} onSelect={setQueueSelected} refresh={lists.refresh} onOpenLink={openLink} onOpenMaterial={showMaterial} shell={shell} error={shellError} />;
      case "library": case "tag":
        return <LibraryView library={library} selected={librarySelected} onSelectionChange={(selection) => { setLibrarySelected(selection); setAddNotice(undefined); }} onOpenLink={openLink} onOpenMaterial={showMaterial} jumpToQuote={quoteJump} onOpenSettings={(section) => openSettings(section ?? "agent")} shell={shell} narrowed={scope.kind === "tag" || scope.id !== "all"} notice={addNotice} />;
      case "agent":
        return <AgentView sessions={agentSessions} requestedSession={requestedSession} onOpenMaterial={showMaterial} onOpenLink={openLink} onOpenSettings={() => openSettings("agent")} shell={shell} />;
      case "sources":
        return <SourcesView sources={lists.sources} selectedId={sourceSelected} onSelect={setSourceSelected} refresh={lists.refresh} onOpenLink={openLink} onAdd={() => setAddOpen(true)} shell={shell} />;
    }
  })();

  return (
    <LayoutContext.Provider value={layoutContext}>
    {/* The panel library owns the panes' inline styles (no class hook), so the slide is a CSS rule keyed on this attribute. */}
    <div className="relative h-full" data-sidebar-sliding={sidebarSliding ? "true" : undefined} data-layout-mode={layoutMode}>
    <SplitGroup id="shell" aria-label="Window" className="h-full">
      {/* A collapsible panel mounted below its minimum starts collapsed: that is how the hidden sidebar comes back hidden. */}
      <SplitPanel id="sidebar" panelRef={sidebarRef} defaultSize={inlineSidebarCollapsed ? 0 : sidebarWidth} minSize={SIDEBAR_MIN} maxSize={320} collapsible collapsedSize={0} className="overflow-hidden"
        onResize={(size, id, previous) => {
          // Only a settled width at or above the minimum is worth remembering.
          if (size.inPixels >= SIDEBAR_MIN) {
            shellSizes.onResize("sidebar")(size, id, previous);
            if (!slidingRef.current) lastSidebarWidth.current = Math.round(size.inPixels);
          }
          // The mount report or breakpoint-driven auto-collapse never overwrites the user's wide-mode preference.
          if (previous === undefined || autoCollapsingRef.current || layoutMode !== "wide") return;
          const collapsed = size.inPixels === 0;
          setUserSidebarCollapsed(collapsed); saveSidebarCollapsed(collapsed);
        }}>
        <AppSidebar slideWidth={slideWidth} scope={scope} onScope={chooseScope} inbox={lists.inbox} queueCount={lists.queue.length} conversationCount={agentSessions.sessions.length} runningCount={agentRunning} tags={library.tags} sources={lists.sources} onHide={toggleSidebar} onOpenSettings={(section) => openSettings(section)} onOpenMaterial={(id) => showMaterial(id)} />
      </SplitPanel>
      {/* With the sidebar hidden the separator takes no room, so the list segment starts at the window's edge. */}
      <SplitSeparator aria-label="Resize sidebar" hit={inlineSidebarCollapsed ? 0 : 10} footprint={inlineSidebarCollapsed ? 0 : 1} line="always" className={inlineSidebarCollapsed ? "invisible" : ""} />
      <SplitPanel id="main" minSize={320}>
        {/* Keyed by family: each family keeps its own list width, applied when its group mounts. */}
        <div className="h-full min-h-0" data-compact-pane={layoutMode === "compact" ? compactPane : undefined}>
          <SplitGroup key={scopeFamily(scope)} id="content" aria-label="Content" className="h-full min-h-0">
            {view}
          </SplitGroup>
        </div>
      </SplitPanel>
      <AddSheet open={addOpen} busy={addBusy} error={addError} onClose={() => { setAddOpen(false); setAddError(undefined); }} onSubmit={(url) => void submitUrl(url)} onSubscribed={(result) => void subscribed(result)} />
      <SearchPalette open={searchOpen} onOpenChange={setSearchOpen} onOpenMaterial={showMaterial} onOpenItem={(id) => void openItemHit(id)} />
      <SettingsSheet open={settings.open} section={settings.section} onClose={() => setSettings({ open: false })} onOpenLink={openLink} />
    </SplitGroup>
    {layoutMode !== "wide" && sidebarDrawerOpen ? (
      <div className="fixed inset-0 z-40 flex" role="dialog" aria-modal="true" aria-label="Sidebar">
        <div className="drawer-backdrop-in absolute inset-0 bg-black/20 backdrop-blur-[1px]" onClick={() => setSidebarDrawerOpen(false)} />
        <div className="drawer-left-in relative z-10 h-full w-[240px] max-w-[82vw] border-r border-separator bg-content shadow-window">
          <AppSidebar scope={scope} onScope={chooseScope} inbox={lists.inbox} queueCount={lists.queue.length} conversationCount={agentSessions.sessions.length} runningCount={agentRunning} tags={library.tags} sources={lists.sources} onHide={() => setSidebarDrawerOpen(false)} onOpenSettings={(section) => { setSidebarDrawerOpen(false); openSettings(section); }} onOpenMaterial={(id) => { setSidebarDrawerOpen(false); showMaterial(id); }} />
        </div>
      </div>
    ) : null}
    <YoutubeBridgeHost />
    </div>
    </LayoutContext.Provider>
  );
}
