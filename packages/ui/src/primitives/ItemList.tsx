import { Button, Collection, GridList, GridListHeader, GridListItem, GridListSection, composeRenderProps, type GridListItemProps, type GridListProps, type GridListSectionProps } from "react-aria-components";
import { Bookmark, GripVertical } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { Icon } from "./Icon";
import { cx } from "../cx";

/**
 * The one list row: Inbox, Queue, Library. GridList gives selection (single /
 * multiple with Shift and ⌘ like Finder), roving focus, typeahead, and — when
 * `dragAndDropHooks` is passed — keyboard-accessible reordering.
 */
export function ItemList<T extends object>({ className, ...props }: GridListProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);
  useGlide(listRef);
  return (
    <GridList
      {...props}
      ref={listRef}
      className={composeRenderProps(className, (cls) => cx("flex flex-col gap-px overflow-y-auto overflow-x-hidden px-2 py-2.5 outline-none", cls))}
    />
  );
}

/**
 * When rows come or go (an Inbox decision, a reorder), the rows that stay glide from where they were to where they
 * now are instead of jumping (card resize, as a position change). Positions are kept relative to the list's content,
 * so scrolling never reads as movement; a resize only re-reads them.
 */
function useGlide(listRef: React.RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof MutationObserver === "undefined" || typeof ResizeObserver === "undefined") return;
    const rows = () => [...list.querySelectorAll<HTMLElement>('[role="row"][data-key]')];
    const measure = (currentRows = rows()) => {
      const top = list.getBoundingClientRect().top - list.scrollTop;
      return new Map(currentRows.map((row) => [row.dataset.key!, row.getBoundingClientRect().top - top]));
    };
    let before = measure();
    let resizeTimer: number | undefined;
    let resizePending = false;
    const glide = (records: MutationRecord[]) => {
      const structural = records.some(
        (record) => !(record.target instanceof Element) || record.target.closest('[role="row"]') === null,
      );
      if (!structural) return;
      if (resizePending) {
        if (resizeTimer !== undefined) { window.clearTimeout(resizeTimer); resizeTimer = undefined; }
        resizePending = false;
        before = measure(rows());
        return;
      }
      const currentRows = rows();
      const after = measure(currentRows);
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        const moved: Array<{ row: HTMLElement; delta: number }> = [];
        for (const row of currentRows) {
          const was = before.get(row.dataset.key!);
          const now = after.get(row.dataset.key!);
          if (was === undefined || now === undefined || Math.abs(was - now) < 1) continue;
          moved.push({ row, delta: was - now });
        }
        if (moved.length > 0) {
          // Batch FLIP writes: apply all inverted transforms, commit one reflow, then transition to identity.
          for (const { row, delta } of moved) {
            row.classList.remove("t-glide");
            row.style.transform = `translateY(${delta}px)`;
          }
          void list.offsetHeight;
          for (const { row } of moved) {
            row.classList.add("t-glide");
            row.style.transform = "";
            const cleanup = () => row.classList.remove("t-glide");
            row.addEventListener("transitionend", cleanup, { once: true });
            row.addEventListener("transitioncancel", cleanup, { once: true });
          }
        }
      }
      before = after;
    };
    const mutations = new MutationObserver(glide);
    mutations.observe(list, { childList: true, subtree: true });
    const sizes = new ResizeObserver(() => {
      resizePending = true;
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = undefined;
        resizePending = false;
        before = measure();
      }, 120);
    });
    sizes.observe(list);
    return () => {
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      mutations.disconnect();
      sizes.disconnect();
    };
  }, [listRef]);
}

