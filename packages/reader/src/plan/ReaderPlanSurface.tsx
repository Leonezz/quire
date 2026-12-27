import {
  createElement, memo, startTransition, useContext, useEffect, useId, useMemo, useRef, useState,
  type KeyboardEvent, type MouseEvent, type ReactNode,
} from "react";
import { PLAN_ELEMENTS, type Box, type Control, type Fold } from "@read/content/plan";
import { resumePlanJump } from "./targets";
import { LoadMode, PlanImage, PlanSurface } from "./media";
import { flowSchedule, indexPlan, PlanAssets, targetProps, type ReaderPlanSurfaceProps, type Runtime } from "./runtime";

const elements = new Set<string>(PLAN_ELEMENTS);
const INITIAL_BLOCKS = 24;
const STEP_BLOCKS = 48;
const MIN_CHUNKED_BLOCKS = 60;

function children(runtime: Runtime, ids: readonly string[]) {
  return ids.map((id) => <Operation key={id} runtime={runtime} id={id} />);
}

function flow(runtime: Runtime, box: Box, through: number) {
  const ends = runtime.schedule.get(box.id);
  if (!ends || through === Infinity) return children(runtime, box.children);
  const mounted: ReactNode[] = [];
  for (let i = 0; i < ends.length; i++) {
    const id = box.children[i]!;
    const partial = ends[i]! > through;
    mounted.push(<Operation key={id} id={id} runtime={runtime} through={partial ? through : undefined} />);
    if (ends[i]! >= through) break;
  }
  return mounted;
}

function boxView(runtime: Runtime, op: Box, through: number) {
  if (op.hidden) return null;
  if (!elements.has(op.element)) throw new Error("Unsupported reader element");
  const name = op.name ? runtime.text(op.name) : undefined;
  const description = op.description ? runtime.text(op.description) : undefined;
  const level = op.ariaLevel ?? op.headingLevel;
  const content = flow(runtime, op, through);
  const box = createElement(op.element, {
    ...targetProps(runtime, op),
    "data-plan-style": op.style,
    lang: op.lang,
    dir: op.dir,
    title: description,
    "aria-label": name,
    "aria-description": description,
    "aria-level": level,
    role: op.headingLevel ? "heading" : op.element === "div" && op.name ? "group" : undefined,
    start: op.start,
    reversed: op.reversed,
    value: op.ordinal,
    dateTime: op.datetime,
    style: op.indent !== undefined ? { paddingInlineStart: "min(50%, " + op.indent * 1.35 + "em)" } : undefined,
  }, op.checked === undefined ? null : <input type="checkbox" checked={op.checked} readOnly disabled />, content);
  return op.element === "table"
    ? <div className="reader-document-table" role="region" aria-label={name ?? "Scrollable table"} tabIndex={0}>{box}</div>
    : box;
}

function controlView(runtime: Runtime, op: Control) {
  const name = runtime.text(op.name);
  function activate(event: KeyboardEvent | MouseEvent) {
    event.preventDefault();
    const middle = "button" in event && event.button === 1;
    runtime.onAction?.(runtime.action(op.action), {
      external: middle || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey,
    });
  }
  const props = {
    ...targetProps(runtime, op),
    "data-plan-style": op.style,
    "aria-label": name,
    title: op.title ? runtime.text(op.title) : undefined,
    onClick: activate,
  };
  const content = <>
    {children(runtime, op.children)}
    {op.nameDisplay === "after" && <span data-plan-label="">{name}</span>}
  </>;

  // A handle is not an href. The host owns routing and native/browser gestures.
  if (op.as === "anchor") return (
    <a {...props} role="link" tabIndex={runtime.onAction ? 0 : -1} aria-disabled={!runtime.onAction || undefined}
      onKeyDown={(event) => { if (event.key === "Enter") activate(event); }}
      onAuxClick={(event) => { if (event.button === 1) activate(event); }}>
      {content}
    </a>
  );
  return <button {...props} type="button" data-reader-searchable="" disabled={!runtime.onAction}>{content}</button>;
}

