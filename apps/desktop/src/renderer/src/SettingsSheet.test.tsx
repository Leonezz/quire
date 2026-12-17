// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RenderingFeedback, Settings, SettingsPatch } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { agentStore } from "./agentStore";
import { FEEDBACK_EMPTY_MESSAGE } from "./FeedbackSection";
import { SettingsSheet } from "./SettingsSheet";
import { REPORT_SHORTCUT } from "./keyboardMap";

const base: Settings = { syncIntervalMinutes: 30, keepCapture: true, codexPath: "", agentModel: "", agentReasoningEffort: "", dataDirectory: "/data", checkUpdatesAutomatically: false };

function engine(initial: Settings) {
  let current = initial;
  const updateSettings = vi.fn(async (patch: SettingsPatch) => {
    current = { ...current, ...patch };
    return current;
  });
  api.read = mockRead({
    getSettings: vi.fn(async () => current), updateSettings,
    storageUsage: vi.fn(async () => ({ materials: 0, images: 0, figures: 0, database: 0 })),
    agentStatus: vi.fn(async () => ({ available: false, reason: "Codex is not installed.", running: 0 })),
    getUpdateState: vi.fn(async () => ({ phase: "idle" as const, current: "0.1.0" })),
    feedbackList: vi.fn(async () => []),
  });
  return { updateSettings };
}

async function mount(initial: Settings) {
  const handles = engine(initial);
  render(<SettingsSheet open onClose={() => undefined} section="agent" onOpenLink={() => undefined} />);
  await act(flush);
  return handles;
}

afterEach(() => { cleanup(); agentStore.stop(); vi.restoreAllMocks(); });

describe("SettingsSheet › Agent › status", () => {
  it("reads the agent's status again after the Codex path is saved, so the line flips without reopening", async () => {
    const { updateSettings } = await mount(base);
    expect(screen.getByText("Codex is not installed.")).toBeTruthy();
    api.read.agentStatus = vi.fn(async () => ({ available: true, running: 0, version: "0.9", account: "me@example.org" }));
    const field = screen.getByLabelText("Codex path") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "/opt/codex/bin/codex" } });
    await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); await flush(); });
    expect(updateSettings).toHaveBeenCalledWith({ codexPath: "/opt/codex/bin/codex" });
    expect(api.read.agentStatus).toHaveBeenCalled();
    expect(screen.getByText("Codex 0.9 · me@example.org")).toBeTruthy();
    expect(agentStore.getState().status?.available).toBe(true);
  });

  it("follows the bridge's own change notice while open", async () => {
    let notify: (() => void) | undefined;
    api.read = mockRead({
      getSettings: vi.fn(async () => base), updateSettings: vi.fn(async () => base),
      agentStatus: vi.fn(async () => ({ available: false, reason: "Codex is not installed.", running: 0 })),
      getUpdateState: vi.fn(async () => ({ phase: "idle" as const, current: "0.1.0" })),
      listAgentRuns: vi.fn(async () => []),
      onAgentStatusChanged: (listener: () => void) => { notify = listener; return () => { notify = undefined; }; },
    } as Partial<ReturnType<typeof mockRead>>);
    await act(() => agentStore.start());
    render(<SettingsSheet open onClose={() => undefined} section="agent" onOpenLink={() => undefined} />);
    await act(flush);
    expect(screen.getByText("Codex is not installed.")).toBeTruthy();
    api.read.agentStatus = vi.fn(async () => ({ available: true, running: 0, version: "0.9" }));
    await act(async () => { notify?.(); await flush(); });
    expect(screen.getByText("Codex 0.9")).toBeTruthy();
  });
});

