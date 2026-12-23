import { useLayoutEffect, useRef } from "react";
import { ToggleButton, ToggleButtonGroup, composeRenderProps, type ToggleButtonGroupProps, type ToggleButtonProps } from "react-aria-components";
import { cx } from "../cx";

/** Capsule segmented control: exactly one selected. One pill slides under the selected segment. */
export function Segmented({ className, children, ...props }: ToggleButtonGroupProps) {
  const groupRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const group = groupRef.current;
    const pill = pillRef.current;
    if (!group || !pill) return;
    // The pill follows the segment react-aria marks selected, however the selection changed (a press, the owner's
    // state, a keyboard move). The first placement and a resize snap; only a change of segment slides.
    let restoreFrame1 = 0;
    let restoreFrame2 = 0;
    let resizeFrame = 0;
    let lastGeometry = "";
    const cancelRestore = () => {
      if (restoreFrame1) { cancelAnimationFrame(restoreFrame1); restoreFrame1 = 0; }
      if (restoreFrame2) { cancelAnimationFrame(restoreFrame2); restoreFrame2 = 0; }
    };
    const cancelResize = () => {
      if (resizeFrame) { cancelAnimationFrame(resizeFrame); resizeFrame = 0; }
    };
    const place = (animate: boolean) => {
      cancelResize();
      cancelRestore();
      const segment = group.querySelector<HTMLElement>("[data-selected]");
      pill.style.opacity = segment ? "1" : "0";
      if (!segment) {
        lastGeometry = "";
        return;
      }
      const left = segment.offsetLeft;
      const top = segment.offsetTop;
      const width = segment.offsetWidth;
      const height = segment.offsetHeight;
      const geometry = `${left},${top},${width},${height}`;
      if (geometry === lastGeometry) return;
      lastGeometry = geometry;
      if (!animate) pill.style.transition = "none";
      else if (pill.style.transition === "none") pill.style.transition = "";
      pill.style.transform = `translate(${left}px, ${top}px)`;
      pill.style.width = `${width}px`;
      pill.style.height = `${height}px`;
      if (!animate) {
        restoreFrame1 = requestAnimationFrame(() => {
          restoreFrame1 = 0;
          restoreFrame2 = requestAnimationFrame(() => {
            restoreFrame2 = 0;
            pill.style.transition = "";
          });
        });
      }
    };
    const schedulePlace = () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        place(false);
      });
    };
    place(false);
    const selection = new MutationObserver(() => place(true));
    selection.observe(group, { subtree: true, attributeFilter: ["data-selected"] });
    const size = new ResizeObserver(schedulePlace);
    size.observe(group);
    return () => { cancelResize(); cancelRestore(); selection.disconnect(); size.disconnect(); };
  }, []);
  return (
    <ToggleButtonGroup
      {...props}
      ref={groupRef}
      selectionMode="single"
      disallowEmptySelection
      className={composeRenderProps(className, (cls) => cx("relative inline-flex w-fit rounded-pill bg-fill p-[3px]", cls))}
    >
      {composeRenderProps(children, (child) => (
        <>
          <span ref={pillRef} aria-hidden="true" className="t-tabs-pill pointer-events-none absolute left-0 top-0 h-0 w-0 rounded-pill bg-content opacity-0 shadow-[0_1px_3px_rgba(15,17,21,.10)]" />
          {child}
        </>
      ))}
    </ToggleButtonGroup>
  );
}

export function Segment({ className, ...props }: ToggleButtonProps) {
  return (
    <ToggleButton
      {...props}
      className={composeRenderProps(className, (cls) => cx(
        "relative h-[26px] shrink-0 whitespace-nowrap rounded-pill px-3 text-[12.5px] font-medium leading-4 text-label-2 outline-none transition-colors duration-(--tabs-dur) ease-(--ease-smooth-out) motion-reduce:transition-none",
        "data-[hovered]:text-label data-[selected]:text-label",
        "data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring",
        cls,
      ))}
    />
  );
}
