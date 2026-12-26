/**
 * Targets identify instructions within one projection. The DOM namespace is
 * local to this surface, including when two views show the same plan.
 */
export function findPlanTarget(root: HTMLElement, target: string): HTMLElement | undefined {
  const surface = root.closest<HTMLElement>("[data-reader-plan]") ?? root.querySelector<HTMLElement>("[data-reader-plan]");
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
  const el = findPlanTarget(root, target);
  if (!el) return undefined;
  for (let parent = el.parentElement; parent && !parent.hasAttribute("data-reader-plan"); parent = parent.parentElement) {
    if (parent.localName === "details") parent.setAttribute("open", "");
  }
  if (el.tabIndex < 0) el.tabIndex = -1;
  el.focus({ preventScroll: true });
  el.scrollIntoView?.({ block: "center", inline: "nearest" });
  return el;
}