/** Placeholder rows while a list loads (skeleton loader); the list that replaces them reveals itself (`t-reveal`). */
export function ItemListSkeleton({ rows = 6, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-px px-2 py-2.5">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} aria-hidden="true" className="t-skel grid grid-cols-[16px_minmax(0,1fr)] gap-x-2.5 py-[11px] pl-2.5 pr-3">
          <i className="mt-1.5 block size-1.5 rounded-full bg-fill-2" />
          <span className="grid gap-2">
            <i className="block h-3 rounded-full bg-fill-2" style={{ width: `${88 - (index % 3) * 14}%` }} />
            <i className="block h-2.5 w-2/5 rounded-full bg-fill" />
          </span>
        </div>
      ))}
    </div>
  );
}

const groupClass = "px-3 pb-1.5 pt-3.5 text-[11px] font-semibold uppercase tracking-[.07em] text-label-3 first:pt-1";

/** A heading above a list (or above the first section) that is not part of the keyboard collection. */
export function ItemGroup({ children }: { children: React.ReactNode }) {
  return <div className={groupClass}>{children}</div>;
}

/**
 * A titled section inside an ItemList: rows of several sections form one collection, so ↑/↓,
 * typeahead and selection cross section boundaries (unlike stacking several lists).
 */
export function ItemSection<T extends object>({ title, className, items, children, ...props }: Omit<GridListSectionProps<T>, "children" | "items"> & { title: string; items: Iterable<T>; children: (item: T) => React.ReactElement }) {
  return (
    <GridListSection {...props} className={cx("flex flex-col gap-px", className)}>
      <GridListHeader className={groupClass}>{title}</GridListHeader>
      <Collection items={items}>{children}</Collection>
    </GridListSection>
  );
}

export type RowState = "unread" | "read" | "queued";
/** A source's health, shown as a coloured dot in the marker column (with a text label for assistive tech). */
export type RowHealth = "ok" | "paused" | "failing";
export type RowOriginTone = "accent" | "neutral";

export interface ItemRowProps extends Omit<GridListItemProps, "children"> {
  title: string;
  source: string;
  /** Short channel/origin pill ("Email", "RSS", "Web", "arXiv", "Podcast", "YouTube", "File", "Agent") placed before `source`. */
  origin?: string;
  originTone?: RowOriginTone;
  time?: string;
  gist?: string;
  minutes?: number;
  signals?: string[];
  state?: RowState;
  tag?: "agent" | "summary" | "artifact" | "rebuilt";
  progress?: number;
  /** User tags, shown on a compact tag row below the source/gist (the first `maxChips`, then "+n"). */
  chips?: string[];
  maxChips?: number;
  /** A bookmark glyph after the time: the item was kept into the library. */
  kept?: boolean;
  /** Replaces the read-state marker; use for Sources. */
  health?: RowHealth;
  /** A line under the source, for something the row must say in its own words (an error). */
  detail?: React.ReactNode;
}

const tagLabel = { agent: "from Agent", summary: "summary only", artifact: "artifact", rebuilt: "rebuilt" } as const;
const healthLabel: Record<RowHealth, string> = { ok: "healthy", paused: "paused", failing: "failing" };

