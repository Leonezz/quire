import { Button as AriaButton, composeRenderProps, type ButtonProps as AriaButtonProps } from "react-aria-components";
import { Check, X } from "lucide-react";
import { Icon } from "./Icon";
import { cx } from "../cx";

export type AgentToolStatus = "running" | "done" | "failed";

/**
 * One turn of the agent transcript: the user's words as a quiet bubble on the right,
 * the agent's answer as a plain block on the left (the caller renders its Markdown).
 */
export function AgentTurn({ role, children, className }: { role: "user" | "agent"; children: React.ReactNode; className?: string }) {
  if (role === "user") {
    return (
      <div className={cx("agent-pop flex justify-end", className)}>
        <p className="m-0 max-w-[85%] whitespace-pre-wrap break-words rounded-card bg-fill px-3 py-2 text-[13px] leading-[18px] text-label">{children}</p>
      </div>
    );
  }
  return <div className={cx("agent-pop min-w-0 text-[13.5px] leading-[19px] text-label", className)}>{children}</div>;
}

/** A tool the agent used while answering: a spinner while it runs, then a tick or a cross; `count` says how many identical calls the row stands for. */
export function AgentToolLine({ name, status, summary, count, className }: { name: string; status: AgentToolStatus; summary?: string | undefined; count?: number | undefined; className?: string }) {
  const label = status === "running" ? "running" : status === "done" ? "done" : "failed";
  return (
    <div className={cx("agent-pop flex min-w-0 items-center gap-2 text-[12px] leading-4 text-label-3", className)} role={status === "running" ? "status" : undefined} data-status={status}>
      <span aria-label={label} role="img" className="grid size-icon-sm shrink-0 place-items-center">
        {status === "running" ? <i className="block size-3 animate-spin rounded-full border-[1.5px] border-label-4 border-t-label-2" /> : null}
        {status === "done" ? <Icon of={Check} size="sm" className="text-green" /> : null}
        {status === "failed" ? <Icon of={X} size="sm" className="text-red" /> : null}
      </span>
      <span className="truncate"><code className="font-mono text-[11.5px] text-label-2">{name}</code>{summary ? <span> {summary.startsWith(name) ? summary.slice(name.length).trimStart() : summary}</span> : null}</span>
      {count && count > 1 ? <span className="shrink-0 tabular-nums text-label-3" aria-label={`${count} identical calls`}>×{count}</span> : null}
    </div>
  );
}

export interface CitationPillProps extends Omit<AriaButtonProps, "children"> {
  /** The cited material's id; shown when there is no `label`. */
  id: string;
  label?: string | undefined;
  /** The agent named this id without retrieving it: a dashed, uncoloured pill that says so, still openable. */
  unverified?: boolean | undefined;
}

export const UNVERIFIED_CITATION_TITLE = "Not retrieved in that turn — the agent named this id without reading it";

/** A citation inside an answer: a small button that opens the cited material. Enter and Space activate it. */
export function CitationPill({ id, label, unverified = false, className, ...props }: CitationPillProps) {
  return (
    <AriaButton
      {...props}
      aria-label={`Open ${label ?? `material ${id}`}${unverified ? " (unverified citation)" : ""}`}
      aria-description={unverified ? UNVERIFIED_CITATION_TITLE : undefined}
      data-unverified={unverified || undefined}
      className={composeRenderProps(className, (cls) => cx(
        "mx-0.5 inline-flex min-h-[1.125rem] max-w-[220px] cursor-default items-center gap-1 rounded-pill px-1.5 py-0.5 align-[2px] text-[11px] font-medium leading-none outline-none transition-[background-color,transform] duration-100",
        unverified
          ? "bg-transparent text-label-3 outline-dashed outline-1 -outline-offset-1 outline-label-4 data-[hovered]:bg-fill data-[hovered]:text-label-2 data-[focus-visible]:outline-none"
          : "bg-accent-soft text-accent-text data-[hovered]:bg-accent data-[hovered]:text-on-accent",
        "data-[pressed]:scale-[.97] data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring",
        cls,
      ))}
    >
      {/* The tooltip sits on the span: react-aria's Button keeps only aria-* and data-* DOM props. */}
      <span className="truncate" {...(unverified ? { title: UNVERIFIED_CITATION_TITLE } : {})}>{label ?? <span className="font-mono">{id.slice(0, 8)}</span>}</span>
    </AriaButton>
  );
}
