import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ellipsis } from "lucide-react";
import { safeExternalUrl } from "@read/reader";
import { Button, ConfirmSheet, Menu, MenuItem, MenuTrigger, Panel, Presence, Sheet, SheetDialog, SheetFooter, SplitGroup, SplitPanel, SplitSeparator, TextField, useSplitPanelRef, useSplitSizes, type Selection } from "@read/ui";
import type { AgentContext, ItemRecord, TagCount } from "../../shared/contracts";
import { AddSheet } from "./AddSheet";
import { AgentPanel } from "./AgentPanel";
import { AgentView } from "./AgentView";
import { AppSidebar, inboxTotal } from "./AppSidebar";
import { ListToolbar, ShellActions } from "./AppToolbar";
import { SidebarDrawer, type ShellSlots } from "./ContentPane";
import { HighlightsView } from "./HighlightsView";
import { useReadingProgress } from "./readingProgress";
import { InboxView } from "./InboxView";
import { LibraryView, type LibraryNotice } from "./LibraryView";
import { QueueView } from "./QueueView";
import { HistoryPreview, SearchPalette } from "./SearchPalette";
import { SettingsSheet, type SettingsSection } from "./SettingsSheet";
import { SourcesView } from "./SourcesView";
import { YoutubeBridgeHost } from "./YoutubeBridgeHost";
import { agentStore, onAgentOpenSession, useAgentRunning } from "./agentStore";
import { updateStore } from "./updateStore";
import { useAddMaterial } from "./useAddMaterial";
import { isPreview, read } from "./api";
import { blocksBackgroundShortcut, isTypingTarget } from "./format";
import { applyTheme, loadPrefs } from "./readingPrefs";
import { useAgentSessions } from "./useAgentSessions";
import { inProgress, useLibrary, type LibraryFocus } from "./useLibrary";
import { useLists } from "./useLists";
import type { MaterialQuoteJump } from "./quoteJump";
import { LayoutContext, useWindowLayoutMode, type CompactPane } from "./useLayoutMode";
import { CUT_LABELS, scopeFamily, useScope, type Scope } from "./useScope";

const SIDEBAR_KEY = "read:layout:sidebar-collapsed";
const SIDEBAR_MIN = 180;
const SIDEBAR_DEFAULT = 220;
const LIBRARY_CONTEXT: AgentContext = { kind: "library" };
const ALREADY_IN_LIBRARY = "Already in your library";

