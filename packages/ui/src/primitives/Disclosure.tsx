import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cx } from "../cx";
import { Icon } from "./Icon";

export interface DisclosureProps {
  summary: ReactNode;
  defaultOpen?: boolean | undefined;
  className?: string | undefined;
  summaryClassName?: string | undefined;
  chevronClassName?: string | undefined;
  bodyClassName?: string | undefined;
  children: ReactNode;
}

/** Collapsible disclosure powered by grid-template-rows so height transitions work in WKWebView and Chromium alike. */
export function Disclosure({
  summary,
  defaultOpen = false,
  className,
  summaryClassName,
  chevronClassName,
  bodyClassName,
  children,
}: DisclosureProps) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cx("t-acc", className)} data-open={open ? "true" : "false"}>
      <button
        type="button"
        aria-expanded={open}
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((current) => !current)}
        className={cx("t-acc-head", summaryClassName)}
      >
        <Icon of={ChevronRight} size="sm" className={cx("t-acc-chevron shrink-0", chevronClassName)} />
        {summary}
      </button>
      <div className="t-acc-panel" aria-hidden={!open || undefined} inert={!open ? true : undefined}>
        <div className={cx("t-acc-panel-inner", bodyClassName)}>
          {children}
        </div>
      </div>
    </div>
  );
}
