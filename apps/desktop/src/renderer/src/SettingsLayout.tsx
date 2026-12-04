import { Check } from "lucide-react";
import { Icon, cx } from "@read/ui";

export interface SettingsGroupProps {
  title?: string | undefined;
  description?: string | undefined;
  trailing?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Grouped settings card on the right pane's content-2 ground: crisp white/dark surface,
 * 1px hairline border, and soft internal row dividers.
 */
export function SettingsGroup({ title, description, trailing, footer, children }: SettingsGroupProps) {
  return (
    <div className="grid gap-1.5">
      {title || trailing || description ? (
        <div className="grid gap-0.5 px-1">
          {title || trailing ? (
            <div className="flex items-center justify-between gap-2">
              {title ? (
                <h3 className="m-0 text-[11px] font-semibold uppercase tracking-[.06em] text-label-3">
                  {title}
                </h3>
              ) : (
                <span />
              )}
              {trailing}
            </div>
          ) : null}
          {description ? (
            <p className="m-0 text-[12px] leading-[16.5px] text-label-3">{description}</p>
          ) : null}
        </div>
      ) : null}
      <div className="divide-y divide-separator-soft overflow-hidden rounded-card border border-separator bg-content">
        {children}
      </div>
      {footer ? (
        <div className="px-1 text-[11.5px] leading-[16px] text-label-3">{footer}</div>
      ) : null}
    </div>
  );
}

export interface SettingsRowProps {
  label: string;
  hint?: React.ReactNode;
  badge?: React.ReactNode;
  detail?: React.ReactNode;
  align?: "center" | "start" | undefined;
  children: React.ReactNode;
}

/** Horizontal setting row: title and calm description on the left, control cluster on the right. */
export function SettingsRow({ label, hint, badge, detail, align = "center", children }: SettingsRowProps) {
  return (
    <div className="grid gap-2.5 px-4 py-3.5">
      <div className={cx("flex flex-wrap justify-between gap-x-5 gap-y-2.5", align === "start" ? "items-start" : "items-center")}>
        <div className="min-w-[200px] flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13.5px] font-medium leading-[18.5px] text-label">{label}</span>
            {badge}
          </div>
          {hint ? <div className="mt-0.5 text-[12px] leading-[16.5px] text-label-3">{hint}</div> : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div>
      </div>
      {detail}
    </div>
  );
}

export interface SettingsFieldRowProps {
  label: string;
  hint?: React.ReactNode;
  status?: React.ReactNode;
  children: React.ReactNode;
}

/** Stacked setting row inside a card for full-width text inputs, paths, URLs, and specimen grids. */
export function SettingsFieldRow({ label, hint, status, children }: SettingsFieldRowProps) {
  return (
    <div className="grid gap-2.5 px-4 py-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <span className="text-[13.5px] font-medium leading-[18.5px] text-label">{label}</span>
          {hint ? <div className="mt-0.5 text-[12px] leading-[16.5px] text-label-3">{hint}</div> : null}
        </div>
        {status}
      </div>
      <div className="grid min-w-0 gap-1.5">{children}</div>
    </div>
  );
}

export type StatusTone = "ok" | "neutral" | "warning" | "danger" | "accent";

const statusStyles: Record<StatusTone, { pill: string; dot: string }> = {
  ok: { pill: "bg-fill text-label", dot: "bg-green" },
  neutral: { pill: "bg-fill text-label-2", dot: "bg-label-4" },
  warning: { pill: "bg-orange-soft text-orange-text", dot: "bg-orange" },
  danger: { pill: "bg-red-soft text-red-text", dot: "bg-red" },
  accent: { pill: "bg-accent-soft text-accent-text", dot: "bg-accent" },
};

export function StatusBadge({ tone = "neutral", dot = true, children }: { tone?: StatusTone | undefined; dot?: boolean | undefined; children: React.ReactNode }) {
  const style = statusStyles[tone];
  return (
    <span className={cx("inline-flex items-center gap-1.5 rounded-pill px-2.5 py-0.5 text-[11.5px] font-medium leading-4", style.pill)}>
      {dot ? <i aria-hidden="true" className={cx("size-[6px] shrink-0 rounded-full", style.dot)} /> : null}
      {children}
    </span>
  );
}

export function SavedIndicator({ text }: { text?: string | undefined }) {
  if (!text) return null;
  return (
    <span key={text} className="t-text-in inline-flex shrink-0 items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent-text">
      <Icon of={Check} size="sm" />
      {text}
    </span>
  );
}
