import { useCallback, useEffect } from "react";
import { ArrowDownToLine, ChevronDown, Hammer, TriangleAlert } from "lucide-react";
import { Button, Icon, Menu, MenuItem, MenuTrigger, Segment, Segmented } from "@read/ui";
import type { MaterialView, MaterialViewId } from "../../shared/contracts";
import { blocksBackgroundShortcut, isTypingTarget } from "./format";
import { fetchVerb, isMaterialViewId, nextView } from "./materialViews";

export interface ViewSwitchProps {
  view: MaterialViewId;
  views: readonly MaterialView[];
  /** The view being fetched: the control waits and says so. */
  fetching: MaterialViewId | undefined;
  onSelect: (view: MaterialViewId) => void;
}

/**
 * The toolbar's view switch (Web · PDF · Markdown · Text), shown when the material has more than one view. A view
 * that is not stored yet carries a down-arrow (it is fetched when chosen; the Text view a hammer, it is built from
 * the PDF); one whose fetch failed carries a warning with the error as its tooltip. `v` cycles through the views.
 */
export function ViewSwitch({ view, views, fetching, onSelect }: ViewSwitchProps) {
  const cycle = useCallback(() => {
    const next = nextView(views, view);
    if (next && next !== view) onSelect(next);
  }, [onSelect, view, views]);

  // On `document`, like the readers' own t / i / n, so it stops at text fields and modified keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (blocksBackgroundShortcut(event)) return;
      if (event.key !== "v" || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      event.preventDefault();
      cycle();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [cycle]);

  if (views.length < 2) return null;
  const fetchingView = views.find((entry) => entry.id === fetching);
  const activeView = views.find((entry) => entry.id === view) ?? views[0]!;
  return (
    <span className="mr-1.5 inline-flex shrink-0 items-center gap-2 whitespace-nowrap @max-[559px]/reader:mr-0.5">
      <Segmented aria-label="View (v)" selectedKeys={[view]} isDisabled={fetching !== undefined}
        className="@max-[439px]/reader:hidden"
        onSelectionChange={(keys) => { const key = [...keys][0]; if (isMaterialViewId(key)) onSelect(key); }}>
        {views.map((entry) => (
          <Segment key={entry.id} id={entry.id} className="h-[24px] px-2.5 text-[12px] @max-[679px]/reader:px-2" aria-label={segmentName(entry)}>
            <span className="inline-flex items-center gap-1 whitespace-nowrap" title={entry.status === "failed" ? entry.error ?? "The last fetch failed." : undefined}>
              {entry.label}
              {entry.status === "available" ? <Icon of={fetchVerb(entry.id) === "build" ? Hammer : ArrowDownToLine} size="sm" className="text-label-3" /> : null}
              {entry.status === "failed" ? <Icon of={TriangleAlert} size="sm" className="text-orange-text" /> : null}
            </span>
          </Segment>
        ))}
      </Segmented>
      <MenuTrigger>
        <Button size="sm" variant="quiet" isDisabled={fetching !== undefined} aria-label={`View: ${activeView.label} (v)`}
          className="h-7 shrink-0 gap-1 whitespace-nowrap rounded-pill bg-fill px-2.5 text-[12px] font-medium text-label @min-[439px]/reader:hidden">
          {activeView.label}
          <Icon of={ChevronDown} size="sm" className="opacity-60" />
        </Button>
        <Menu aria-label="View" selectionMode="single" disallowEmptySelection selectedKeys={[view]}
          onSelectionChange={(keys) => { const key = keys === "all" ? undefined : [...keys][0]; if (isMaterialViewId(key)) onSelect(key); }}>
          {views.map((entry) => (
            <MenuItem key={entry.id} id={entry.id} textValue={entry.label}>
              <span className="inline-flex items-center gap-1.5">
                {entry.label}
                {entry.status === "available" ? <Icon of={fetchVerb(entry.id) === "build" ? Hammer : ArrowDownToLine} size="sm" className="text-label-3" /> : null}
                {entry.status === "failed" ? <Icon of={TriangleAlert} size="sm" className="text-orange-text" /> : null}
              </span>
            </MenuItem>
          ))}
        </Menu>
      </MenuTrigger>
      {fetchingView ? <span role="status" className="t-text-in whitespace-nowrap text-[11.5px] text-label-2 @max-[559px]/reader:hidden">{fetchVerb(fetchingView.id) === "build" ? `Building ${fetchingView.label.toLowerCase()} view…` : `Fetching ${fetchingView.label}…`}</span> : null}
    </span>
  );
}

/** The accessible name says what choosing the segment does. */
function segmentName(entry: MaterialView): string {
  if (entry.status === "available") return `${entry.label} (${fetchVerb(entry.id)} on demand)`;
  if (entry.status === "failed") return `${entry.label} (fetch failed: ${entry.error ?? "unknown error"})`;
  return entry.label;
}
