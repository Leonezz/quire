// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentResult, MaterialSummary } from "../../shared/contracts";
import { deferred, flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { agentStore } from "./agentStore";
import { AgentPanel } from "./AgentPanel";
import { clearQuoteJumpReport, reportQuoteJump } from "./quoteJump";

/** A bridge that is available and empty, whose `agentAsk` the test settles by hand. */
function setup(agentAsk: () => Promise<AgentResult>) {
  api.read = mockRead({
    agentStatus: vi.fn(async () => ({ available: true, running: 0 })),
    listAgentRuns: vi.fn(async () => []),
    listAgentSessions: vi.fn(async () => []),
    getAgentSession: vi.fn(async () => undefined),
    listMaterials: vi.fn(async () => []),
    agentAsk: vi.fn(agentAsk),
  });
}

async function mountPanel() {
  await act(() => agentStore.start());
  render(<AgentPanel context={{ kind: "library" }} onOpenMaterial={() => undefined} onOpenLink={() => undefined} />);
  await act(flush);
}

afterEach(() => { cleanup(); agentStore.stop(); clearQuoteJumpReport(); vi.restoreAllMocks(); });

const articles: MaterialSummary[] = ["Concurrency Patterns", "Attention Is All You Need", "注意力机制"].map((title, i) => ({
  title, id: String(i + 1).repeat(16), kind: "webpage", origin: "web", url: "https://example.org/" + i, mediaType: "text/html",
  fetchedAt: `2026-09-${20 - i}T00:00:00.000Z`, byline: i === 1 ? "Vaswani" : "Lin", readingMinutes: 5,
  readyViews: ["web"], tags: i === 2 ? ["机器学习"] : [],
  quality: { completeness: "declared_full", conformance: "conformant", identityConfidence: "strong", safety: "safe", warnings: [] },
}));

describe("Library references in the agent", () => {
  it("ranks article titles first, keeps text around the caret and sends ordered IDs independently of the question", async () => {
    const pending = deferred<AgentResult>();
    setup(() => pending.promise);
    api.read.listMaterials = vi.fn(async () => articles);
    await mountPanel();
    const field = screen.getByRole("textbox", { name: "Ask the agent" }) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "比较@att异同", selectionStart: 6, selectionEnd: 6 } });
    expect(screen.getAllByRole("option")[0]!.textContent).toContain("Attention Is All You Need");
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("比较异同");
    expect(field.selectionStart).toBe(2);
    fireEvent.change(field, { target: { value: "比较异同 @机器学习" } });
    fireEvent.click(screen.getByRole("option", { name: /注意力机制/ }));
    expect(api.read.agentAsk).not.toHaveBeenCalled();
    const draft = field.value;
    fireEvent.keyDown(field, { key: "Enter" });
    expect(api.read.agentAsk).toHaveBeenCalledWith({ context: { kind: "library" }, task: "ask", text: "比较异同", referenceIds: [articles[1].id, articles[2].id] });
    expect(screen.getByRole("button", { name: "Open reference: 注意力机制" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Remove reference/ })).toBeNull();
    await act(async () => { pending.resolve({ ok: false, code: "TURN_FAILED", message: "Failed to start" }); await flush(); });
    expect(field.value).toBe(draft);
    expect(screen.getAllByRole("button", { name: /Remove reference:/ })).toHaveLength(2);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); await flush(); });
    expect(api.read.agentAsk).toHaveBeenLastCalledWith(expect.objectContaining({ referenceIds: [articles[1].id, articles[2].id] }));
    expect(api.read.agentAsk).toHaveBeenCalledTimes(2);
  });

  it("keeps the typed question and file on a quick action and allows removing a stale reference after refusal", async () => {
    setup(async () => ({ ok: false, code: "TURN_FAILED", message: "Article removed" }));
    api.read.listMaterials = vi.fn(async () => articles);
    await mountPanel();
    const field = screen.getByRole("textbox", { name: "Ask the agent" }) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "解释 @注意" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const file = new File(["idea"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => new TextEncoder().encode("idea").buffer });
    await act(async () => { fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } }); await flush(); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Synthesise" })); await flush(); });
    const question = { context: { kind: "library" }, text: "解释", task: "synthesis", attachments: [{ name: "notes.txt", mediaType: "text/plain", dataBase64: btoa("idea") }] };
    expect(api.read.agentAsk).toHaveBeenCalledWith({ ...question, referenceIds: [articles[2].id] });
    expect(field.value.trim()).toBe("解释");
    fireEvent.click(screen.getByRole("button", { name: "Remove reference: 注意力机制" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); await flush(); });
    expect(api.read.agentAsk).toHaveBeenLastCalledWith(question);
  });

  it("supports toolbar cancellation, multi-word search, navigation and removal without capturing email addresses", async () => {
    setup(async () => ({ ok: true, sessionId: "s1", turnId: "t1" }));
    api.read.listMaterials = vi.fn(async () => articles);
    await mountPanel();
    const field = screen.getByRole("textbox", { name: "Ask the agent" }) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "name@example.org" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reference a library article" }));
    expect(screen.getAllByRole("option")).toHaveLength(3);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(field.value).toBe("name@example.org");
    fireEvent.change(field, { target: { value: "@nothing" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByText("No matching articles")).toBeTruthy();
    expect(api.read.agentAsk).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "@vaswani example" } });
    fireEvent.keyDown(field, { key: "Tab" });
    fireEvent.change(field, { target: { value: "@" } });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Remove reference: 注意力机制" }));
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(screen.queryByRole("button", { name: /Remove reference/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Send (↵)" }).hasAttribute("disabled")).toBe(true);
  });

  it("adds recent items without sending, limits references to eight and summarises only on submit", async () => {
    const items = Array.from({ length: 9 }, (_, i) => ({ ...articles[0]!, id: String(i + 1).repeat(16), title: "Article " + i }));
    setup(async () => ({ ok: true, sessionId: "s1", turnId: "t1" }));
    api.read.listMaterials = vi.fn(async () => items);
    await act(() => agentStore.start());
    render(<AgentPanel wide context={{ kind: "library" }} onOpenMaterial={() => undefined} onOpenLink={() => undefined} />);
    await act(flush);
    const field = screen.getByRole("textbox", { name: "Ask the agent" });
    fireEvent.click(screen.getByRole("button", { name: "Reference: Article 0" }));
    for (let i = 1; i < 8; i++) {
      fireEvent.change(field, { target: { value: "@" } });
      fireEvent.keyDown(field, { key: "Enter" });
    }
    expect(screen.getAllByRole("button", { name: /Remove reference:/ })).toHaveLength(8);
    expect(screen.getByRole("button", { name: "Reference a library article" }).hasAttribute("disabled")).toBe(true);
    expect(api.read.agentAsk).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); await flush(); });
    expect(api.read.agentAsk).toHaveBeenCalledWith({
      context: { kind: "library" }, task: "summary", text: "", referenceIds: items.slice(0, 8).map((item) => item.id),
    });
    expect(screen.getByText("Summarise the referenced articles")).toBeTruthy();
  });

  it("keeps the reader context and excludes its article from additional references", async () => {
    setup(async () => ({ ok: true, sessionId: "s1", turnId: "t1" }));
    api.read.listMaterials = vi.fn(async () => articles);
    await act(() => agentStore.start());
    const context = { kind: "selection", materialId: articles[0].id, quote: "One passage", locator: "p1" } as const;
    render(<AgentPanel context={context} onOpenMaterial={() => undefined} onOpenLink={() => undefined} />);
    await act(flush);
    const field = screen.getByRole("textbox", { name: "Ask the agent" });
    fireEvent.change(field, { target: { value: "@" } });
    expect(screen.queryByRole("option", { name: /Concurrency/ })).toBeNull();
    fireEvent.keyDown(field, { key: "Enter" });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Verify" })); await flush(); });
    expect(api.read.agentAsk).toHaveBeenCalledWith(expect.objectContaining({ context, task: "verify", referenceIds: [articles[1].id] }));
  });
});

