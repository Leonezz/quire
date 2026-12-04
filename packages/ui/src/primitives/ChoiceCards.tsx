import { ToggleButton, ToggleButtonGroup, composeRenderProps, type ToggleButtonGroupProps, type ToggleButtonProps } from "react-aria-components";
import { cx } from "../cx";

/** Single-choice card group (e.g. Typeface specimen cards): ← / → navigate, Space / Enter select. */
export function ChoiceCardGroup({ className, ...props }: ToggleButtonGroupProps) {
  return (
    <ToggleButtonGroup
      {...props}
      selectionMode="single"
      disallowEmptySelection
      className={composeRenderProps(className, (cls) => cx("grid gap-2", cls))}
    />
  );
}

export function ChoiceCard({ className, ...props }: ToggleButtonProps) {
  return (
    <ToggleButton
      {...props}
      className={composeRenderProps(className, (cls) => cx(
        "group relative flex cursor-default select-none flex-col rounded-control border border-separator bg-content-2 text-left outline-none transition-[background-color,border-color,box-shadow,transform] duration-100",
        "data-[hovered]:bg-fill data-[pressed]:scale-[.99]",
        "data-[selected]:border-accent data-[selected]:bg-accent-soft data-[selected]:shadow-[inset_0_0_0_0.5px_var(--accent)]",
        "data-[focus-visible]:ring-[3px] data-[focus-visible]:ring-accent-ring data-[disabled]:opacity-45",
        cls,
      ))}
    />
  );
}
