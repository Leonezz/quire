// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateState } from "../../shared/contracts";
import { NewerSchemaRecovery, parseNewerSchemaQuery } from "./NewerSchemaRecovery";
import { flush } from "./testApi";
import { createUpdateStore, type UpdateStoreApi } from "./updateStore";

const CURRENT = "0.2.0-alpha.8";
const LATEST = "0.2.0-alpha.9";

const available = (
  extra: Partial<Extract<UpdateState, { phase: "available" }>> = {},
): UpdateState => ({
  phase: "available",
  current: CURRENT,
  latest: LATEST,
  url: `https://github.com/Leonezz/quire/releases/tag/v${LATEST}`,
  canInstall: true,
  downloadUrl: `https://github.com/Leonezz/quire/releases/download/v${LATEST}/Quire-${LATEST}-arm64.dmg`,
  checkedAt: "2026-12-06T07:00:00.000Z",
  ...extra,
});

function harness(overrides: Partial<UpdateStoreApi> = {}) {
  const listeners = new Set<(state: UpdateState) => void>();
  const api: UpdateStoreApi = {
    getUpdateState: vi.fn(async (): Promise<UpdateState> => ({ phase: "idle", current: CURRENT })),
    checkForUpdates: vi.fn(async (): Promise<UpdateState> => available()),
    installUpdate: vi.fn(async () => undefined),
    downloadUpdate: vi.fn(async () => undefined),
    openDownloadedUpdate: vi.fn(async () => undefined),
    openReleasePage: vi.fn(async () => undefined),
    onUpdateState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...overrides,
  };
  const store = createUpdateStore(api);
  const emit = (next: UpdateState) =>
    act(() => {
      for (const listener of listeners) listener(next);
    });
  return { api, store, emit };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("parseNewerSchemaQuery", () => {
  it("parses valid newerSchema and supported query parameters", () => {
    expect(parseNewerSchemaQuery("?newerSchema=8&supported=7")).toEqual({
      found: 8,
      supported: 7,
    });
    expect(parseNewerSchemaQuery("")).toBeUndefined();
    expect(parseNewerSchemaQuery("?render=abc")).toBeUndefined();
    expect(parseNewerSchemaQuery("?newerSchema=0&supported=7")).toBeUndefined();
    expect(parseNewerSchemaQuery("?newerSchema=abc&supported=7")).toBeUndefined();
  });
});

describe("NewerSchemaRecovery", () => {
  it("automatically checks for updates on mount and runs in-place install and restart without opening a webpage", async () => {
    const { api, store, emit } = harness();
    const onQuit = vi.fn();

    render(<NewerSchemaRecovery found={8} supported={7} store={store} version={CURRENT} onQuit={onQuit} />);
    await act(flush);

    expect(api.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/format v8, which is newer than Quire 0\.2\.0-alpha\.8 supports \(up to v7\)/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain(`Quire v${LATEST} is ready to install and restart.`);

    const updateBtn = screen.getByRole("button", { name: `Update to v${LATEST} and restart` });
    await act(async () => {
      fireEvent.click(updateBtn);
      await flush();
    });

    expect(api.installUpdate).toHaveBeenCalledTimes(1);
    expect(api.openReleasePage).not.toHaveBeenCalled();

    emit({ phase: "downloading", current: CURRENT, latest: LATEST, percent: 42 });
    expect(screen.getByRole("status").textContent).toContain(`Downloading v${LATEST}… 42%`);
    expect((screen.getByRole("button", { name: "Updating…" }) as HTMLButtonElement).disabled).toBe(true);

    emit({ phase: "downloading", current: CURRENT, latest: LATEST, percent: 100 });
    expect(screen.getByRole("status").textContent).toContain(`Verifying and installing v${LATEST}…`);
    expect((screen.getByRole("button", { name: "Quit" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("queues auto-install when the user clicks Update and restart while the initial check is still in flight", async () => {
    let resolveCheck!: (state: UpdateState) => void;
    const { api, store, emit } = harness({
      getUpdateState: vi.fn(async (): Promise<UpdateState> => ({ phase: "checking", current: CURRENT })),
      checkForUpdates: vi.fn(
        () =>
          new Promise<UpdateState>((resolve) => {
            resolveCheck = resolve;
          }),
      ),
    });

    render(<NewerSchemaRecovery found={8} supported={7} store={store} version={CURRENT} />);
    await act(flush);

    expect(screen.getByRole("status").textContent).toContain("Checking for the latest release…");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Update and restart" }));
      await flush();
    });
    expect(screen.getByRole("button", { name: "Checking…" })).toBeTruthy();

    emit(available({ canInstall: true }));
    resolveCheck?.(available({ canInstall: true }));
    await act(flush);

    expect(api.installUpdate).toHaveBeenCalledTimes(1);
    expect(api.openReleasePage).not.toHaveBeenCalled();
  });

  it("falls back to in-app DMG download when running from a non-replaceable bundle, and exposes retry + releases link on network error", async () => {
    const { api, store, emit } = harness({
      checkForUpdates: vi.fn(async () => available({ canInstall: false })),
    });
    const onQuit = vi.fn();

    render(<NewerSchemaRecovery found={8} supported={7} store={store} version={CURRENT} onQuit={onQuit} />);
    await act(flush);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: `Download v${LATEST}` }));
      await flush();
    });
    expect(api.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(api.openReleasePage).not.toHaveBeenCalled();

    emit({ phase: "saved", current: CURRENT, latest: LATEST, path: "/Users/test/Downloads/Quire.dmg" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open installer" }));
      await flush();
    });
    expect(api.openDownloadedUpdate).toHaveBeenCalledTimes(1);

    emit({
      phase: "error",
      current: CURRENT,
      message: "Could not reach GitHub: connection reset",
      checkedAt: "2026-12-06T07:00:00.000Z",
    });
    expect(screen.getByRole("status").textContent).toContain("Could not reach GitHub: connection reset");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open releases ↗" }));
      await flush();
    });
    expect(api.openReleasePage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(onQuit).toHaveBeenCalledTimes(1);
  });
});
