import type { AccountErrorInfo, AccountStatus, ReadApiAccount } from "../../shared/contracts";

// The browser preview has no server session: the account reads as signed out, and every action
// says it needs the desktop app. Explicit, never a fake sign-in.

const NEEDS_APP = "Signing in and newsletter mail run in the desktop app.";
const signedOut: AccountStatus = { signedIn: false, signingIn: false };
const unavailable = async (): Promise<never> => { throw new Error(JSON.stringify({ code: "PREVIEW_MODE", message: NEEDS_APP } satisfies AccountErrorInfo)); };

export function createPreviewAccount(): ReadApiAccount {
  return {
    accountStatus: async () => signedOut,
    accountRefresh: async () => signedOut,
    accountSignIn: unavailable,
    accountCancelSignIn: async () => undefined,
    accountSignOut: async () => undefined,
    accountDelete: unavailable,
    accountDevices: unavailable,
    accountRemoveDevice: unavailable,
    mailAddresses: unavailable,
    mailEnable: unavailable,
    mailCreateAlias: unavailable,
    mailDisableAddress: unavailable,
    mailRotatePrimary: unavailable,
    mailSetAliasPolicy: unavailable,
    mailSyncNow: async () => ({ skipped: true, fetched: 0, added: 0, failed: 0 }),
    mailSenderForSource: unavailable,
    mailBlockSender: unavailable,
    mailUnsubscribe: unavailable,
    onAccountChanged: () => () => undefined,
  };
}