function Disclosure({ op, runtime }: { op: Fold; runtime: Runtime }) {
  const [open, setOpen] = useState(op.initial === "open");
  const parentMode = useContext(LoadMode);
  return (
    <details {...targetProps(runtime, op)} data-plan-style={op.style} open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{op.summaryChildren ? children(runtime, op.summaryChildren) : runtime.text(op.summary)}</summary>
      <LoadMode.Provider value={open ? parentMode : "closed"}>{children(runtime, op.children)}</LoadMode.Provider>
    </details>
  );
}

const Operation = memo(function Operation({
  runtime, id, through = Infinity,
}: { runtime: Runtime; id: string; through?: number }): ReactNode {
  const op = runtime.op(id);
  switch (op.op) {
    case "box": return boxView(runtime, op, through);
    case "text": return <span {...targetProps(runtime, op)} data-plan-text="">{runtime.text(op.copy)}</span>;
    case "break": return op.kind === "line" ? <br {...targetProps(runtime, op)} /> : <hr {...targetProps(runtime, op)} />;
    case "image": return <PlanImage runtime={runtime} op={op} />;
    case "control": return controlView(runtime, op);
    case "fold": return <Disclosure runtime={runtime} op={op} />;
    case "cell": {
      const Cell = op.as === "th" ? "th" : "td";
      const headers = op.headers.map((target) => runtime.namespace + target).join(" ");
      return (
        <Cell {...targetProps(runtime, op)} data-plan-style={op.style}
          rowSpan={op.rowSpan} colSpan={op.colSpan} headers={headers || undefined}
          scope={op.scope} style={op.align ? { textAlign: op.align } : undefined}>
          {children(runtime, op.children)}
        </Cell>
      );
    }
    case "surface": return <PlanSurface runtime={runtime} op={op} />;
    default: throw new Error("Unsupported reader operation");
  }
});

function PlanView({
  plan, onAction, resolveAsset, resolveStream, hostAssetSchemes, getSource, eager, onContentComplete,
}: ReaderPlanSurfaceProps) {
  const namespace = "reader-" + useId() + "-";
  const immediate = eager || (typeof document !== "undefined" && document.documentElement.hasAttribute("data-render"));
  const index = useMemo(() => indexPlan(plan), [plan]);
  const pool = useMemo(() => new PlanAssets(resolveAsset, hostAssetSchemes), [plan, resolveAsset, hostAssetSchemes]);
  const streams = useMemo(() => new PlanAssets(resolveStream, hostAssetSchemes), [plan, resolveStream, hostAssetSchemes]);
  const schedule = useMemo(() => {
    if (immediate || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      return { count: 0, ends: new Map<string, number[]>() };
    }
    return flowSchedule(plan.root, index);
  }, [immediate, index, plan.root]);
  const runtime = useMemo<Runtime>(() => ({
    ...index, namespace, pool, streams, onAction, getSource, schedule: schedule.ends,
  }), [index, namespace, pool, streams, onAction, getSource, schedule.ends]);

  const [through, setThrough] = useState(INITIAL_BLOCKS);
  const complete = schedule.count <= MIN_CHUNKED_BLOCKS || through >= schedule.count;
  const completed = useRef(false);
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!complete || completed.current) return;
    completed.current = true;
    if (surface.current) resumePlanJump(surface.current);
    onContentComplete?.();
  }, [complete, onContentComplete]);
  useEffect(() => {
    if (complete) return;
    const frame = window.requestAnimationFrame(() => {
      startTransition(() => setThrough((count) => count + STEP_BLOCKS));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [complete, through]);

  return (
    <div ref={surface} className="reader-document reader-plan" data-reader-plan={namespace}
      data-reader-schema={plan.schema} aria-busy={!complete || undefined}>
      <LoadMode.Provider value={immediate ? "eager" : "nearby"}>
        <Operation runtime={runtime} id={plan.root} through={complete ? undefined : through} />
      </LoadMode.Provider>
    </div>
  );
}

/** Rendering has no access to content, extraction policy, source URLs or raw markup. */
export const ReaderPlanSurface = memo(function ReaderPlanSurface(props: ReaderPlanSurfaceProps) {
  const { documentId, revision, projectionId, outputIdentity } = props.plan.key;
  return <PlanView key={JSON.stringify([documentId, revision, projectionId, outputIdentity])} {...props} />;
});
