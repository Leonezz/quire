import { useRef, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDownWideNarrow, BookOpen, BookOpenCheck, Bookmark, ChevronLeft, ChevronRight, FileText,
  Headphones, Highlighter, Inbox, Info, List, ListOrdered, Mail, PanelLeft, Rss, Search,
  Settings, Sparkles, Type, User, Video, ZoomIn, ZoomOut,
} from "lucide-react";
import {
  AskButton, Button, InspectorSection, ItemList, ItemRow, ItemSection, Kbd, MenuSelect,
  Panel, Segment, Segmented, Sidebar, SidebarItem, SidebarSection,
  Toolbar, ToolbarButton, ToolbarGroup, ToolbarTitle,
} from "@read/ui";
import { ItemPreview } from "../desktop/src/renderer/src/ItemPreview";
import { dayLabel, timeOf } from "../desktop/src/renderer/src/format";
import type { ItemRecord } from "../desktop/src/shared/contracts";
import reading from "./assets/reading.webp";
import "./preview.css";
import { TourControls, useTour, type Scene } from "./Tour";
import { AgentDemo } from "./AgentDemo";
import { MediaDemo } from "./MediaDemo";

const downloads = document.querySelector<HTMLDialogElement>("#downloads")!;
for (const link of document.querySelectorAll("[data-download]")) {
  link.setAttribute("aria-haspopup", "dialog");
  link.addEventListener("click", (event) => {
    event.preventDefault();
    downloads.showModal();
  });
}
downloads.addEventListener("click", (event) => {
  if (event.target !== downloads) return;
  const { left, right, top, bottom } = downloads.getBoundingClientRect();
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) downloads.close();
});

const stories = [
  {
    source: "Field Notes", title: "The Art of Slow Reading",
    publishedAt: "2026-06-12T08:42:00", minutes: 6, image: reading,
    intro: "There is a particular kind of quiet that settles in when you stop counting the pages left in a book.",
    excerpt: "When we read slowly, we give the words time to change us.",
    body: "On a summer afternoon, I took a book out to the old oak at the edge of the field. By the time the shade had slipped past my feet, I had read a single page three times.",
  },
  {
    source: "The Design Letter", title: "A Short History of the Margin",
    publishedAt: "2026-06-12T07:15:00", minutes: 8,
    intro: "Look at a page of handwritten notes. Along one edge, a second conversation is taking place.",
    excerpt: "The margin is where the reader gets a turn to speak.",
    body: "A question mark, the name of another book, a line connecting two paragraphs. Each little mark makes a map of the path we took through the text.",
  },
  {
    source: "arXiv", title: "Attention Is All You Need",
    publishedAt: "2017-06-12T06:30:00", minutes: 22, paper: true,
    intro: "Reading notes on the Transformer, a neural network architecture introduced by Vaswani and colleagues.",
    excerpt: "Self-attention lets each position in a sequence draw information from other positions.",
    body: "Consider a pronoun at the end of a sentence. To understand what it refers to, we often need to look back at a much earlier noun. An attention head can learn that connection.",
  },
  {
    source: "Offscreen", title: "Walking Without a Destination",
    publishedAt: "2026-06-11T17:30:00", minutes: 4,
    intro: "I know the shortest route to the station by heart. This morning I took the long way round.",
    excerpt: "It takes a little wandering to make a familiar street strange again.",
    body: "Behind the bakery, a lane opened onto a tiny garden. Someone had set out a bench for exactly two people, both seats facing a pear tree.",
  },
  {
    source: "Field Notes", title: "Letters from the High Country",
    publishedAt: "2026-06-10T08:00:00", minutes: 7,
    intro: "On the third morning the cloud lifted. The lake was still in shadow, but the hills were already catching the light.",
    excerpt: "A mountain has a different outline every hour of the day.",
    body: "I sent a drawing home in each letter. Side by side on the kitchen table, the ridges looked like waves moving across a sheet of paper.",
  },
  {
    source: "The Design Letter", title: "How We Choose a Typeface",
    publishedAt: "2026-06-09T07:15:00", minutes: 5,
    intro: "Our first test for a new typeface is a chapter of a novel, printed at the size we intend to use.",
    excerpt: "A page tells you things about a typeface that a single word never can.",
    body: "Set two versions next to each other and step back. Squint slightly. A dark spot might be a dense knot of letters, a pale one an awkward stretch of space.",
  },
];

