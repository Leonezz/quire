import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { BookOpen, FileText, Headphones, Mail, Play, Sparkles } from "lucide-react";
import "./tour.css";

const scenes = [
  { id: "articles", label: "Articles", icon: BookOpen, title: "Your favorite blogs, on one page.",
    copy: "Follow an RSS feed or paste a link. Try changing the type size or marking a passage." },
  { id: "newsletters", label: "Newsletters", icon: Mail, title: "Newsletters alongside your feeds.",
    copy: "Get a Quire email address in Settings → Account. New issues arrive in your Inbox, ready to read." },
  { id: "papers", label: "Papers", icon: FileText, title: "Read the paper. Check the figure.",
    copy: "Open an arXiv paper in its web view when available. Switch to the PDF for the original page layout." },
  { id: "youtube", label: "YouTube", icon: Play, title: "Read a video at your own pace.",
    copy: "Follow a channel or add a video. Choose a timestamp in the transcript to revisit that moment." },
  { id: "podcast", label: "Podcasts", icon: Headphones, title: "Find the line you heard.",
    copy: "Drag the timeline or choose a timestamp to find that moment in the episode." },
  { id: "agent", label: "Agent", icon: Sparkles, title: "Ask your library.",
    copy: "Compare passages and follow the citations back to your sources. Requires Codex CLI and sign-in." },
] as const;

export type Scene = typeof scenes[number]["id"];
export const sceneInfo = (id: Scene) => scenes.find((scene) => scene.id === id)!;
const last = scenes.length - 1;
const clamp = (n: number) => Math.max(0, Math.min(n, 1));

// The sticky stage stays in normal document flow. Only the extra space below it
// advances the scene, so links, touch and keyboard scrolling all use the same path.
export function useTour(onScene: (id: Scene) => void) {
  const change = useRef(onScene);
  const positions = useRef({ start: 0, travel: 0 });
  const activeScene = useRef<Scene>("articles");
  const [phase, setPhase] = useState(1);
  useLayoutEffect(() => { change.current = onScene; });
  useLayoutEffect(() => {
    const track = document.querySelector<HTMLElement>(".showcase")!;
    const stage = track.querySelector<HTMLElement>(".stage")!;
    const intro = document.querySelector<HTMLElement>(".intro")!;
    let frame = 0;
    function draw() {
      frame = 0;
      const { start, travel } = positions.current;
      const y = window.scrollY;
      const entrance = clamp(y / Math.max(1, start));
      intro.style.setProperty("--rise", String(entrance));
      stage.style.setProperty("--arrival", String(entrance));
      if (!travel) {
        setPhase(1);
        return;
      }
      const progress = clamp((y - start) / travel);
      const position = progress * last;
      const index = Math.round(position);
      const id = scenes[index]!.id;
      stage.style.setProperty("--progress", String(progress));
      // Only render at cue boundaries. Leave a little room around the center
      // of each stop so a direct tab selection always lands on the same cue.
      const offset = position - index;
      if (id === "papers" || id === "youtube" || id === "podcast") {
        setPhase(offset < -.18 ? 0 : offset < .10 ? 1 : offset < .3 ? 2 : 3);
      }
      if (activeScene.current !== id) {
        activeScene.current = id;
        change.current(id);
      }
    }
    function scroll() {
      if (!frame) frame = requestAnimationFrame(draw);
    }
    function measure() {
      const inset = parseFloat(getComputedStyle(stage).top) || 0;
      positions.current = {
        start: track.getBoundingClientRect().top + window.scrollY - inset,
        travel: Math.max(0, track.offsetHeight - stage.offsetHeight),
      };
      scroll();
    }
    const observer = new ResizeObserver(measure);
    [track, stage, intro].forEach((el) => observer.observe(el));
    measure();
    window.addEventListener("scroll", scroll, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("scroll", scroll);
      window.removeEventListener("resize", measure);
    };
  }, []);

  function choose(id: Scene) {
    const { start, travel } = positions.current;
    // Jump straight to the chosen stop. Smooth scrolling here would play every
    // intermediate demo while trying to go directly from Articles to Agent.
    if (travel) {
      const index = scenes.findIndex((scene) => scene.id === id);
      window.scrollTo({ top: start + travel * index / last, behavior: "instant" });
    } else if (window.scrollY > start + 8) {
      window.scrollTo({ top: start, behavior: "instant" });
    }
    setPhase(1);
    if (activeScene.current !== id) {
      activeScene.current = id;
      onScene(id);
    }
  }
  return { choose, phase };
}

function alignPill(node: HTMLDivElement, animate: boolean) {
  const pill = node.querySelector<HTMLElement>(".t-tabs-pill")!;
  const tab = node.querySelector<HTMLElement>('[aria-selected="true"]')!;
  if (!animate) pill.style.transition = "none";
  pill.style.transform = `translate(${tab.offsetLeft}px, ${tab.offsetTop - pill.offsetTop}px)`;
  pill.style.width = `${tab.offsetWidth}px`;
  if (!animate) {
    void pill.offsetWidth;
    pill.style.transition = "";
  }
}

export function TourControls({ scene, choose }: { scene: Scene; choose: (id: Scene) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const item = sceneInfo(scene);
  useLayoutEffect(() => {
    const node = bar.current!;
    const resize = new ResizeObserver(() => alignPill(node, false));
    resize.observe(node);
    return () => resize.disconnect();
  }, []);
  useLayoutEffect(() => { alignPill(bar.current!, true); }, [scene]);

  function handleKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = { ArrowRight: (index + 1) % scenes.length, ArrowLeft: (index + last) % scenes.length, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    choose(scenes[next]!.id);
    bar.current!.querySelectorAll("button")[next]?.focus({ preventScroll: true });
  }
  return (
    <div className="tour-controls">
      <div ref={bar} className="t-tabs" role="tablist" aria-label="Explore Quire">
        <span className="t-tabs-pill" aria-hidden="true" />
        {scenes.map(({ id, label, icon: Icon }, i) =>
          <button className="t-tab" key={id} id={`tab-${id}`} role="tab" aria-selected={scene === id}
            tabIndex={scene === id ? 0 : -1} aria-controls="preview"
            onKeyDown={(e) => handleKey(e, i)} onClick={() => choose(id)}>
            <Icon aria-hidden="true" />{label}
          </button>
        )}
      </div>
      <div key={scene} className="tour-caption">
        <h2>{item.title}</h2>
        <p>{item.copy}</p>
      </div>
    </div>
  );
}