describe("SettingsSheet › Agent › sign-in", () => {
  it("offers Sign in and says why when Codex runs but no account is signed in", async () => {
    engine(base);
    api.read.agentStatus = vi.fn(async () => ({ available: true, version: "0.157.0", running: 0, reason: "Sign in to ChatGPT to use the agent." }));
    render(<SettingsSheet open onClose={() => undefined} section="agent" onOpenLink={() => undefined} />);
    await act(flush);
    expect(screen.getByText("Codex 0.157.0 · Sign in to ChatGPT to use the agent.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });
});

describe("SettingsSheet › Storage", () => {
  const MB = 1024 * 1024;
  const usagePairs = () => [...screen.getByLabelText("Storage used").querySelectorAll("dt")].map((term) => `${term.textContent} ${term.nextElementSibling?.textContent}`);

  it("shows what the data directory holds by part and in total, measured each time the sheet opens", async () => {
    engine(base);
    api.read.storageUsage = vi.fn(async () => ({ materials: 19 * MB, images: 51.5 * MB, figures: 5_662_310, database: 300 * 1024 }));
    const { rerender } = render(<SettingsSheet open onClose={() => undefined} section="storage" onOpenLink={() => undefined} />);
    await act(flush);
    expect(usagePairs()).toEqual(["Materials 19.0 MB", "Images 51.5 MB", "Figures 5.4 MB", "Database 300 KB", "Total 76.2 MB"]);
    expect(api.read.storageUsage).toHaveBeenCalledTimes(1);

    api.read.storageUsage = vi.fn(async () => ({ materials: 19 * MB, images: 2 * MB, figures: 0, database: 300 * 1024 }));
    rerender(<SettingsSheet open={false} onClose={() => undefined} section="storage" onOpenLink={() => undefined} />);
    rerender(<SettingsSheet open onClose={() => undefined} section="storage" onOpenLink={() => undefined} />);
    await act(flush);
    expect(api.read.storageUsage).toHaveBeenCalledTimes(1);
    expect(usagePairs()).toEqual(["Materials 19.0 MB", "Images 2.0 MB", "Figures 0 B", "Database 300 KB", "Total 21.3 MB"]);
  });

  it("says why the storage could not be measured", async () => {
    engine(base);
    api.read.storageUsage = vi.fn(async () => { throw new Error("EACCES: permission denied, scandir '/data/images'"); });
    render(<SettingsSheet open onClose={() => undefined} section="storage" onOpenLink={() => undefined} />);
    await act(flush);
    const storage = document.getElementById("settings-storage")!;
    expect(within(storage).getByRole("alert").textContent).toBe("EACCES: permission denied, scandir '/data/images'");
    expect(screen.queryByLabelText("Storage used")).toBeNull();
  });
});

describe("SettingsSheet › Feedback", () => {
  const quality: RenderingFeedback["quality"] = { completeness: "declared_full", conformance: "recoverable", identityConfidence: "strong", safety: "safe", warnings: [] };
  const report = (id: string, createdAt: string, extra: Partial<RenderingFeedback> = {}): RenderingFeedback => ({
    id, createdAt, materialId: "m1", url: "https://example.org/post", title: `Post ${id}`, view: "web", kinds: ["tables", "images"], note: "",
    app: { version: "0.1.0", platform: "darwin", normalize: "0.1" }, quality, problems: [], capture: { included: true, byteLength: 10, mediaType: "text/html" }, bundleDir: `/data/feedback/${id}`, ...extra,
  });
  const older = report("old", "2026-09-20T09:00:00.000Z");
  const newer = report("new", "2026-09-22T09:00:00.000Z", { issueUrl: "https://github.com/Leonezz/quire/issues/7" });

  it("lists the reports newest first with their kinds and the filed mark, and opens the filed issue through the link opener", async () => {
    engine(base);
    api.read.feedbackList = vi.fn(async () => [older, newer]);
    api.read.feedbackOpenIssue = vi.fn(async () => undefined);
    const onOpenLink = vi.fn();
    render(<SettingsSheet open onClose={() => undefined} section="feedback" onOpenLink={onOpenLink} />);
    await act(flush);
    const list = screen.getByRole("list", { name: "Rendering reports" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => within(row).getByText(/^Post /).textContent)).toEqual(["Post new", "Post old"]);
    expect(within(rows[0]!).getByText("Issue filed")).toBeTruthy();
    expect(within(rows[0]!).getByText("Tables mangled")).toBeTruthy();
    expect(within(rows[0]!).getByText("Figures missing or wrong")).toBeTruthy();
    expect(within(rows[1]!).queryByText("Issue filed")).toBeNull();
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Open filed issue" }));
    expect(onOpenLink).toHaveBeenCalledWith("https://github.com/Leonezz/quire/issues/7");
    await act(async () => { fireEvent.click(within(rows[1]!).getByRole("button", { name: "Open issue" })); await flush(); });
    expect(api.read.feedbackOpenIssue).toHaveBeenCalledWith("old");
  });

  it("shows the empty state, and follows the bridge's change notice", async () => {
    engine(base);
    let notify: (() => void) | undefined;
    api.read.onFeedbackChanged = (listener: () => void) => { notify = listener; return () => { notify = undefined; }; };
    render(<SettingsSheet open onClose={() => undefined} section="feedback" onOpenLink={() => undefined} />);
    await act(flush);
    expect(screen.getByText(FEEDBACK_EMPTY_MESSAGE)).toBeTruthy();
    api.read.feedbackList = vi.fn(async () => [older]);
    await act(async () => { notify?.(); await flush(); });
    expect(screen.getByText("Post old")).toBeTruthy();
  });

  it("deletes a report after confirming, and shows a refusal inside the confirm sheet", async () => {
    engine(base);
    api.read.feedbackList = vi.fn(async () => [older, newer]);
    api.read.feedbackDelete = vi.fn(async () => { throw new Error("EPERM: operation not permitted"); });
    render(<SettingsSheet open onClose={() => undefined} section="feedback" onOpenLink={() => undefined} />);
    await act(flush);
    const rows = within(screen.getByRole("list", { name: "Rendering reports" })).getAllByRole("listitem");
    fireEvent.click(within(rows[1]!).getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete this report?" });
    expect(confirm.textContent).toContain("Post old");
    await act(async () => { fireEvent.click(within(confirm).getByRole("button", { name: "Delete" })); await flush(); });
    expect(within(confirm).getByRole("alert").textContent).toBe("EPERM: operation not permitted");
    api.read.feedbackDelete = vi.fn(async () => undefined);
    await act(async () => { fireEvent.click(within(confirm).getByRole("button", { name: "Delete" })); await flush(); });
    expect(api.read.feedbackDelete).toHaveBeenCalledWith("old");
    expect(screen.queryByRole("dialog", { name: "Delete this report?" })).toBeNull();
    expect(screen.queryByText("Post old")).toBeNull();
    expect(screen.getByText("Post new")).toBeTruthy();
  });

  it("shows a packaged report's zip size and shows the zip through the bridge", async () => {
    engine(base);
    const zipped = report("zip", "2026-10-13T09:00:00.000Z", { package: { zipPath: "/data/feedback/zip/quire-report-post-zip.zip", zipBytes: 3_565_158, screenshots: [], issueOpened: true, revealed: true, copiedToClipboard: true, warnings: [] } });
    api.read.feedbackList = vi.fn(async () => [zipped, older]);
    api.read.feedbackReveal = vi.fn(async () => undefined);
    render(<SettingsSheet open onClose={() => undefined} section="feedback" onOpenLink={() => undefined} />);
    await act(flush);
    const [zipRow, bundleRow] = within(screen.getByRole("list", { name: "Rendering reports" })).getAllByRole("listitem");
    expect(zipRow!.textContent).toContain("zip 3.4 MB");
    expect(within(bundleRow!).queryByText(/zip/)).toBeNull();
    expect(within(bundleRow!).getByRole("button", { name: "Reveal bundle" })).toBeTruthy();
    await act(async () => { fireEvent.click(within(zipRow!).getByRole("button", { name: "Show zip" })); await flush(); });
    expect(api.read.feedbackReveal).toHaveBeenCalledWith("zip");
  });

  it("shows a failed load as an alert", async () => {
    engine(base);
    api.read.feedbackList = vi.fn(async () => { throw new Error("feedback.db is locked"); });
    render(<SettingsSheet open onClose={() => undefined} section="feedback" onOpenLink={() => undefined} />);
    await act(flush);
    expect(screen.getByRole("alert").textContent).toBe("feedback.db is locked");
  });
});

describe("SettingsSheet › Sources › YouTube account", () => {
  it("signs in to YouTube and disconnects cleanly from Settings › Sources", async () => {
    engine(base);
    api.read.signInYoutube = vi.fn(async () => ({ ...base, youtubeConnected: true }));
    api.read.signOutYoutube = vi.fn(async () => ({ ...base, youtubeConnected: false }));

    render(<SettingsSheet open onClose={() => undefined} section="sources" onOpenLink={() => undefined} />);
    await act(flush);

    expect(screen.getByText("Not signed in")).toBeTruthy();
    const signInBtn = screen.getByRole("button", { name: "Sign in to YouTube…" });
    await act(async () => {
      fireEvent.click(signInBtn);
      await flush();
    });
    expect(api.read.signInYoutube).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Signed in")).toBeTruthy();

    const disconnectBtn = screen.getByRole("button", { name: "Disconnect" });
    await act(async () => {
      fireEvent.click(disconnectBtn);
      await flush();
    });
    expect(api.read.signOutYoutube).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Not signed in")).toBeTruthy();
  });
});

describe("SettingsSheet › Keyboard", () => {
  it("lists the report shortcut with the reader's keys and filters live by query", async () => {
    engine(base);
    render(<SettingsSheet open onClose={() => undefined} section="keyboard" onOpenLink={() => undefined} />);
    await act(flush);
    const reader = screen.getAllByRole("table").find((table) => table.querySelector("caption")?.textContent === "Reader")!;
    const row = within(reader).getAllByRole("row").find((entry) => entry.textContent?.startsWith(REPORT_SHORTCUT));
    expect(REPORT_SHORTCUT).toBe("⌥⌘R");
    expect(row?.textContent).toContain("Report a rendering problem");

    const filter = screen.getByLabelText("Filter shortcuts");
    fireEvent.change(filter, { target: { value: "rendering problem" } });
    expect(screen.getAllByRole("table")).toHaveLength(1);
    expect(screen.getByText(/Report a rendering problem/)).toBeTruthy();

    fireEvent.change(filter, { target: { value: "nonexistent-shortcut-xyz" } });
    expect(screen.queryAllByRole("table")).toHaveLength(0);
    expect(screen.getByText(/No shortcuts match/)).toBeTruthy();
  });
});

describe("SettingsSheet › two-pane navigation", () => {
  it("defaults to Reading with live specimen and switches panes from the left sidebar", async () => {
    engine(base);
    render(<SettingsSheet open onClose={() => undefined} onOpenLink={() => undefined} />);
    await act(flush);

    expect(screen.getByText("On the Craft of Close Reading")).toBeTruthy();
    const nav = screen.getByRole("listbox", { name: "Settings sections" });
    expect(within(nav).getByRole("option", { name: "Reading" }).getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      fireEvent.click(within(nav).getByRole("option", { name: "Agent" }));
      await flush();
    });
    expect(within(nav).getByRole("option", { name: "Agent" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Codex is not installed.")).toBeTruthy();
    expect(screen.queryByText("On the Craft of Close Reading")).toBeNull();
  });
});