const all = stories.map((_, i) => i);
const sources = [...new Set(stories.map((s) => s.source))];
const origin = (index: number) => stories[index]!.source === "The Design Letter" ? "Email" : stories[index]!.paper ? "arXiv" : "RSS";
const entries = stories.map((story, i): ItemRecord => {
  return {
    id: String(i), sourceId: story.source, sourceTitle: story.source, title: story.title,
    sourceKind: origin(i) === "Email" ? "email" : story.paper ? "arxiv" : "feed",
    publishedAt: story.publishedAt, fetchedAt: story.publishedAt, readingMinutes: story.minutes, signals: {},
    gist: story.intro + " " + story.excerpt, link: "#preview", summaryOnly: false,
  };
});
const days = entries.map((item) => dayLabel(item.publishedAt));
const times = entries.map((item) => timeOf(item.publishedAt));
const bylineDate = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

function Story({ index, marked, agent = false, onProgress }: {
  index: number; marked: boolean; agent?: boolean; onProgress: (value: number) => void;
}) {
  const story = stories[index]!;
  return (
    <div className={"reader-viewport " + (agent ? "ask-essay" : "sample-story")} tabIndex={0}
      aria-label={story.title} role="region"
      onScroll={({ currentTarget: el }) => onProgress(Math.round(100 * el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight)))}>
      <article className="reader-body" tabIndex={-1}>
        <div className="reader-host flex items-center gap-2 text-[13px] font-medium text-label-2">
          <span className={`rounded-pill px-2 py-px text-[11px] leading-[15px] ${origin(index) === "Email" ? "bg-accent-soft text-accent-text" : "bg-fill"}`}>{origin(index)}</span>
          {story.source}
        </div>
        <h1>{story.title}</h1>
        <div className="reader-byline flex flex-wrap gap-x-3 text-[13px] leading-5 text-label-2">
          <span>{bylineDate.format(new Date(story.publishedAt))}</span><span>{story.minutes} min</span>
        </div>
        <div className="reader-document">
          {story.image && <figure><img src={story.image} alt="A reader under an oak overlooking golden fields" width="1440" height="480" /></figure>}
          <p>{story.intro} {marked ? <mark>{story.excerpt}</mark> : story.excerpt}</p>
          <p>{story.body}</p>
        </div>
      </article>
    </div>
  );
}

function Paper({ layout, marked }: { layout: "PDF" | "Text"; marked: boolean }) {
  const [zoom, setZoom] = useState(100);
  const paper = stories[2]!;
  const pdf = layout === "PDF";
  return (
    <div className="paper-canvas" data-format={layout}>
      {pdf && (
        <div className="pdf-bar" role="group" aria-label="PDF controls">
          <span className="mr-auto truncate">Reading notes</span>
          <span className="page-no">1</span> / 1
          <Button size="sm" variant="quiet" aria-label="Zoom out" isDisabled={zoom <= 70} onPress={() => setZoom(zoom - 10)}><ZoomOut /></Button>
          <span>{zoom}%</span>
          <Button size="sm" variant="quiet" aria-label="Zoom in" isDisabled={zoom >= 160} onPress={() => setZoom(zoom + 10)}><ZoomIn /></Button>
          <Button size="sm" variant={zoom === 100 ? "plain" : "quiet"} onPress={() => setZoom(100)}>Fit width</Button>
        </div>
      )}
      <div key={layout} className={pdf ? "paper-scroll" : "reader-viewport bg-content"} tabIndex={0} role="region" aria-label="Sample paper layout">
        <article className={pdf ? "paper-sheet" : "reader-body"} style={pdf ? { zoom: zoom / 100 } : undefined}>
          {pdf ? <h2>{paper.title}</h2> : <><p className="text-[13px] font-medium text-label-2">File · Reading notes</p><h1>{paper.title}</h1></>}
          <p className="authors">Vaswani et al. · 2017</p>
          <div className="paper-columns">
            <section>
              <h3>1 Introduction</h3>
              <p>{paper.intro} {marked ? <mark>{paper.excerpt}</mark> : paper.excerpt}</p>
            </section>
            <section>
              <h3>2 Self-attention</h3>
              <p>{paper.body}</p>
              <div className="equation">Attention(Q, K, V) = softmax(QKᵀ / √dₖ)V</div>
            </section>
          </div>
        </article>
      </div>
    </div>
  );
}

