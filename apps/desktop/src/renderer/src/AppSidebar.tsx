import { useMemo, useRef, useState } from "react";
import { BookOpen, BookOpenCheck, Highlighter, FileText, Headphones, Inbox as InboxIcon, ListOrdered, Mail, PanelLeft, Rss, Sparkles, Tag, Video } from "lucide-react";
import { Button, NowPlayingBar, Popover, Sidebar, SidebarItem, SidebarSection, ToolbarButton, type SidebarHealth } from "@read/ui";
import type { ItemRecord, SourceRecord, TagCount } from "../../shared/contracts";
import { sourceHealth } from "./format";
import { mediaStore, useMediaPlayback } from "./mediaStore";
import { SidebarAccount } from "./SidebarAccount";
import { UpdateBanner } from "./UpdateBanner";
import { CUT_LABELS, LIBRARY_CUTS, scopeKey, scopeOfKey, type LibraryCut, type Scope } from "./useScope";

function cutIcon(cut: LibraryCut) {
  switch (cut) {
    case "highlights": return <Highlighter />;
    case "all": return <BookOpen />;
    case "podcasts": return <Headphones />;
    case "videos": return <Video />;
    default: return <FileText />;
  }
}

function sourceKindIcon(kind: SourceRecord["kind"]) {
  switch (kind) {
    case "email": return <Mail />;
    case "podcast": return <Headphones />;
    case "youtube": return <Video />;
    case "arxiv": return <FileText />;
    default: return <Rss />;
  }
}

const TOP_TAGS = 8;
const ALL_TAGS_KEY = "tags:all";

export interface AppSidebarProps {
  /** Set only while the panel slides open or shut: the content keeps this width so it moves behind the edge instead of squashing. Otherwise it fills the panel. */
  slideWidth?: number | undefined;
  scope: Scope;
  onScope: (scope: Scope) => void;
  inbox: ItemRecord[];
  queueCount: number;
  conversationCount: number;
  /** Agent turns in flight: the Agent item then shows a spinner and this number instead of the conversation count. */
  runningCount: number;
  tags: TagCount[];
  sources: SourceRecord[];
  onHide: () => void;
  onOpenSettings: (section?: "account") => void;
  onOpenMaterial?: ((id: string) => void) | undefined;
  onRenameTag?: ((tag: string) => void) | undefined;
  onDeleteTag?: ((entry: TagCount) => void) | undefined;
}

/** The desktop Inbox is capped at the latest 500. Preview sources have no engine counts. */
export function inboxTotal(sources: readonly SourceRecord[], shown: number): number {
  if (!sources.length || sources.some((source) => source.undecidedCount == null)) return shown;
  return Math.max(shown, sources.reduce((sum, source) => sum + (source.undecidedCount ?? 0), 0));
}

/** The browser preview has the full Inbox and no engine counts. */
export function undecidedBySource(inbox: readonly ItemRecord[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of inbox) counts.set(item.sourceId, (counts.get(item.sourceId) ?? 0) + 1);
  return counts;
}

/**
 * The sidebar: the traffic lights' row on top (52px, draggable, the hide button at its right), then
 * every scope in one list — Inbox · Continue Reading · Read Later, the Library's cuts, the most used tags, every
 * source with its health — and Settings pinned at the bottom, under the update notice when there is one.
 */
