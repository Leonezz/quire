// @vitest-environment jsdom
import { createRef } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentComposer, type AgentComposerProps } from "./AgentComposer";

function renderComposer(overrides: Partial<AgentComposerProps> = {}) {
  const props: AgentComposerProps = {
    status: { available: true, running: 0, account: "8rw6xy45fb@privaterelay.appleid.com" },
    statusError: undefined,
    authRequired: false,
    running: false,
    placeholder: "Ask about This Week in Rust 674…",
    armedTask: "ask",
    onArmedTaskChange: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onLogin: vi.fn(async () => undefined),
    composerRef: createRef(),
    models: [
      {
        id: "gpt-6.1-sol",
        model: "gpt-6.1-sol",
        displayName: "GPT-6.1 Sol",
        description: "",
        isDefault: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultReasoningEffort: "low",
      },
      {
        id: "gpt-6-luna",
        model: "gpt-6-luna",
        displayName: "GPT-6 Luna",
        description: "",
        isDefault: false,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultReasoningEffort: "medium",
      },
    ],
    model: "",
    onModelChange: vi.fn(),
    effort: "ultra",
    onEffortChange: vi.fn(),
    sandboxMode: "readOnly",
    onSandboxModeChange: vi.fn(),
    ...overrides,
  };
  render(<AgentComposer {...props} />);
  return props;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("AgentComposer", () => {
  it("submits on Enter, preserves Shift+Enter, and omits account email clutter", () => {
    const props = renderComposer();
    const field = screen.getByRole("textbox", { name: "Ask the agent" }) as HTMLTextAreaElement;
    const send = screen.getByRole("button", { name: "Send (↵)" });

    expect(send.hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText(/privaterelay\.appleid\.com/)).toBeNull();

    fireEvent.change(field, { target: { value: "Summarise the main points" } });
    expect(send.hasAttribute("disabled")).toBe(false);

    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(props.onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(field, { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith("ask", "Summarise the main points", undefined);
    expect(field.value).toBe("");
  });

  it("clears an armed task with Escape, Backspace on empty input, or the pill button", () => {
    const onArmedTaskChange = vi.fn();
    renderComposer({ armedTask: "related", onArmedTaskChange });
    const field = screen.getByRole("textbox", { name: "Ask the agent" });

    fireEvent.keyDown(field, { key: "Backspace" });
    expect(onArmedTaskChange).toHaveBeenCalledWith("ask");

    onArmedTaskChange.mockClear();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(onArmedTaskChange).toHaveBeenCalledWith("ask");

    onArmedTaskChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Find related — press to clear" }));
    expect(onArmedTaskChange).toHaveBeenCalledWith("ask");
  });

  it("shows the Stop button and disables input while answering", () => {
    const onStop = vi.fn();
    renderComposer({ running: true, onStop });
    const field = screen.getByRole("textbox", { name: "Ask the agent" }) as HTMLTextAreaElement;
    expect(field.disabled).toBe(true);
    expect(field.placeholder).toBe("Still answering…");

    const stop = screen.getByRole("button", { name: "Stop (⌘.)" });
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("renders Codex-style unified model + dynamic effort slider popover and permissions picker", () => {
    const props = renderComposer();
    expect(screen.getByRole("button", { name: "Attach image or file" })).toBeTruthy();
    const trigger = screen.getByRole("button", { name: "Model & thinking effort: GPT-6.1 Sol Ultra" });
    expect(trigger).toBeTruthy();
    expect(screen.getByRole("button", { name: "Permissions: Read-only" })).toBeTruthy();

    fireEvent.click(trigger);
    const slider = screen.getByRole("slider", { name: "Thinking effort" });
    expect(slider.getAttribute("aria-valuemax")).toBe("5");
    expect(slider.getAttribute("aria-valuenow")).toBe("5");

    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(props.onEffortChange).toHaveBeenCalledWith("max");

    fireEvent.click(screen.getByRole("button", { name: "Choose model (GPT-6.1 Sol)" }));
    const listbox = screen.getByRole("listbox", { name: "Model" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Default (GPT-6.1 Sol)" }));
    const lunaOption = screen.getByRole("option", { name: "GPT-6 Luna" });
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(document.activeElement).toBe(lunaOption);
    fireEvent.click(lunaOption);
    expect(props.onModelChange).toHaveBeenCalledWith("gpt-6-luna");
    // GPT-6 Luna does not support "ultra", so switching to it resets effort to model default.
    expect(props.onEffortChange).toHaveBeenCalledWith("");
  });

  it("attaches files, enables Send without text, and forwards base64 attachments", async () => {
    const props = renderComposer();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["hello world"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => new TextEncoder().encode("hello world").buffer });

    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText("notes.txt")).toBeTruthy());

    const send = screen.getByRole("button", { name: "Send (↵)" });
    expect(send.hasAttribute("disabled")).toBe(false);
    fireEvent.click(send);

    expect(props.onSend).toHaveBeenCalledWith("ask", "", [
      { name: "notes.txt", mediaType: "text/plain", dataBase64: btoa("hello world") },
    ]);
  });
});