type PanelName = "Info" | "Notes" | "Reading settings" | "Search" | "Account" | "Contents";
const typefaces = { "SF Pro": "var(--font)", "New York": "var(--font-serif)", Mono: "var(--mono)" };
const themes = { light: "Light", sepia: "Paper", dark: "Dark" };
const sizes = [16, 17, 18, 19, 20, 22];
const orders = ["Newest", "Oldest", "Title"].map((label) => ({ id: label, label }));

function Preview() {
  const [scene, setScene] = useState<Scene>("articles");
  const [format, setFormat] = useState<"PDF" | "Text" | null>(null);
  const [theme, setTheme] = useState("light");
  const [face, setFace] = useState<keyof typeof typefaces>("SF Pro");
  const [size, setSize] = useState(2);
  const [scope, setScope] = useState("Articles");
  const [selected, setSelected] = useState(0);
  const [later, setLater] = useState([2]);
  const [marked, setMarked] = useState([0, 3]);
  const [opened, setOpened] = useState([0, 3]);
  const [inbox, setInbox] = useState([1, 4, 5]);
  const [dismissed, setDismissed] = useState<number>();
  const [sort, setSort] = useState("Newest");
  const [side, setSide] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const [browse, setBrowse] = useState(false);
  const [reading, setReading] = useState(true);
  const [panel, setPanel] = useState<PanelName>();
  const [query, setQuery] = useState("");
  const [progress, setProgress] = useState(0);
  const preview = useRef<HTMLDivElement>(null);

  const { choose, phase } = useTour((next) => {
    const mail = next === "newsletters";
    setScene(next);
    setBrowse(false);
    setSide(!mail);
    setDrawer(false);
    setPanel(undefined);
    setProgress(0);
    setSelected(mail ? (inbox[0] ?? 1) : next === "papers" ? 2 : 0);
    setScope(mail ? "Inbox" : "Articles");
    setReading(!mail);
    setSort("Newest");
  });

  const full = scene !== "articles" && scene !== "newsletters";
  const media = scene === "youtube" || scene === "podcast";
  const paper = scene === "papers";
  const layout = format ?? (phase >= 2 ? "Text" : "PDF");
  const filters: Record<string, number[]> = {
    Inbox: inbox, "Continue Reading": opened, "Read Later": later, All: all,
    Articles: all.filter((i) => !stories[i]!.paper), "Highlights & Notes": marked,
  };
  const decisionList = scope === "Inbox" || scope === "Read Later" || sources.includes(scope);
  const rows = filters[scope] ?? all.filter((i) => stories[i]!.source === scope);
  const order = decisionList || sort === "Newest" ? rows : sort === "Oldest" ? rows.toReversed()
    : rows.toSorted((a, b) => stories[a]!.title.localeCompare(stories[b]!.title));
  const active = full ? paper ? 2 : 0 : order.includes(selected) ? selected : order[0];
  const story = stories[active ?? 0]!;
  const isPreview = !full && decisionList && !reading;
  const title = scene === "youtube" ? "A Lake at First Light" : scene === "podcast" ? "The Space Between Words" : story.title;
  const host = scene === "youtube" ? "YouTube" : scene === "podcast" ? "In the Margins" : story.source;
  const quality = paper ? (layout === "PDF" ? "PDF" : "reflowed from PDF") :
    scene === "youtube" ? "captions" : scene === "podcast" ? "publisher transcript" :
      origin(active ?? 0) === "Email" ? "email full text" : "feed full text";
  const groups = Array.from(new Set(order.map((i) => days[i]!))).map((day) => ({
    day, items: order.filter((i) => days[i] === day).map((i) => entries[i]!),
  }));
  const matches = all.filter((i) => (stories[i]!.title + " " + stories[i]!.source).toLowerCase().includes(query.trim().toLowerCase()));

  function togglePanel(name: PanelName) {
    setPanel(panel === name ? undefined : name);
    if (name === "Search") setQuery("");
  }
  function selectScope(name: string) {
    setDrawer(false);
    setPanel(undefined);
    const special: Record<string, Scene> = { Papers: "papers", Videos: "youtube", Podcasts: "podcast", Agent: "agent" };
    if (special[name]) { choose(special[name]); return; }
    setScope(name);
    setSelected(-1);
    setReading(!["Inbox", "Read Later", ...sources].includes(name));
    setBrowse(true);
    setProgress(0);
  }
  function select(index: number, read: boolean) {
    if (index === 2 && read) { choose("papers"); return; }
    setSelected(index);
    setProgress(0);
    setReading(read);
    setBrowse(false);
    setPanel(undefined);
    if (read && !opened.includes(index)) setOpened([...opened, index]);
  }
  function openSource(index: number) {
    choose(index === 1 ? "newsletters" : "articles");
    setScope(index === 1 ? "The Design Letter" : "Articles");
    select(index, true);
    requestAnimationFrame(() => preview.current?.querySelector("article")?.focus({ preventScroll: true }));
  }
  function decide(action: "read" | "save" | "later" | "dismiss") {
    if (active === undefined) return;
    if (action === "read") { select(active, true); return; }
    setInbox(inbox.filter((i) => i !== active));
    if (action === "later" && !later.includes(active)) setLater([...later, active]);
    else setLater(later.filter((i) => i !== active));
    if (action === "dismiss") setDismissed(active);
    if (action === "save") { setScope("All"); select(active, true); }
    else if (sources.includes(scope)) setScope("Inbox");
  }
  function changeMark() {
    if (active === undefined) return;
    setMarked(marked.includes(active) ? marked.filter((i) => i !== active) : [...marked, active]);
  }
  function navigate(index: number) {
    if (index === 2) choose("papers");
    else if (full) openSource(index);
    else { setScope("All"); select(index, true); }
  }
  function row(index: number) {
    const item = entries[index]!;
    const badge = origin(index);
    return <ItemRow key={item.id} id={item.id} title={item.title} origin={badge}
      originTone={badge === "Email" ? "accent" : "neutral"} source={item.sourceTitle}
      time={times[index]!} minutes={item.readingMinutes} state={!decisionList || opened.includes(index) ? "read" : scope === "Read Later" ? "queued" : "unread"}
      {...(decisionList ? { gist: item.gist } : {})} />;
  }
  const indices = active === undefined ? [] : [String(active)];
  const selectedStory = active === undefined ? null :
    <Story key={active} index={active} marked={marked.includes(active)} agent={scene === "agent"} onProgress={setProgress} />;
  const account = () => { setDrawer(false); setBrowse(false); setPanel("Account"); };
  const tools = (name: PanelName, Icon: typeof Info, extra = "") =>
    <ToolbarButton aria-label={name} className={extra} isSelected={panel === name} onChange={() => togglePanel(name)}><Icon /></ToolbarButton>;
  const status = active === undefined ? "" : (media ? host : host + " · " + progress + "% · " + story.minutes + " min");

  return (
    <div className="stage" data-scene={scene}>
      <TourControls scene={scene} choose={choose} />
      <div id="preview" role="tabpanel" ref={preview} aria-labelledby={`tab-${scene}`}
        onKeyDown={(e) => {
          if (e.key === "Escape") { setPanel(undefined); setDrawer(false); }
          if (e.target instanceof HTMLInputElement || e.altKey || e.ctrlKey || e.metaKey || panel) return;
          if (paper && e.key === "v") setFormat(layout === "PDF" ? "Text" : "PDF");
          if (isPreview && e.key === "k") decide("save");
          if (isPreview && e.key === "q") decide("later");
          if (isPreview && e.key === "e") decide("dismiss");
        }}>
        <div className="window" data-theme={theme} data-side={side} data-drawer={drawer} data-browse={browse} data-full={full}
          style={{ "--reading-size": sizes[size] + "px", "--t-reading": `400 ${sizes[size]}px/1.65 ${typefaces[face]}`,
            "--font-display": face === "SF Pro" ? "var(--font)" : typefaces[face], "--read-progress": progress / 100 } as CSSProperties}>
          {drawer && <button className="backdrop" aria-label="Close sidebar" onClick={() => setDrawer(false)} />}
          <div className="library" inert={!drawer && (!side || full)}>
            <div className="bar">
              <span className="traffic" aria-hidden="true" />
              <ToolbarButton className="ml-auto" aria-label="Hide sidebar" isSelected={false} onChange={() => { setDrawer(false); setSide(false); }}><PanelLeft /></ToolbarButton>
            </div>
            <Sidebar aria-label="Scopes" selectedKeys={[scope]} onSelectionChange={(keys) => {
              if (keys !== "all") { const key = [...keys][0]; if (key) selectScope(String(key)); }
            }}>
              <SidebarSection>
                <SidebarItem id="Inbox" label="Inbox" icon={<Inbox />} count={inbox.length} />
                <SidebarItem id="Continue Reading" label="Continue Reading" icon={<BookOpenCheck />} />
                <SidebarItem id="Read Later" label="Read Later" icon={<ListOrdered />} count={later.length} />
              </SidebarSection>
              <SidebarSection title="Library">
                <SidebarItem id="All" label="All" icon={<BookOpen />} />
                <SidebarItem id="Highlights & Notes" label="Highlights & Notes" icon={<Highlighter />} />
                <SidebarItem id="Articles" label="Articles" icon={<FileText />} />
                <SidebarItem id="Papers" label="Papers" icon={<FileText />} />
                <SidebarItem id="Podcasts" label="Podcasts" icon={<Headphones />} />
                <SidebarItem id="Videos" label="Videos" icon={<Video />} />
              </SidebarSection>
              <SidebarSection title="Workspace">
                <SidebarItem id="Agent" label="Agent" icon={<Sparkles />} count={1} />
                <SidebarItem id="Artifacts" label="Artifacts" icon={<FileText />} />
              </SidebarSection>
              <SidebarSection title="Sources">
                {sources.map((source) => (
                  <SidebarItem key={source} id={source} label={source} health="ok"
                    trailingIcon={source === "The Design Letter" ? <Mail /> : source === "arXiv" ? <FileText /> : <Rss />}
                    count={inbox.filter((i) => stories[i]!.source === source).length} />
                ))}
              </SidebarSection>
            </Sidebar>
            <div className="account-strip">
              <Button variant="quiet" size="sm" aria-label="Account" onPress={account}><User />Sign in</Button>
              <Button variant="quiet" size="sm" aria-label="Settings" onPress={account}><Settings /></Button>
            </div>
          </div>
          <div className="inbox" inert={full}>
            <div className="bar">
              <span className="traffic" aria-hidden="true" />
              <ToolbarButton aria-label="Show sidebar" className="reveal-sidebar" isSelected={false}
                onChange={() => { setSide(true); if (preview.current!.clientWidth <= 930) setDrawer(true); }}><PanelLeft /></ToolbarButton>
              <strong>{scope === "All" ? "Library" : scope} <span>· {order.length}</span></strong>
              {!decisionList && <MenuSelect aria-label="Sort" className="sort-menu ml-auto" value={sort} options={orders} onChange={setSort} icon={<ArrowDownWideNarrow />} />}
              <ToolbarButton className="compact ml-auto" aria-label="Return to reader" isSelected={false} onChange={() => setBrowse(false)}><ChevronRight /></ToolbarButton>
            </div>
            {order.length > 0 ? (
              <ItemList key={scope} aria-label={scope} selectionMode="single" selectionBehavior="replace" disallowEmptySelection
                selectedKeys={indices} disallowTypeAhead={decisionList}
                onSelectionChange={(keys) => { if (keys !== "all" && keys.size) select(Number([...keys][0]), !decisionList); }}
                onAction={(key) => select(Number(key), true)}>
                {decisionList ? groups.map((group) =>
                  <ItemSection key={group.day} id={group.day} title={group.day} items={group.items}>
                    {(item) => row(Number(item.id))}
                  </ItemSection>
                ) : order.map(row)}
              </ItemList>
            ) : <div className="empty">Nothing here yet.</div>}
            {dismissed !== undefined && scope === "Inbox" && <div className="flex items-center justify-between border-t border-separator px-3 py-2 text-[13px]">Dismissed
              <Button size="sm" variant="plain" onPress={() => { setInbox([dismissed, ...inbox]); setSelected(dismissed); setDismissed(undefined); }}>Undo</Button>
            </div>}
          </div>
          <div className="reader">
            <Toolbar aria-label="Reader toolbar" className="bar reader-toolbar">
              <ToolbarGroup>
                <span className="traffic" aria-hidden="true" />
                {!full && <ToolbarButton className="compact" aria-label="Browse stories" isSelected={false} onChange={() => { setPanel(undefined); setBrowse(true); }}><ChevronLeft /></ToolbarButton>}
              </ToolbarGroup>
              <div className="toolbar-title min-w-0">
                {!isPreview && active !== undefined && <ToolbarTitle title={title} subtitle={status} />}
              </div>
              <ToolbarGroup>
                {!isPreview && active !== undefined && <>
                  <span className="quality mr-1.5 rounded-pill bg-fill px-2 text-[11px] font-medium text-label-2">{quality}</span>
                  {paper && <Segmented aria-label="Paper layout" className="paper-switch mr-1" selectedKeys={[layout]}
                    onSelectionChange={(keys) => setFormat(keys.has("PDF") ? "PDF" : "Text")}>
                    <Segment id="PDF">PDF</Segment><Segment id="Text">Text</Segment>
                  </Segmented>}
                  {!media && !paper && tools("Contents", List, "secondary-small")}
                  {tools("Info", Info, paper ? "secondary-small" : "")}
                  {!media && tools("Notes", Highlighter, paper ? "secondary-small" : "")}
                  {tools("Reading settings", Type)}
                  <AskButton aria-label="Ask" isSelected={scene === "agent"} onChange={() => choose(scene === "agent" ? "articles" : "agent")}>
                    <Sparkles /><span className="ask-label">Ask</span><Kbd className="secondary">⌘J</Kbd>
                  </AskButton>
                </>}
                {tools("Search", Search, isPreview ? "" : "secondary")}
              </ToolbarGroup>
            </Toolbar>
            {scene === "agent" ? (
              <AgentDemo onOpen={openSource} sources={[stories[0]!, stories[1]!]}>
                {selectedStory}
              </AgentDemo>
            ) : scene === "youtube" || scene === "podcast" ? (
              <MediaDemo key={scene} kind={scene} phase={phase} />
            ) : paper ? (
              <Paper layout={layout} marked={marked.includes(2)} />
            ) : active === undefined ? (
              <div className="empty"><Button variant="plain" onPress={() => { selectScope("Articles"); setBrowse(false); }}>Back to Articles</Button></div>
            ) : isPreview ? (
              <ItemPreview item={entries[active]!} busy={false} onOpenLink={() => decide("read")} actions={[
                { label: "Read now", kbd: "↵", onPress: () => decide("read") },
                { label: "Save to Library", kbd: "k", icon: <Bookmark />, onPress: () => decide("save") },
                { label: later.includes(active) ? "Remove from Read Later" : "Read Later", kbd: "q", onPress: () => decide("later") },
                { label: "Dismiss", kbd: "e", variant: "quiet", onPress: () => decide("dismiss") },
              ]} />
            ) : selectedStory}
          </div>
          {panel && <Panel key={panel} title={panel} onClose={() => setPanel(undefined)} className="inspector">
            {panel === "Reading settings" && <>
              <InspectorSection title="Typeface">
                <Segmented aria-label="Typeface" selectedKeys={[face]} onSelectionChange={(keys) => setFace([...keys][0] as keyof typeof typefaces)}>
                  {Object.keys(typefaces).map((name) => <Segment key={name} id={name}>{name}</Segment>)}
                </Segmented>
              </InspectorSection>
              <InspectorSection title="Size">
                <div className="flex items-center gap-3">
                  <Button size="sm" aria-label="Smaller text" isDisabled={size === 0} onPress={() => setSize(size - 1)}>A−</Button>
                  {sizes[size]} px
                  <Button size="sm" aria-label="Larger text" isDisabled={size === sizes.length - 1} onPress={() => setSize(size + 1)}>A+</Button>
                </div>
              </InspectorSection>
              <InspectorSection title="Theme">
                <Segmented aria-label="Theme" selectedKeys={[theme]} onSelectionChange={(keys) => setTheme(String([...keys][0]))}>
                  {Object.entries(themes).map(([id, label]) => <Segment key={id} id={id}>{label}</Segment>)}
                </Segmented>
              </InspectorSection>
              <Button variant="plain" size="sm" onPress={() => { setTheme("light"); setFace("SF Pro"); setSize(2); }}>Reset</Button>
            </>}
            {panel === "Account" && <InspectorSection title="Newsletter addresses">
              <p>Sign in with GitHub in Quire for Mac to get an email address for newsletters.</p>
              <div className="my-3 rounded-control bg-fill p-3 text-[13px]"><Mail className="mr-2 inline" />reader@quire.example<small className="block text-label-3">Sample address</small></div>
              <Button size="sm" onPress={() => { choose("newsletters"); selectScope("Inbox"); setBrowse(false); }}>View sample Inbox</Button>
            </InspectorSection>}
            {panel === "Notes" && active !== undefined && <InspectorSection title="Highlights">
              <p className="mb-3">{marked.includes(active) ? <mark>{story.excerpt}</mark> : story.excerpt}</p>
              <Button size="sm" onPress={changeMark}>{marked.includes(active) ? "Remove highlight" : "Highlight passage"}</Button>
            </InspectorSection>}
            {panel === "Info" && <InspectorSection title="Material">
              <strong>{title}</strong><p>{host}</p><p>{quality}</p>
              {!media && active !== undefined && <Button className="mt-3" size="sm" onPress={() => setLater(later.includes(active) ? later.filter((i) => i !== active) : [...later, active])}>
                <ListOrdered />{later.includes(active) ? "Remove from Read Later" : "Read Later"}
              </Button>}
            </InspectorSection>}
            {panel === "Search" && <>
              <input autoFocus aria-label="Search library" placeholder="Search library" value={query} onChange={(e) => setQuery(e.target.value)} />
              {!matches.length && <p>Nothing matches your search.</p>}
              <div className="results">{matches.map((i) =>
                <Button key={i} variant="quiet" onPress={() => navigate(i)}><span>{stories[i]!.title}</span></Button>)}</div>
            </>}
            {panel === "Contents" && <div className="results">
              {[title, story.intro, story.body].map((text, i) => <Button key={i} variant="quiet" onPress={() => {
                const el = preview.current?.querySelector(".reader-viewport");
                const target = el?.querySelectorAll<HTMLElement>("h1, .reader-document p")[i];
                if (el && target) el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - 25;
                setPanel(undefined);
              }}><span>{text}</span></Button>)}
            </div>}
          </Panel>}
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("features")!).render(<Preview />);