export function ItemRow({ title, source, origin, originTone = "neutral", time, gist, minutes, signals = [], state = "unread", tag, progress, chips = [], maxChips = 3, kept = false, health, detail, className, ...props }: ItemRowProps) {
  const shownChips = chips.slice(0, maxChips);
  const hiddenChips = chips.length - shownChips.length;
  return (
    <GridListItem
      {...props}
      textValue={title}
      className={composeRenderProps(className, (cls) => cx(
        "group relative grid w-full min-w-0 max-w-full shrink-0 grid-cols-[16px_minmax(0,1fr)] gap-x-2.5 rounded-xl py-[11px] pl-2.5 pr-3 text-left outline-none transition-colors duration-100",
        "data-[hovered]:bg-fill data-[selected]:bg-accent-soft data-[selected]:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--accent)_22%,transparent)]",
        "data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring data-[dragging]:opacity-60",
        cls,
      ))}
    >
      {({ allowsDragging }) => (<>
      {allowsDragging ? (
        // The keyboard path for reordering: → from the row focuses the grip; Enter lifts, ↑/↓ move, Enter drops, Esc cancels.
        <Button slot="drag" aria-label={`Drag ${title}`} className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 cursor-grab place-items-center rounded-control text-label-3 opacity-0 outline-none transition-opacity duration-100 group-data-[hovered]:opacity-100 group-data-[focus-visible]:opacity-100 data-[focus-visible]:opacity-100 data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring [&>svg:not(.icon)]:size-icon-md"><GripVertical /></Button>
      ) : null}
      {health ? (
        <span role="img" aria-label={healthLabel[health]} className={cx("mt-[7px] block size-[7px] rounded-full", health === "ok" && "bg-green", health === "paused" && "bg-orange", health === "failing" && "bg-red")} />
      ) : (
        <span aria-hidden="true" className={cx(
          "mt-[7px] block",
          state === "unread" && "size-[7px] rounded-full bg-accent",
          state === "queued" && "ml-0.5 size-0 border-y-[4.5px] border-l-[6px] border-y-transparent border-l-accent",
        )} />
      )}
      <div className="grid min-w-0 grid-cols-1 gap-0.5">
        <div className="flex items-baseline gap-2">
          <span className={cx("min-w-0 flex-1 truncate text-[14.5px] leading-5 tracking-[-.01em]", state === "read" ? "font-medium text-label-2" : "font-semibold text-label")}>{title}</span>
          {tag ? <span className={cx("whitespace-nowrap rounded-pill px-[7px] py-px text-[10.5px] font-medium leading-[14px]", tag === "summary" ? "bg-fill text-label-2" : tag === "rebuilt" ? "bg-accent-soft text-accent-text" : "bg-purple-soft text-purple-text")}>{tagLabel[tag]}</span> : null}
          {time ? <span className="whitespace-nowrap text-[11.5px] tabular-nums text-label-3">{time}</span> : null}
          {kept ? <Icon of={Bookmark} size="sm" label="kept" className="self-center fill-current text-label-3" /> : null}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-[12.5px] leading-[17px] text-label-2">
          {origin ? (
            <span className={cx("shrink-0 rounded-pill px-1.5 text-[10.5px] font-medium leading-[15px]", originTone === "accent" ? "bg-accent-soft text-accent-text" : "bg-fill text-label-2")}>
              {origin}
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate">{source}</span>
          {minutes !== undefined ? <span className="shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-label-3">{minutes} min</span> : null}
        </div>
        {detail ? <div className="mt-0.5 line-clamp-2 text-[12.5px] leading-[17px]">{detail}</div> : null}
        {gist ? <div className="mt-0.5 line-clamp-2 text-[13px] leading-[18.5px] text-label-2">{gist}</div> : null}
        {shownChips.length ? (
          <div className="mt-1 flex flex-wrap items-center gap-1" aria-label={`tags: ${chips.join(", ")}`}>
            {shownChips.map((chip) => (
              <span key={chip} className="max-w-[112px] truncate rounded-pill bg-fill px-1.5 text-[10.5px] font-medium leading-[16px] text-label-2">{chip}</span>
            ))}
            {hiddenChips > 0 ? <span className="text-[10.5px] font-medium text-label-3">+{hiddenChips}</span> : null}
          </div>
        ) : null}
        {signals.length || progress !== undefined ? (
          <div className="mt-[5px] flex items-center gap-2 text-[11.5px] text-label-3">
            {signals.length ? <span className="font-mono text-[10.5px] font-medium">{signals.join(" · ")}</span> : null}
            {progress !== undefined ? <span aria-label={`${progress}% read`} className="h-1 w-[72px] overflow-hidden rounded-sm bg-fill-2"><i className="block h-full rounded-sm bg-accent" style={{ width: `${progress}%` }} /></span> : null}
          </div>
        ) : null}
      </div>
      </>)}
    </GridListItem>
  );
}
