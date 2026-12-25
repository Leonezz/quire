import { vi } from "vitest";
import type { ReadApi } from "../../shared/contracts";

/** A `read` whose every method is a vi.fn rejecting by default: a test stubs what it exercises, and anything else fails loudly. */
export function mockRead(overrides: Partial<ReadApi> = {}): ReadApi {
  const names: (keyof ReadApi)[] = [
    "previewUrl", "savePreview", "discardPreview",
    "onLibraryChanged", "importCorpus", "setTheme", "openUrl", "openFile", "getMaterial", "resolveImage", "listAnnotations", "queryAnnotations", "saveAnnotation", "deleteAnnotation", "getMaterialBytes", "listMaterials",
    "detectSource", "addSource", "listSources", "syncSource", "syncAllSources", "pauseSource", "removeSource", "onSourcesChanged", "listSourceItems", "listInbox", "listQueue", "getItem", "readItem", "decideItem", "reorderQueue", "recordReadingEvent", "readingStats", "search",
    "agentStatus", "agentModels", "agentAsk", "agentInterrupt", "listAgentRuns", "agentLogin", "onAgentEvent", "onAgentOpenSession",
    "queryLibrary", "updateMaterialMeta", "refreshMetadata", "exportBibtex", "listTags", "updateMaterialsTags", "renameTag", "deleteTag", "deleteMaterials", "keepItem", "getSettings", "updateSettings", "storageUsage", "listAgentSessions", "getAgentSession", "deleteAgentSession", "onAgentSessionsChanged",
    "fetchMaterialView", "getMaterialView", "setPrimaryView",
    "getUpdateState", "checkForUpdates", "installUpdate", "downloadUpdate", "openDownloadedUpdate", "openReleasePage", "onUpdateState",
    "feedbackSubmit", "onFeedbackProgress", "feedbackCopyScreenshot", "feedbackCreate", "feedbackList", "feedbackDelete", "feedbackOpenIssue", "feedbackSetIssueUrl", "feedbackReveal", "onFeedbackChanged",
    "getMediaState", "listPlaybackPositions", "saveMediaState", "downloadMediaCache", "removeMediaCache", "clearMediaCache", "onMediaCacheProgress",
    "startTranscription", "cancelTranscription", "listTranscriptionJobs", "onTranscribeEvent", "asrModelStatus", "downloadAsrModel", "onAsrModelProgress", "testAsrConnection", "signInYoutube", "signOutYoutube",
    "youtubeStageSync", "youtubeStageCommand", "onYoutubeStageState",
    "accountStatus", "accountRefresh", "accountSignIn", "accountCancelSignIn", "accountSignOut", "accountDelete", "accountDevices", "accountRemoveDevice",
    "mailAddresses", "mailEnable", "mailCreateAlias", "mailDisableAddress", "mailRotatePrimary", "mailSetAliasPolicy", "mailSyncNow",
    "mailSenderForSource", "mailBlockSender", "mailUnsubscribe", "onAccountChanged",
  ];
  const base = Object.fromEntries(names.map((name) => [name, vi.fn(async () => { throw new Error(`read.${name} is not stubbed in this test`); })])) as unknown as ReadApi;
  const subscriptions = {
    onLibraryChanged: () => () => undefined,
    onSourcesChanged: () => () => undefined,
    onAgentEvent: () => () => undefined,
    onAgentOpenSession: () => () => undefined,
    onAgentSessionsChanged: () => () => undefined,
    onAgentStatusChanged: () => () => undefined,
    onUpdateState: () => () => undefined,
    onFeedbackChanged: () => () => undefined,
    onFeedbackProgress: () => () => undefined,
    onMediaCacheProgress: () => () => undefined,
    onTranscribeEvent: () => () => undefined,
    onAsrModelProgress: () => () => undefined,
    onYoutubeStageState: () => () => undefined,
    onAccountChanged: () => () => undefined,
    youtubeStageSync: vi.fn(async () => undefined),
    youtubeStageCommand: vi.fn(async () => undefined),
  };
  return { ...base, ...subscriptions, version: "test", platform: "test", ...overrides };
}

/** A promise the test settles by hand, to order responses. */
export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
