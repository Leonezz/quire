import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { useState } from "react";
import { ChoiceCard, ChoiceCardGroup } from "../primitives/ChoiceCards";

const meta = { title: "Primitives/ChoiceCards", parameters: { layout: "padded" } } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const fonts = [
  { id: "sans", name: "SF Pro", note: "Clean UI sans", cls: "font-sans" },
  { id: "serif", name: "New York", note: "Bookish serif", cls: "font-serif" },
  { id: "mono", name: "Mono", note: "Technical mono", cls: "font-mono" },
] as const;

const onChange = fn();

function Frame() {
  const [font, setFont] = useState<string>("sans");
  return (
    <div className="grid w-[460px] gap-3">
      <ChoiceCardGroup
        aria-label="Typeface"
        className="grid-cols-3 gap-2.5"
        selectedKeys={[font]}
        onSelectionChange={(keys) => {
          const next = [...keys][0];
          if (typeof next === "string") {
            onChange(next);
            setFont(next);
          }
        }}
      >
        {fonts.map((entry) => (
          <ChoiceCard key={entry.id} id={entry.id} aria-label={entry.name} className="gap-1.5 px-3.5 py-3">
            <b className={`text-[22px] font-medium leading-7 text-label ${entry.cls}`}>Aa</b>
            <span className={`text-[13px] font-semibold leading-[17px] ${font === entry.id ? "text-accent-text" : "text-label"}`}>
              {entry.name}
            </span>
            <small className="text-[11.5px] leading-[15px] text-label-3">{entry.note}</small>
          </ChoiceCard>
        ))}
      </ChoiceCardGroup>
      <p className="text-[12.5px] text-label-2">Active: {font}</p>
    </div>
  );
}

export const SingleSelection: Story = {
  render: () => <Frame />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const group = canvas.getByRole("radiogroup", { name: "Typeface" });
    const cards = within(group).getAllByRole("radio");
    await expect(cards).toHaveLength(3);
    await expect(cards[0]).toHaveAttribute("aria-checked", "true");

    await userEvent.click(cards[1]!);
    await expect(onChange).toHaveBeenLastCalledWith("serif");
    await expect(cards[1]).toHaveAttribute("aria-checked", "true");

    cards[1]!.focus();
    await userEvent.keyboard("{ArrowRight} ");
    await expect(cards[2]).toHaveAttribute("aria-checked", "true");
    await expect(canvas.getByText("Active: mono")).toBeInTheDocument();
  },
};
