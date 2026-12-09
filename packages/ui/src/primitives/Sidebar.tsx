import type { Ref } from "react";
import { Header, ListBox, ListBoxItem, ListBoxSection, composeRenderProps, type ListBoxItemProps, type ListBoxProps } from "react-aria-components";
import { cx } from "../cx";

/**
 * The scope list: one ListBox over every section, so ↑/↓ and typeahead cross section boundaries.
 * Single selection; section headers are not options. Transparent: the window's vibrancy shows through.
 */
export function Sidebar<T extends object>({ className, ...props }: ListBoxProps<T>) {
  return (
    <ListBox
      {...props}
      selectionMode="single"
      disallowEmptySelection
      className={composeRenderProps(className, (cls) => cx("flex min-h-0 flex-col gap-px overflow-y-auto overflow-x-hidden px-2.5 pb-2 outline-none", cls))}
    />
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
        "group flex h-[28px] w-full items-center gap-2 rounded-control px-2.5 text-left outline-none transition-colors duration-100",
        "data-[hovered]:bg-fill data-[selected]:bg-fill-2",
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
