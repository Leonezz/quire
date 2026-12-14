// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TagPicker } from "./TagPicker";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("TagPicker", () => {
  it("shows full, indeterminate, and unchecked states across selected materials", () => {
    const onToggle = vi.fn();
    render(
      <TagPicker
        materialTags={[["rust", "gpui"], ["rust"]]}
        knownTags={[{ tag: "rust", count: 5 }, { tag: "gpui", count: 2 }, { tag: "ai", count: 1 }]}
        onToggle={onToggle}
      />,
    );

    const rust = screen.getByRole("checkbox", { name: /rust/i }) as HTMLInputElement;
    const gpui = screen.getByRole("checkbox", { name: /gpui/i }) as HTMLInputElement;
    const ai = screen.getByRole("checkbox", { name: /ai/i }) as HTMLInputElement;

    expect(rust.checked).toBe(true);
    expect(rust.indeterminate).toBe(false);
    expect(gpui.indeterminate).toBe(true);
    expect(ai.checked).toBe(false);

    // Clicking an indeterminate tag applies it to all selected materials (present = true)
    fireEvent.click(gpui);
    expect(onToggle).toHaveBeenCalledWith("gpui", true);

    // Clicking a fully selected tag removes it (present = false)
    fireEvent.click(rust);
    expect(onToggle).toHaveBeenCalledWith("rust", false);
  });

  it("filters tags and creates a new tag with Enter or the Create button", async () => {
    const onToggle = vi.fn(async () => true);
    render(
      <TagPicker
        materialTags={[["rust"]]}
        knownTags={[{ tag: "rust", count: 3 }]}
        onToggle={onToggle}
      />,
    );

    const input = screen.getByRole("textbox", { name: "Filter or create tag" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "systems" } });

    expect(screen.queryByRole("checkbox", { name: /rust/i })).toBeNull();
    expect(screen.getByRole("button", { name: /Create “systems”/ })).toBeTruthy();

    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(onToggle).toHaveBeenCalledWith("systems", true);
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "compiler" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Create “compiler”/ }));
    });
    expect(onToggle).toHaveBeenCalledWith("compiler", true);
    expect(input.value).toBe("");
  });

  it("renders inline errors and preserves the draft when creation fails", async () => {
    const onToggle = vi.fn(async () => false);
    render(
      <TagPicker
        materialTags={[[]]}
        knownTags={[]}
        onToggle={onToggle}
        error="Tag update failed."
      />,
    );

    expect(screen.getByRole("alert").textContent).toBe("Tag update failed.");
    const input = screen.getByRole("textbox", { name: "Filter or create tag" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "retry-tag" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(input.value).toBe("retry-tag");
  });
});
