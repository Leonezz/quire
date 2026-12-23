import { useLayoutEffect, useRef, type Ref } from "react";
import { Header, ListBox, ListBoxItem, ListBoxSection, composeRenderProps, type ListBoxItemProps, type ListBoxProps } from "react-aria-components";
import { cx } from "../cx";

/**
 * The scope list: one ListBox over every section, so ↑/↓ and typeahead cross section boundaries.
 * Single selection; section headers are not options. Transparent: the window's vibrancy shows through.
 * One pill slides behind the selected row (outside React Aria's CollectionBuilder tree).
 */
export function Sidebar<T extends object>({ className, ...props }: ListBoxProps<T>) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const list = listRef.current;
    const pill = pillRef.current;
    if (!wrap || !list || !pill) return;
    let hasPlaced = false;
    let lastTop: number | undefined;
    let lastHeight: number | undefined;
    let restoreFrame1 = 0;
    let restoreFrame2 = 0;
    let pendingFrame = 0;
    const cancelRestore = () => {
      if (restoreFrame1) { cancelAnimationFrame(restoreFrame1); restoreFrame1 = 0; }
      if (restoreFrame2) { cancelAnimationFrame(restoreFrame2); restoreFrame2 = 0; }
    };
    const cancelPending = () => {
      if (pendingFrame) { cancelAnimationFrame(pendingFrame); pendingFrame = 0; }
    };
    const place = (animate: boolean) => {
      cancelPending();
      cancelRestore();
      const selected = list.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
      const rect = selected?.getBoundingClientRect();
      if (!selected || !rect || rect.height <= 0) {
        pill.style.opacity = "0";
        delete wrap.dataset.pillReady;
        hasPlaced = false;
        lastTop = undefined;
        lastHeight = undefined;
        return;
      }
      const wrapRect = wrap.getBoundingClientRect();
      const top = rect.top - wrapRect.top;
      if (
        hasPlaced &&
        lastTop !== undefined &&
        lastHeight !== undefined &&
        Math.abs(top - lastTop) < 0.25 &&
        Math.abs(rect.height - lastHeight) < 0.25
      ) {
        return;
      }
      const shouldAnimate = animate && hasPlaced;
      lastTop = top;
      lastHeight = rect.height;
      wrap.dataset.pillReady = "true";
      if (!shouldAnimate) pill.style.transition = "none";
      else if (pill.style.transition === "none") pill.style.transition = "";
      pill.style.transform = `translateY(${top}px)`;
      pill.style.height = `${rect.height}px`;
      pill.style.opacity = "1";
      if (!shouldAnimate) {
        restoreFrame1 = requestAnimationFrame(() => {
          restoreFrame1 = 0;
          restoreFrame2 = requestAnimationFrame(() => {
            restoreFrame2 = 0;
            pill.style.transition = "";
          });
        });
      }
      hasPlaced = true;
    };
    const schedulePlace = () => {
      if (pendingFrame) return;
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = 0;
        place(false);
      });
    };
    place(false);
    list.addEventListener("scroll", schedulePlace, { passive: true });
    const mutations = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => place(true))
      : undefined;
    mutations?.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-selected", "data-selected"] });
    const sizes = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(schedulePlace)
      : undefined;
    sizes?.observe(wrap);
    return () => {
      cancelPending();
      cancelRestore();
      list.removeEventListener("scroll", schedulePlace);
      mutations?.disconnect();
      sizes?.disconnect();
    };
  }, []);
  const staticClass = typeof className === "string" ? className : undefined;
  const baseListClass = "relative z-[1] flex min-h-0 flex-1 flex-col gap-px overflow-y-auto overflow-x-hidden px-2.5 pb-2 outline-none";
  const listClassName: ListBoxProps<T>["className"] = typeof className === "function"
    ? (values) => cx(baseListClass, className(values))
    : baseListClass;
  return (
    <div ref={wrapRef} className={cx("group/sidebar relative flex min-h-0 flex-col overflow-hidden", staticClass)}>
      <span ref={pillRef} aria-hidden="true" className="t-tabs-pill pointer-events-none absolute left-2.5 right-2.5 top-0 z-0 h-0 rounded-control bg-fill-2 opacity-0" />
      <ListBox
        {...props}
        ref={listRef}
        selectionMode="single"
        disallowEmptySelection
        className={listClassName}
      />
    </div>
  );
}

/** A titled group of scopes; without `title` (the first section) the items start at the top. */
export function SidebarSection({ title, children }: { title?: string | undefined; children: React.ReactNode }) {
  return (
    <ListBoxSection className="flex flex-col gap-px">
      {title ? <Header className="mx-2.5 mb-1 mt-4 text-[11px] font-semibold uppercase tracking-[.06em] text-label-3">{title}</Header> : null}
      {children}
    </ListBoxSection>
  );
}

/** A source's health, as a dot before its name (with a text label for assistive tech). */
export type SidebarHealth = "ok" | "paused" | "failing";
const healthLabel: Record<SidebarHealth, string> = { ok: "healthy", paused: "paused", failing: "failing" };

export interface SidebarItemProps extends ListBoxItemProps {
  icon?: React.ReactNode;
  /** Secondary muted channel indicator placed before the count (hidden from accessible option text). */
  trailingIcon?: React.ReactNode;
  label: string;
  count?: number | string;
  /** Something is running behind this scope: a small spinner before the count (the count then says how many). */
  busy?: boolean | undefined;
  attention?: boolean;
  health?: SidebarHealth | undefined;
  /** Quieter type for an entry that opens something rather than naming a scope ("All tags…", "Manage sources…"). */
  quiet?: boolean | undefined;
  ref?: Ref<HTMLDivElement> | undefined;
}

export function SidebarItem({ icon, trailingIcon, label, count, busy = false, attention, health, quiet, className, ...props }: SidebarItemProps) {
  return (
    <ListBoxItem
      {...props}
      textValue={label}
      className={composeRenderProps(className, (cls) => cx(
        "group relative z-[1] flex h-[28px] w-full items-center gap-2 rounded-control px-2.5 text-left outline-none transition-colors duration-(--duration-quick) ease-(--ease-smooth-out)",
        "data-[hovered]:bg-fill data-[selected]:bg-fill-2 group-data-[pill-ready=true]/sidebar:data-[selected]:bg-transparent",
        "data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring",
        cls,
      ))}
    >
      {icon ? <span className="shrink-0 text-label-2 [&>svg:not(.icon)]:size-icon-md group-data-[selected]:text-accent">{icon}</span> : null}
      {health ? <span role="img" aria-label={healthLabel[health]} className={cx("size-[7px] shrink-0 rounded-full", health === "ok" && "bg-green", health === "paused" && "bg-orange", health === "failing" && "bg-red")} /> : null}
      <span className={cx("min-w-0 flex-1 truncate text-[13px] leading-5", quiet ? "text-label-3" : "font-medium text-label")}>{label}</span>
      {trailingIcon ? <span aria-hidden="true" className="shrink-0 text-label-3 [&>svg:not(.icon)]:size-icon-sm">{trailingIcon}</span> : null}
      {attention ? <i aria-label="needs attention" className="size-[7px] rounded-full bg-orange" /> : null}
      {busy ? <i role="status" aria-label="running" className="block size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-label-4 border-t-label-2" /> : null}
      {count !== undefined ? <small className={cx("text-[12px] font-medium tabular-nums", busy ? "text-label-2" : "text-label-3")}>{count}</small> : null}
    </ListBoxItem>
  );
}