export function AppSidebar({ slideWidth, scope, onScope, inbox, queueCount, conversationCount, runningCount, tags, sources, onHide, onOpenSettings, onOpenMaterial, onRenameTag, onDeleteTag }: AppSidebarProps) {
  const [tagsOpen, setTagsOpen] = useState(false);
  const allTagsRef = useRef<HTMLDivElement>(null);
  const [tagMenu, setTagMenu] = useState<TagCount | undefined>(undefined);
  const tagMenuAnchorRef = useRef<HTMLElement | null>(null);
  const inboxCount = inboxTotal(sources, inbox.length);
  const undecided = useMemo(() => undecidedBySource(inbox), [inbox]);
  const playback = useMediaPlayback();
  const showNowPlaying = Boolean(
    playback.materialId &&
      playback.materialId !== playback.mountedReaderId &&
      (playback.playing || playback.backgroundSession),
  );
  const shownTags = tags.slice(0, TOP_TAGS);
  const selectedKey = scopeKey(scope);
  const choose = (key: string) => {
    if (key === ALL_TAGS_KEY) { setTagsOpen(true); return; }
    const next = scopeOfKey(key);
    if (next) onScope(next);
  };

  const openTagMenu = (event: React.MouseEvent, entry: TagCount, anchor: HTMLElement) => {
    if (!onRenameTag && !onDeleteTag) return;
    event.preventDefault();
    tagMenuAnchorRef.current = anchor;
    setTagMenu(entry);
  };
  const onSidebarContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const option = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="option"][data-key^="tag:"]');
    const key = option?.dataset.key;
    if (!option || !key) return;
    const tag = key.slice(4);
    const entry = tags.find((candidate) => candidate.tag === tag);
    if (entry) openTagMenu(event, entry, option);
  };

  return (
    <div className="grid h-full w-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)_auto] overflow-hidden" style={slideWidth === undefined ? undefined : { width: slideWidth }}>
      <div className="titlebar-drag flex items-center justify-end pr-2">
        <ToolbarButton aria-label="Hide sidebar (⌘\\)" isSelected={false} onChange={onHide}><PanelLeft /></ToolbarButton>
      </div>
      <div className="flex min-h-0 flex-col" onContextMenu={onSidebarContextMenu}>
      <Sidebar className="flex-1" aria-label="Scopes" selectedKeys={new Set([selectedKey])} onSelectionChange={(keys) => { const key = keys === "all" ? undefined : [...keys][0]; if (key !== undefined) choose(String(key)); }}>
        <SidebarSection>
          <SidebarItem id="inbox" icon={<InboxIcon />} label="Inbox" count={inboxCount} />
          <SidebarItem id="library:continue" icon={<BookOpenCheck />} label={CUT_LABELS.continue} />
          <SidebarItem id="queue" icon={<ListOrdered />} label="Read Later" count={queueCount} />
        </SidebarSection>
        <SidebarSection title="Library">
          {LIBRARY_CUTS.filter((cut) => cut !== "continue" && cut !== "artifacts").map((cut) => <SidebarItem key={cut} id={`library:${cut}`} icon={cutIcon(cut)} label={cut === "all" ? "All" : CUT_LABELS[cut]} />)}
        </SidebarSection>
        <SidebarSection title="Workspace">
          <SidebarItem id="agent" icon={<Sparkles />} label="Agent" count={runningCount > 0 ? runningCount : conversationCount} busy={runningCount > 0} />
          <SidebarItem id="library:artifacts" icon={<FileText />} label={CUT_LABELS.artifacts} />
        </SidebarSection>
        {tags.length > 0 ? (
          <SidebarSection title="Tags">
            {shownTags.map((entry) => <SidebarItem key={entry.tag} id={`tag:${entry.tag}`} icon={<Tag />} label={entry.tag} count={entry.count} />)}
            {tags.length > TOP_TAGS ? <SidebarItem id={ALL_TAGS_KEY} ref={allTagsRef} label="All tags…" quiet /> : null}
          </SidebarSection>
        ) : null}
        <SidebarSection title="Sources">
          {sources.map((source) => <SidebarItem key={source.id} id={`source:${source.id}`} health={sourceHealth(source).tone as SidebarHealth} trailingIcon={sourceKindIcon(source.kind)} label={source.title} count={source.undecidedCount ?? undecided.get(source.id) ?? 0} />)}
          <SidebarItem id="sources" label="Manage sources…" quiet />
        </SidebarSection>
      </Sidebar>
      </div>
      <div className="min-w-0 pb-2.5 pt-1">
        {showNowPlaying && playback.materialId ? (
          <NowPlayingBar
            title={playback.title}
            subtitle={playback.subtitle}
            playing={playback.playing}
            positionSec={playback.positionSec}
            durationSec={playback.durationSec}
            onTogglePlay={() => void mediaStore.togglePlay()}
            onOpen={() => onOpenMaterial?.(playback.materialId!)}
            onClose={() => mediaStore.stop()}
          />
        ) : null}
        <UpdateBanner />
        <SidebarAccount onOpenAccount={() => onOpenSettings("account")} onOpenSettings={() => onOpenSettings()} />
      </div>
      <Popover triggerRef={allTagsRef} isOpen={tagsOpen} onOpenChange={setTagsOpen} placement="right top" aria-label="All tags" className="max-h-[420px] w-[240px] overflow-auto p-1.5">
        <ul className="m-0 grid list-none gap-px p-0">
          {tags.map((entry) => (
            <li key={entry.tag} onContextMenu={(event) => openTagMenu(event, entry, event.currentTarget)}>
              <Button variant="quiet" size="sm" className="w-full justify-start gap-2 px-2.5 text-[13px]" onPress={() => { setTagsOpen(false); onScope({ kind: "tag", id: entry.tag }); }}>
                <span className="min-w-0 flex-1 truncate text-left">{entry.tag}</span><span className="tabular-nums text-label-3">{entry.count}</span>
              </Button>
            </li>
          ))}
        </ul>
      </Popover>
      <Popover triggerRef={tagMenuAnchorRef} isOpen={Boolean(tagMenu)} onOpenChange={(next) => { if (!next) setTagMenu(undefined); }} placement="right top" aria-label={tagMenu ? `Actions for tag ${tagMenu.tag}` : "Tag actions"} className="min-w-[160px] rounded-card p-1.5">
        {tagMenu ? (
          <div className="grid gap-0.5">
            {onRenameTag ? (
              <Button variant="quiet" size="sm" className="w-full justify-start px-2.5 text-[13px]" onPress={() => { const name = tagMenu.tag; setTagMenu(undefined); setTagsOpen(false); onRenameTag(name); }}>
                Rename…
              </Button>
            ) : null}
            {onDeleteTag ? (
              <Button variant="quiet" size="sm" className="w-full justify-start px-2.5 text-[13px] text-red-text" onPress={() => { const entry = tagMenu; setTagMenu(undefined); setTagsOpen(false); onDeleteTag(entry); }}>
                Delete tag…
              </Button>
            ) : null}
          </div>
        ) : null}
      </Popover>
    </div>
  );
}
