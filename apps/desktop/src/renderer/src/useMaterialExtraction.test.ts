// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord } from "../../shared/contracts";

const ask = vi.fn(async () => ({ ok: true as const, sessionId: "s1" }));
const refreshMaterialExtraction = vi.fn<(id: string) => Promise<MaterialRecord>>();
const revertMaterialExtraction = vi.fn<(id: string) => Promise<MaterialRecord>>();

vi.mock("./agentStore", () => ({
  agentStore: { ask: (...args: unknown[]) => ask(...(args as [])) },
  useAgentRun: () => undefined,
  useAgentStatus: () => ({ status: { available: true, account: "me@example.com" }, statusError: undefined }),
}));
vi.mock("./api", () => ({
  read: {
    refreshMaterialExtraction: (id: string) => refreshMaterialExtraction(id),
    revertMaterialExtraction: (id: string) => revertMaterialExtraction(id),
  },
  isPreview: false,
}));

import { needsAgentExtraction, useMaterialExtraction } from "./useMaterialExtraction";

afterEach(() => {
  cleanup();
  ask.mockClear();
  refreshMaterialExtraction.mockReset();
  revertMaterialExtraction.mockReset();
});

let nextId = 0;
const stale = (overrides: Partial<MaterialRecord> = {}): MaterialRecord => ({
  id: (nextId++).toString(16).padStart(16, "0"),
  url: "https://this-week-in-rust.org/blog/2026/12/02/this-week-in-rust-680/",
  finalUrl: "https://this-week-in-rust.org/blog/2026/12/02/this-week-in-rust-680/",
  title: "this-week-in-rust.org",
  origin: "feed",
  capture: { byteLength: 39020, mediaType: "text/html" },
  quality: { completeness: "none", conformance: "recoverable", identityConfidence: "derived", safety: "degraded_plaintext", warnings: [] },
  problems: [],
  meta: {},
  ...overrides,
}) as unknown as MaterialRecord;

const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

describe("useMaterialExtraction", () => {
  it("re-extracts an archived message with no HTML capture only on request", async () => {
    const material = stale({ origin: "email", capture: undefined });
    const onMaterialSaved = vi.fn();
    const options = { material, panelSession: undefined, onRevealAgentPanel: vi.fn(), onMaterialSaved };
    const { result, rerender } = renderHook(
      (temporary) => useMaterialExtraction({ ...options, temporary }), { initialProps: true },
    );
    expect(result.current.onReextract).toBeUndefined();
    rerender(false);
    await flush();
    expect(result.current.onRebuild).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
    expect(refreshMaterialExtraction).not.toHaveBeenCalled();
    expect(revertMaterialExtraction).not.toHaveBeenCalled();
    revertMaterialExtraction.mockResolvedValue(material);
    await act(async () => { result.current.onReextract!(); });
    expect(revertMaterialExtraction).toHaveBeenCalledWith(material.id);
    expect(onMaterialSaved).toHaveBeenCalledWith(material);
  });

  it("can replace an invalid cache using the archived message", () => {
    const material = stale({ origin: "email", capture: undefined, reader: { schema: "content.document.v1", payload: "{" } });
    const { result } = renderHook(() => useMaterialExtraction({
      material, panelSession: undefined, onRevealAgentPanel: vi.fn(), onMaterialSaved: vi.fn(),
    }));
    expect(result.current.onReextract).toBeTypeOf("function");
    expect(result.current.onRebuild).toBeUndefined();
  });

  it("routes only uncontracted, degraded or provisional captures to the agent", () => {
    expect(needsAgentExtraction(stale())).toBe(true);
    const safe = stale().quality;
    expect(needsAgentExtraction(stale({ quality: { ...safe, safety: "safe" }, extraction: { origin: "platform_adapter", key: "this-week-in-rust" } }))).toBe(false);
    expect(needsAgentExtraction(stale({ quality: { ...safe, safety: "safe" }, extraction: { origin: "learned_recipe", provisional: true } }))).toBe(true);
    expect(needsAgentExtraction(stale({ capture: undefined }))).toBe(false);
  });

  it("re-runs the deterministic pipeline first and skips the agent when a built-in contract now matches", async () => {
    const material = stale();
    const refreshed = { ...material, title: "This Week in Rust 680", quality: { ...material.quality, safety: "safe" }, extraction: { origin: "platform_adapter", key: "this-week-in-rust" } } as MaterialRecord;
    refreshMaterialExtraction.mockResolvedValue(refreshed);
    const onMaterialSaved = vi.fn();
    renderHook(() => useMaterialExtraction({ material, panelSession: undefined, onRevealAgentPanel: vi.fn(), onMaterialSaved }));
    await flush();
    expect(refreshMaterialExtraction).toHaveBeenCalledWith(material.id);
    expect(onMaterialSaved).toHaveBeenCalledWith(refreshed);
    expect(ask).not.toHaveBeenCalled();
  });

  it("falls through to one background agent pass when the refreshed record still has no contract", async () => {
    const material = stale();
    refreshMaterialExtraction.mockResolvedValue(material);
    const onMaterialSaved = vi.fn();
    renderHook(() => useMaterialExtraction({ material, panelSession: undefined, onRevealAgentPanel: vi.fn(), onMaterialSaved }));
    await flush();
    expect(onMaterialSaved).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ task: "rebuild", context: { kind: "material", materialId: material.id } }));
  });
});