describe("AgentPanel", () => {
  it("reviews annotations on the current material only after the reader asks", async () => {
    setup(async () => ({ ok: true, sessionId: "notes", turnId: "t1" }));
    await act(() => agentStore.start());
    const context = { kind: "material", materialId: "526130b61f003c33" } as const;
    render(<AgentPanel context={context} subject="CSS" onOpenMaterial={() => undefined} onOpenLink={() => undefined} />);
    await act(flush);
    expect(api.read.agentAsk).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Review highlights" })); await flush(); });
    expect(api.read.agentAsk).toHaveBeenCalledWith(expect.objectContaining({
      context, task: "ask", text: expect.stringContaining("highlights and notes"),
    }));
  });
  it("shows why a sign-in failed next to Sign in, while Codex itself runs", async () => {
    const timedOut = "The sign-in did not complete within three minutes. Finish it in the browser and try again.";
    setup(async () => ({ ok: true, sessionId: "s1", turnId: "t1" }));
    api.read.agentStatus = vi.fn(async () => ({ available: true, version: "0.157.0", running: 0, reason: "Sign in to ChatGPT to use the agent." }));
    api.read.agentLogin = vi.fn(async () => ({ available: true, version: "0.157.0", running: 0, reason: timedOut }));
    await mountPanel();
    expect(screen.getByText("Sign in to ChatGPT to use the agent.")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" })); await flush(); });
    expect(api.read.agentLogin).toHaveBeenCalled();
    expect(screen.getByText(timedOut)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in to Codex" })).toBeTruthy();
  });

  it("says quietly when a citation's quoted passage was not found, until the next citation is pressed", async () => {
    setup(async () => ({ ok: true, sessionId: "s1", turnId: "t1" }));
    await mountPanel();
    expect(screen.queryByRole("status")).toBeNull();
    act(() => reportQuoteJump({ materialId: "526130b61f003c33", quote: "a passage that is not there", found: false }));
    expect(screen.getByRole("status").textContent).toBe("Opened; the quoted passage was not found");
    act(() => reportQuoteJump({ materialId: "526130b61f003c33", quote: "a passage that is there", found: true }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the question and Thinking… in the same commit as the quick action, before the bridge answers", async () => {
    const asked = deferred<AgentResult>();
    setup(() => asked.promise);
    await mountPanel();
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Brief recent" })); });
    // Asserted before the promise resolves.
    expect(screen.getByText("Summarise the library")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Thinking" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop (⌘.)" })).toBeTruthy();
    expect(api.read.agentAsk).toHaveBeenCalledTimes(1);
    await act(async () => { asked.resolve({ ok: true, sessionId: "s1", turnId: "t1" }); await flush(); });
    expect(screen.getByText("Summarise the library")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Thinking" })).toBeNull();
    expect(screen.getByRole("status", { name: "Answering" })).toBeTruthy();
  });

  it("clears the composer as soon as Send is pressed, and drops the bubble when the bridge refuses", async () => {
    const asked = deferred<AgentResult>();
    setup(() => asked.promise);
    await mountPanel();
    const field = screen.getByRole("textbox", { name: "Ask the agent" }) as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "why?" } });
    act(() => { fireEvent.keyDown(field, { key: "Enter" }); });
    expect(field.value).toBe("");
    expect(screen.getByText("why?")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Thinking" })).toBeTruthy();
    await act(async () => { asked.resolve({ ok: false, code: "TURN_RUNNING", message: "busy" }); await flush(); });
    expect(screen.queryByText("why?")).toBeNull();
    expect(screen.queryByRole("status", { name: "Thinking" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Still answering");
  });
});