const SAMPLE = `# Reading in Quire

Start with a question you want this piece to answer. As you read, mark one passage that changes your mind.

## Leave a trail

Select a sentence to highlight it or add a note. Try writing down why it matters. Press **n** to return to your notes, or export them as Markdown.

## Make room for the text

Open the typography menu to adjust the font, line spacing and column width. Press **t** to explore the outline.

## Come back later

Your place is saved as you scroll. Use **Continue Reading** for work in progress and **Read Later** for pieces you plan to start.
`;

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
  const fullLibrary = useLibrary(focus);
  const progress = useReadingProgress(focus.cut === "continue");
  const [highlightCount, setHighlightCount] = useState(0);
  const agentSessions = useAgentSessions();
  const agentRunning = useAgentRunning();
  const [agentStartError, setAgentStartError] = useState<string | undefined>(undefined);
  // A session the main process asked the window to show (a notification was clicked): the Agent scope selects it.
  const [requestedSession, setRequestedSession] = useState<{ id: string; nonce: number } | undefined>(undefined);
  const [inboxSelected, setInboxSelected] = useState<string | undefined>(undefined);
  const [sourceItemSelected, setSourceItemSelected] = useState<Record<string, string | undefined>>({});
  const [queueSelected, setQueueSelected] = useState<string | undefined>(undefined);
  const [sourceSelected, setSourceSelected] = useState<string | undefined>(undefined);
  const activeSourceId = scope.kind === "source" ? scope.id : undefined;
  const activeSourceSelection = activeSourceId ? sourceItemSelected[activeSourceId] : undefined;
  const setActiveSourceSelection = useCallback((id: string | undefined) => {
    if (!activeSourceId) return;
    setSourceItemSelected((prev) => (prev[activeSourceId] === id ? prev : { ...prev, [activeSourceId]: id }));
  }, [activeSourceId]);
  const [librarySelected, setLibrarySelected] = useState<Selection>(new Set());
  const continuing = focus.cut === "continue";
  const openId = librarySelected !== "all" && librarySelected.size === 1 ? String([...librarySelected][0]) : undefined;
  const materials = useMemo(() => continuing ? inProgress(fullLibrary.materials, progress, openId) : fullLibrary.materials,
    [continuing, fullLibrary.materials, progress, openId]);
  const library = { ...fullLibrary, materials };
  const [historyItem, setHistoryItem] = useState<ItemRecord>();
  const [searchNavigation, setSearchNavigation] = useState(0);
  // Adding a page or file that is in the library already opens the stored one and says so.
  const [addNotice, setAddNotice] = useState<LibraryNotice | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settings, setSettings] = useState<{ open: boolean; section?: SettingsSection | undefined }>({ open: false });
  const [renamingTag, setRenamingTag] = useState<{ from: string; draft: string; busy: boolean; error?: string } | undefined>(undefined);
  const [deletingTag, setDeletingTag] = useState<{ entry: TagCount; busy: boolean; error?: string } | undefined>(undefined);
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

  const showMaterial = useCallback((id: string, quote?: string) => {
    library.setQuery(""); setScope({ kind: "library", id: "all" }); setLibrarySelected(new Set([id])); setAddNotice(undefined);
    setCompactPane("content");
    setHistoryItem(undefined);
    jumpNonce.current += 1;
    setQuoteJump(quote ? { materialId: id, quote, nonce: jumpNonce.current } : undefined);
  }, [library.setQuery, setScope]);
  const onAdded = useCallback(async (id: string, existing: boolean) => {
    await library.refresh();
    showMaterial(id);
    if (existing) setAddNotice({ materialId: id, text: ALREADY_IN_LIBRARY });
  }, [library.refresh, showMaterial]);
  const add = useAddMaterial(onAdded);
  const { open: addOpen, setOpen: setAddOpen } = add;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (blocksBackgroundShortcut(event)) return;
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
      if (!(event.metaKey || event.ctrlKey) || event.key !== "j" || event.shiftKey || blocksBackgroundShortcut(event)) return;
      event.preventDefault();
      if (scope.kind === "agent") { document.querySelector<HTMLTextAreaElement>('section[aria-label="Conversation"] textarea')?.focus(); return; }
      setAskOpen((open) => !open);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [scope.kind]);

  const inboxItems = scope.kind === "source" ? lists.sourceItems ?? [] : lists.inbox;
  // The first row is selected once a list arrives (or the selection left the visible list), so Enter / k / q / e have something to act on.
  useEffect(() => {
    if (scope.kind !== "inbox") return;
    if (inboxSelected === undefined || !lists.inbox.some((item) => item.id === inboxSelected)) {
      setInboxSelected(lists.inbox[0]?.id);
    }
  }, [scope.kind, lists.inbox, inboxSelected]);
  useEffect(() => {
    if (scope.kind !== "source" || lists.sourceItems === undefined) return;
    const currentId = sourceItemSelected[scope.id];
    if (currentId === undefined || !lists.sourceItems.some((item) => item.id === currentId)) {
      const fallback = lists.sourceItems[0]?.id;
      if (currentId !== fallback) {
        setSourceItemSelected((prev) => ({ ...prev, [scope.id]: fallback }));
      }
    }
  }, [scope, lists.sourceItems, sourceItemSelected]);
  useEffect(() => { if (queueSelected === undefined && lists.queue[0]) setQueueSelected(lists.queue[0].id); }, [lists.queue, queueSelected]);
  useEffect(() => { if (sourceSelected === undefined && lists.sources[0]) setSourceSelected(lists.sources[0].id); }, [lists.sources, sourceSelected]);

  const subscribed = async ({ source, added }: { source: { id: string }; added: number }) => {
    add.close();
    setCompactPane("list");
    await lists.refresh();
    if (added > 0) { setScope({ kind: "source", id: source.id }); return; }
    setSourceSelected(source.id); setScope({ kind: "sources" });
  };
  const openItemHit = async (id: string) => {
    setRouteError(undefined);
    try {
      const item = await read.getItem(id);
      if (!item) { setRouteError("This item is no longer available."); return; }
      if (item.materialId && (item.keptAt || item.openedAt)) { showMaterial(item.materialId); return; }
      if (lists.queue.some((row) => row.id === id)) {
        setQueueSelected(id); setScope({ kind: "queue" });
      } else if (lists.inbox.some((row) => row.id === id)) {
        setInboxSelected(id); setScope({ kind: "inbox" });
      } else {
        setHistoryItem(item);
        return;
      }
      setSearchNavigation((n) => n + 1);
      setCompactPane("content");
    } catch (cause: unknown) { setRouteError(cause instanceof Error ? cause.message : "Could not open that item."); }
  };
  const openLink = (url: string) => { const safe = safeExternalUrl(url); if (safe) window.open(safe, "_blank", "noopener,noreferrer"); };

  const libraryScope = scope.kind === "library" || scope.kind === "tag";
  const source = scope.kind === "source" ? lists.sources.find((entry) => entry.id === scope.id) : undefined;
  const heading = (() => {
    switch (scope.kind) {
      case "inbox": {
        const total = inboxTotal(lists.sources, inboxItems.length);
        return { title: "Inbox", count: total > inboxItems.length ? `${inboxItems.length} of ${total}` : total };
      }
      case "queue": return { title: "Read Later", count: lists.queue.length };
      case "agent": return { title: "Agent", count: agentSessions.sessions.length };
      case "sources": return { title: "Sources", count: lists.sources.length };
      case "source": return { title: source?.title ?? "Source", count: inboxItems.length };
      case "library": return { title: CUT_LABELS[scope.id], count: scope.id === "highlights" ? highlightCount : library.materials.length };
      case "tag": return { title: scope.id, count: library.materials.length };
    }
  })();
  const shellError = lists.error ?? agentStartError;
  const openRenameTag = useCallback((tag: string) => {
    setRenamingTag({ from: tag, draft: tag, busy: false });
  }, []);
  const openDeleteTag = useCallback((entry: TagCount) => {
    setDeletingTag({ entry, busy: false });
  }, []);
  const activeTagEntry = scope.kind === "tag"
    ? (library.tags.find((entry) => entry.tag.toLowerCase() === scope.id.toLowerCase()) ?? { tag: scope.id, count: library.materials.length })
    : undefined;
  const tagActions = activeTagEntry ? (
    <MenuTrigger>
      <Button size="sm" variant="quiet" aria-label="Tag actions"><Ellipsis /></Button>
      <Menu aria-label="Tag actions" onAction={(key) => {
        if (key === "rename") openRenameTag(activeTagEntry.tag);
        else if (key === "delete") openDeleteTag(activeTagEntry);
      }}>
        <MenuItem id="rename">Rename tag…</MenuItem>
        <MenuItem id="delete" destructive>Delete tag…</MenuItem>
      </Menu>
    </MenuTrigger>
  ) : undefined;
  const actions = <ShellActions addOpen={addOpen} onAdd={setAddOpen} searchOpen={searchOpen} onSearch={setSearchOpen} />;
  const shell: ShellSlots = {
    listToolbar: <ListToolbar title={heading.title} count={heading.count} inset={inlineSidebarCollapsed} onShowSidebar={toggleSidebar}
      actions={layoutMode === "compact" ? actions : null} trailingAction={tagActions} sort={libraryScope && !continuing && focus.cut !== "highlights" ? { value: library.sort, onChange: library.setSort } : undefined} />,
    trailing: actions,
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
    setLibrarySelected(new Set());
    setAddNotice(undefined);
    setQuoteJump(undefined);
    library.setQuery("");
    setScope(next);
    setCompactPane("list");
    setSidebarDrawerOpen(false);
  }, [setScope, library.setQuery]);
  const welcome = scope.kind === "inbox" && lists.loaded && !lists.error && !lists.sources.length && !inboxItems.length ? (
    <div className="m-auto flex max-w-[410px] flex-col items-start gap-3 px-6 py-8">
      <h1 className="text-[23px] font-semibold tracking-tight">Start reading in Quire</h1>
      <p className="mb-2 text-[14px] leading-6 text-label-2">Add a page or a file to your library. Subscribe to a feed to get new articles here.</p>
      <Button variant="primary" onPress={() => setAddOpen(true)}>Add a link, file or feed</Button>
      <Button variant="plain" isDisabled={add.busy} onPress={() => {
        if (isPreview) { showMaterial("526130b61f003c33"); return; }
        void add.file(new File([SAMPLE], "Reading in Quire.md", { type: "text/markdown" }));
      }}>Read a sample article</Button>
    </div>
  ) : undefined;
  const view = (() => {
    switch (scope.kind) {
      case "inbox": case "source":
        return <InboxView key={scope.kind === "source" ? `source:${scope.id}` : `inbox:${searchNavigation}`} welcome={welcome} sourceView={scope.kind === "source"} items={inboxItems} selectedId={scope.kind === "source" ? activeSourceSelection : inboxSelected} onSelect={scope.kind === "source" ? setActiveSourceSelection : setInboxSelected} refresh={lists.refresh} onOpenLink={openLink} onOpenMaterial={showMaterial} shell={shell} error={shellError}
          empty={scope.kind === "source" ? (lists.sourceItems ? "No articles from this source yet." : "Loading…") : !lists.loaded ? "Loading…" : !lists.sources.length ? "New articles will appear here when you subscribe." : "You’re all caught up."} />;
      case "queue":
        return <QueueView key={searchNavigation} items={lists.queue} selectedId={queueSelected} onSelect={setQueueSelected} refresh={lists.refresh} onOpenLink={openLink} onOpenMaterial={showMaterial} shell={shell} error={shellError} />;
      case "library": case "tag":
        if (focus.cut === "highlights") return <HighlightsView materials={library.materials} shell={shell} onOpenMaterial={showMaterial} onCountChange={setHighlightCount} />;
        return <LibraryView library={library} progress={continuing ? progress : undefined} selected={librarySelected} onSelectionChange={(selection) => { setLibrarySelected(selection); setQuoteJump(undefined); setAddNotice(undefined); }} onOpenLink={openLink} onOpenMaterial={showMaterial} jumpToQuote={quoteJump} onOpenSettings={(section) => openSettings(section ?? "agent")} shell={shell} narrowed={scope.kind === "tag" || scope.id !== "all"} notice={addNotice} />;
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
    <SplitGroup id="shell" aria-label="Window" className="h-full" inert={layoutMode !== "wide" && sidebarDrawerOpen ? true : undefined}>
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
        <AppSidebar slideWidth={slideWidth} scope={scope} onScope={chooseScope} inbox={lists.inbox} queueCount={lists.queue.length} conversationCount={agentSessions.sessions.length} runningCount={agentRunning} tags={library.tags} sources={lists.sources} onHide={toggleSidebar} onOpenSettings={(section) => openSettings(section)} onOpenMaterial={(id) => showMaterial(id)} onRenameTag={openRenameTag} onDeleteTag={openDeleteTag} />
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
    </SplitGroup>
    <AddSheet open={addOpen} busy={add.busy} error={add.error} onClose={add.close} onSubmit={add.url} onFile={add.file} onSubscribed={(result) => void subscribed(result)} />
    {historyItem ? <HistoryPreview item={historyItem} onClose={() => setHistoryItem(undefined)} onOpen={showMaterial} onRefresh={async () => { await Promise.all([lists.refresh(), library.refresh()]); }} /> : null}
    {routeError ? <div role="alert" className="absolute inset-x-0 bottom-4 z-40 mx-auto flex w-fit items-center gap-3 rounded-card bg-content p-3 shadow-float">{routeError}<Button size="sm" onPress={() => setRouteError(undefined)}>Dismiss</Button></div> : null}
    <SearchPalette open={searchOpen} onOpenChange={setSearchOpen} onOpenMaterial={showMaterial} onOpenItem={(id) => void openItemHit(id)} />
    <SettingsSheet open={settings.open} section={settings.section} onClose={() => setSettings({ open: false })} onOpenLink={openLink} />
    <Sheet isOpen={Boolean(renamingTag)} onOpenChange={(next) => { if (!next && !renamingTag?.busy) setRenamingTag(undefined); }}>
      <SheetDialog title="Rename tag">
        <form className="flex flex-col gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (!renamingTag || renamingTag.busy) return;
          const to = renamingTag.draft.trim();
          if (!to) { setRenamingTag({ ...renamingTag, error: "Tag name cannot be empty." }); return; }
          if (to.length > 40) { setRenamingTag({ ...renamingTag, error: "Tag name must be at most 40 characters." }); return; }
          if (to === renamingTag.from) { setRenamingTag(undefined); return; }
          const from = renamingTag.from;
          setRenamingTag({ ...renamingTag, busy: true, error: undefined });
          void read.renameTag(from, to).then(async () => {
            if (scope.kind === "tag" && scope.id.toLowerCase() === from.toLowerCase()) setScope({ kind: "tag", id: to });
            await library.refresh();
            setRenamingTag(undefined);
          }).catch((cause: unknown) => {
            setRenamingTag((cur) => cur ? { ...cur, busy: false, error: cause instanceof Error ? cause.message : "Could not rename tag." } : cur);
          });
        }}>
          <TextField
            label="Tag name"
            autoFocus
            value={renamingTag?.draft ?? ""}
            onChange={(value) => setRenamingTag((cur) => cur ? { ...cur, draft: value, error: undefined } : cur)}
            description="If another tag already has this name, the two tags will be merged."
            errorMessage={renamingTag?.error}
            isDisabled={renamingTag?.busy}
          />
          <SheetFooter>
            <Button variant="quiet" onPress={() => setRenamingTag(undefined)} isDisabled={renamingTag?.busy}>Cancel</Button>
            <Button type="submit" variant="primary" isDisabled={renamingTag?.busy}>{renamingTag?.busy ? "Renaming…" : "Rename"}</Button>
          </SheetFooter>
        </form>
      </SheetDialog>
    </Sheet>
    <ConfirmSheet
      isOpen={Boolean(deletingTag)}
      title={`Delete tag "${deletingTag?.entry.tag ?? ""}"?`}
      message={`Remove "${deletingTag?.entry.tag ?? ""}" from ${deletingTag?.entry.count ?? 0} ${deletingTag?.entry.count === 1 ? "material" : "materials"}? The materials stay in your library.`}
      confirmLabel="Delete tag"
      busyLabel="Deleting…"
      busy={deletingTag?.busy}
      error={deletingTag?.error}
      onConfirm={() => {
        if (!deletingTag || deletingTag.busy) return;
        const target = deletingTag.entry.tag;
        setDeletingTag({ ...deletingTag, busy: true, error: undefined });
        void read.deleteTag(target).then(async () => {
          if (scope.kind === "tag" && scope.id.toLowerCase() === target.toLowerCase()) chooseScope({ kind: "library", id: "all" });
          await library.refresh();
          setDeletingTag(undefined);
        }).catch((cause: unknown) => {
          setDeletingTag((cur) => cur ? { ...cur, busy: false, error: cause instanceof Error ? cause.message : "Could not delete tag." } : cur);
        });
      }}
      onCancel={() => setDeletingTag(undefined)}
    />
    <Presence show={layoutMode !== "wide" && sidebarDrawerOpen}>
      {layoutMode !== "wide" && sidebarDrawerOpen ? (
        <SidebarDrawer onClose={() => setSidebarDrawerOpen(false)}>
          <AppSidebar scope={scope} onScope={chooseScope} inbox={lists.inbox} queueCount={lists.queue.length} conversationCount={agentSessions.sessions.length} runningCount={agentRunning} tags={library.tags} sources={lists.sources} onHide={() => setSidebarDrawerOpen(false)} onOpenSettings={(section) => { setSidebarDrawerOpen(false); openSettings(section); }} onOpenMaterial={(id) => { setSidebarDrawerOpen(false); showMaterial(id); }} onRenameTag={(tag) => { setSidebarDrawerOpen(false); openRenameTag(tag); }} onDeleteTag={(entry) => { setSidebarDrawerOpen(false); openDeleteTag(entry); }} />
        </SidebarDrawer>
      ) : null}
    </Presence>
    <YoutubeBridgeHost />
    </div>
    </LayoutContext.Provider>
  );
}
