// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus, AddressesResponse } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: false }));

import { ACCOUNT_PITCH, AccountSection } from "./AccountSection";
import { SidebarAccount } from "./SidebarAccount";

const limits = { activeAddresses: 5, creationsPer30Days: 10, primaryRotationDays: 30, hourlyMessagesPerAddress: 200, maxMessageBytes: 10_485_760, storageBytes: 524_288_000 };

const signedInStatus: AccountStatus = {
  signedIn: true,
  signingIn: false,
  deviceId: "d1",
  user: { id: "u1", githubLogin: "Leonezz", email: "me@example.com", plan: "free", createdAt: "2026-12-04T00:00:00Z", mailEnabled: true },
};

const emptyMail: AddressesResponse = {
  addresses: [],
  limits,
  usage: { active: 0, createdLast30Days: 0, storageBytes: 0 },
  acceptOnlyRegisteredAliases: false,
};

const withPrimary: AddressesResponse = {
  addresses: [{ id: "p1", kind: "primary", address: "quiet-brook.7hsakq@quire.zhuwenq.cc", label: null, createdAt: "2026-12-04T00:00:00Z", disabledAt: null, retiresAt: null }],
  limits,
  usage: { active: 1, createdLast30Days: 1, storageBytes: 0 },
  acceptOnlyRegisteredAliases: false,
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("AccountSection", () => {
  it("shows the pitch signed out, starts browser sign-in, and follows onAccountChanged", async () => {
    let notify: ((s: AccountStatus) => void) | undefined;
    const accountSignIn = vi.fn(async () => undefined);
    api.read = mockRead({
      accountStatus: vi.fn(async () => ({ signedIn: false, signingIn: false })),
      accountSignIn,
      accountRefresh: vi.fn(async () => signedInStatus),
      mailAddresses: vi.fn(async () => emptyMail),
      accountDevices: vi.fn(async () => ({ devices: [] })),
      onAccountChanged: (listener) => { notify = listener; return () => { notify = undefined; }; },
    });

    render(<AccountSection />);
    await act(flush);
    expect(screen.getByText(ACCOUNT_PITCH)).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" })); await flush(); });
    expect(accountSignIn).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Finish signing in in your browser…")).toBeTruthy();

    await act(async () => { notify?.(signedInStatus); await flush(); });
    expect(screen.getByText("Leonezz")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Get a newsletter address" })).toBeTruthy();
  });

  it("enables mail, adds an alias, surfaces server JSON errors, and checks mail", async () => {
    const mailEnable = vi.fn(async () => withPrimary);
    const mailCreateAlias = vi.fn(async (tag: string) => {
      if (tag === "over") throw new Error(JSON.stringify({ code: "ADDRESS_LIMIT", message: "You have reached the address limit." }));
      return {
        ...withPrimary,
        addresses: [
          ...withPrimary.addresses,
          { id: "a1", kind: "alias" as const, address: `quiet-brook.7hsakq+${tag}@quire.zhuwenq.cc`, label: null, createdAt: "2026-12-04T00:00:00Z", disabledAt: null, retiresAt: null },
        ],
        usage: { active: 2, createdLast30Days: 2, storageBytes: 0 },
      };
    });
    const mailSyncNow = vi.fn(async () => ({ skipped: false, fetched: 2, added: 2, failed: 0 }));
    api.read = mockRead({
      accountStatus: vi.fn(async () => signedInStatus),
      accountRefresh: vi.fn(async () => signedInStatus),
      mailAddresses: vi.fn(async () => emptyMail),
      mailEnable,
      mailCreateAlias,
      mailSyncNow,
      accountDevices: vi.fn(async () => ({
        devices: [
          { id: "d1", name: "This Mac", platform: "macos", appVersion: "0.2.0", createdAt: "2026-12-04T00:00:00Z", lastSeenAt: "2026-12-04T00:00:00Z", current: true },
          { id: "d2", name: "Office Mac", platform: "macos", appVersion: "0.2.0", createdAt: "2026-12-04T00:00:00Z", lastSeenAt: "2026-12-04T00:00:00Z", current: false },
        ],
      })),
    });

    render(<AccountSection />);
    await act(flush);

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Get a newsletter address" })); await flush(); });
    expect(mailEnable).toHaveBeenCalledTimes(1);
    expect(screen.getByText("quiet-brook.7hsakq@quire.zhuwenq.cc")).toBeTruthy();
    expect(screen.getByText("Office Mac")).toBeTruthy();

    const field = screen.getByLabelText("New alias") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "over" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add alias" })); await flush(); });
    expect(screen.getByRole("alert").textContent).toBe("You have reached the address limit.");

    fireEvent.change(field, { target: { value: "stratechery" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add alias" })); await flush(); });
    expect(screen.getByText("quiet-brook.7hsakq+stratechery@quire.zhuwenq.cc")).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check mail now" })); await flush(); });
    expect(mailSyncNow).toHaveBeenCalledTimes(1);
    expect(screen.getByText("2 new in the Inbox.")).toBeTruthy();
    mailSyncNow.mockResolvedValueOnce({ skipped: false, fetched: 0, added: 0, failed: 1 });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check mail now" })); await flush(); });
    expect(screen.getByText("0 new in the Inbox · 1 could not be filed.")).toBeTruthy();
  });
});

describe("SidebarAccount", () => {
  it("shows Sign in when signed out, updates live to the GitHub login, and routes clicks to account vs settings", async () => {
    let notify: ((s: AccountStatus) => void) | undefined;
    const onOpenAccount = vi.fn();
    const onOpenSettings = vi.fn();
    api.read = mockRead({
      accountStatus: vi.fn(async () => ({ signedIn: false, signingIn: false })),
      onAccountChanged: (listener) => { notify = listener; return () => { notify = undefined; }; },
    });

    render(<SidebarAccount onOpenAccount={onOpenAccount} onOpenSettings={onOpenSettings} />);
    await act(flush);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(onOpenAccount).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Settings (⌘,)" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await act(async () => { notify?.(signedInStatus); await flush(); });
    expect(screen.getByText("Leonezz")).toBeTruthy();
    expect(screen.getByText("me@example.com")).toBeTruthy();
  });
});
