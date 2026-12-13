import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { CompanionPlayer, VideoSplitStage, formatMediaClock } from "@read/ui";
import "./media.css";

const samples = {
  youtube: {
    title: "A Lake at First Light",
    host: "youtube.com",
    source: "Field Notes",
    lines: [
      "Before sunrise, you can just make out the dark shape of a pine on the far bank.",
      "When the sun clears the ridge, a band of gold stretches across the water.",
      "Three birds lift from the trees. For a moment the lake holds six of them.",
      "Then a breeze comes down the valley, and the reflections break into ripples.",
    ],
  },
  podcast: {
    title: "The Space Between Words",
    host: "In the Margins",
    source: "Episode 18",
    lines: [
      "When you read a poem aloud, how do you know where to take a breath?",
      "My teacher used to draw a little wave in the margin wherever she paused.",
      "I tried it with a page of prose. The first thing I heard was the length of each sentence.",
      "And then you start to hear how much of the story happens in those little silences.",
    ],
  },
};

const cueLength = 9;
const chapters = ["Before sunrise", "First light", "Reflections", "The breeze"]
  .map((title, index) => ({ title, startSec: index * cueLength }));
const speakers = ["Maya Chen", "Sam Reed", "Maya Chen", "Sam Reed"];

// Keep the active item visible without moving the page to a different tour stop.
function reveal(list: HTMLElement, item: HTMLElement) {
  const bottom = item.offsetTop + item.offsetHeight;
  if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
  else if (bottom > list.scrollTop + list.clientHeight) {
    list.scrollTop = Math.min(item.offsetTop, bottom - list.clientHeight);
  }
}

export function MediaDemo({ kind, phase }: { kind: keyof typeof samples; phase: number }) {
  const { title, host, source, lines } = samples[kind];
  const video = kind === "youtube";
  const duration = lines.length * cueLength;
  const skipBack = video ? 10 : 15;
  const skipForward = video ? 10 : 30;
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [following, setFollowing] = useState(true);
  const [videoOpen, setVideoOpen] = useState(video);
  const [wide, setWide] = useState(false);
  const [split, setSplit] = useState(true);
  const showSplit = videoOpen && wide && split;
  // The tour drives the sample until a visitor takes control of the player.
  const [selection, setTime] = useState<number | null>(null);
  const time = selection ?? phase * cueLength;
  const current = Math.min(lines.length - 1, Math.floor(time / cueLength));
  const stage = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWide(entry.contentRect.width >= 780);
    });
    observer.observe(stage.current!);
    return () => observer.disconnect();
  }, []);

  // Advance a silent transcript preview, without loading the desktop audio or YouTube bridge.
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      setTime(time + 1);
      if (time + 1 >= duration) setPlaying(false);
    }, 1000 / speed);
    return () => window.clearTimeout(timer);
  }, [playing, speed, time, duration]);

  useLayoutEffect(() => {
    const cue = active.current;
    const list = cue?.parentElement;
    if (!cue || !list) return;
    const outline = stage.current?.querySelector<HTMLElement>(".media-stage .list-scroll");
    const chapter = outline?.querySelectorAll("button")[current];
    const follow = () => {
      if (following) reveal(list, cue);
      if (outline && chapter) reveal(outline, chapter);
    };
    const observer = new ResizeObserver(follow);
    observer.observe(list);
    observer.observe(cue);
    if (outline) observer.observe(outline);
    follow();
    return () => observer.disconnect();
  }, [current, following, showSplit]);

  function seek(seconds: number) {
    setTime(Math.max(0, Math.min(duration, seconds)));
    if (seconds >= duration) setPlaying(false);
  }
  function playAt(seconds: number) {
    seek(seconds >= duration ? 0 : seconds);
    setPlaying(true);
  }
  function togglePlay() {
    if (playing) setPlaying(false);
    else playAt(time);
  }
  function toggleSplit() {
    setSplit(!showSplit);
    setVideoOpen(true);
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented) return;
    switch (event.key) {
      case "k": togglePlay(); break;
      case "j": seek(time - skipBack); break;
      case "l": seek(time + skipForward); break;
      case "m": if (video) setVideoOpen(!videoOpen); break;
    }
  }

  return (
    <div ref={stage} className="media-demo" data-kind={kind} data-frame={current} onKeyDown={onKeyDown}>
      <section className="media-transcript" aria-label="Sample transcript">
        <header className="media-header">
          <div>
            <div className="media-host"><span>{video ? "Web" : "RSS"}</span>{host}</div>
            <h2>{title}</h2>
            <div className="media-byline">{source} <span>1 min</span></div>
          </div>
          {videoOpen && !showSplit && <div className="media-inline" role="img" aria-label="Sunrise over a mountain lake" />}
        </header>
        <div className="media-lines">
          {lines.map((line, index) => (
            <button key={index} ref={index === current ? active : null} aria-pressed={index === current}
              onClick={() => playAt(index * cueLength)}>
              <time>{formatMediaClock(index * cueLength)}</time>
              <span>{!video && <strong>{speakers[index]}</strong>}{line}</span>
            </button>
          ))}
        </div>
        <CompanionPlayer
          className="media-seek"
          chapterTitle={video ? "Silent preview · " + chapters[current]!.title : "Silent preview · In the Margins"}
          playing={playing} playbackSpeed={speed} durationSec={duration} positionSec={time}
          skipBackSec={skipBack} skipForwardSec={skipForward} following={following}
          hasVideo={video} videoOpen={videoOpen} videoSplit={showSplit}
          onTogglePlay={togglePlay} onSeek={seek} onSkip={(delta) => seek(time + delta)}
          onSpeedChange={setSpeed} onToggleFollow={() => setFollowing(!following)}
          onToggleVideo={() => setVideoOpen(!videoOpen)} onToggleVideoSplit={wide ? toggleSplit : undefined}
        />
      </section>
      {showSplit && (
        <VideoSplitStage anchorId="sample-video" className="media-stage" title={title}
          chapters={chapters} chapterTitle={chapters[current]!.title} positionSec={time}
          onSelectChapter={playAt} onExitSplit={toggleSplit} onClose={() => setVideoOpen(false)} />
      )}
    </div>
  );
}
