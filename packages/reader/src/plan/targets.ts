const pending = new WeakMap<HTMLElement, string>();

export function surfaceOf(root: HTMLElement) {
  return root.closest<HTMLElement>("[data-reader-plan]") ?? root.querySelector<HTMLElement>("[data-reader-plan]");
}

/**
 * Targets identify instructions within one projection. The DOM namespace is
 * local to this surface, including when two views show the same plan.
 */
export function findPlanTarget(root: HTMLElement, target: string): HTMLElement | undefined {
  const surface = surfaceOf(root);
  const namespace = surface?.dataset.readerPlan;
  if (!namespace || !surface) return undefined;
  const owner = surface.getRootNode() as Document | DocumentFragment | HTMLElement;
  const id = namespace + target;
  const el = "getElementById" in owner
    ? owner.getElementById(id)
    : [...surface.querySelectorAll<HTMLElement>("[data-reader-op]")].find((node) => node.id === id);
  return el && surface.contains(el) && root.contains(el) && el.dataset.readerOp === target ? el : undefined;
}

/** Reveal an explicit target, even when the user has closed its containing folds. */
export function revealPlanTarget(root: HTMLElement, target: string): HTMLElement | undefined {
  const surface = surfaceOf(root);
  const el = findPlanTarget(root, target);
  if (!el) {
    if (surface?.getAttribute("aria-busy") === "true") pending.set(surface, target);
    return undefined;
  }
  if (surface) pending.delete(surface);
  for (let parent = el.parentElement; parent && !parent.hasAttribute("data-reader-plan"); parent = parent.parentElement) {
    if (parent.localName === "details") parent.setAttribute("open", "");
  }
  if (el.tabIndex < 0) el.tabIndex = -1;
  el.focus({ preventScroll: true });
  // A destination can span many screens. Its start is the reading position.
  el.scrollIntoView?.({ block: "start", inline: "nearest" });
  return el;
}

/** A link or outline entry can be activated before its target has mounted. */
export function resumePlanJump(surface: HTMLElement) {
  const target = pending.get(surface);
  if (target === undefined) return;
  pending.delete(surface);
  revealPlanTarget(surface, target);
}
