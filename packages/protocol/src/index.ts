// Wire types shared by the Quire server (apps/server) and the desktop app.
// Design: docs/design/accounts-and-email.md

export const API_VERSION = "v1";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "TOKEN_EXPIRED"
  | "TOKEN_REUSED"
  | "DEVICE_REVOKED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "LOGIN_CODE_INVALID"
  | "GITHUB_FAILED"
  | "MAIL_NOT_ENABLED"
  | "MAIL_ALREADY_ENABLED"
  | "MAIL_CAPACITY_FULL"
  | "ADDRESS_LIMIT"
  | "ALIAS_TAKEN"
  | "ROTATION_TOO_SOON"
  | "ACCOUNT_DELETION_PENDING"
  | "INTERNAL";

export interface ApiError {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

// ---------------------------------------------------------------------------
// Plans and limits
// ---------------------------------------------------------------------------

export type Plan = "free";

export interface AddressLimits {
  /** Primary + aliases that may be active at once. */
  activeAddresses: number;
  /** Addresses (primary or alias) that may be created in a rolling 30-day window. */
  creationsPer30Days: number;
  /** Minimum days between primary rotations. */
  primaryRotationDays: number;
  /** Messages per address per hour before mail is flagged `throttled`. */
  hourlyMessagesPerAddress: number;
  /** Largest message accepted, in bytes. */
  maxMessageBytes: number;
  /** Total bytes of undelivered mail held for one account. */
  storageBytes: number;
}

export const PLAN_LIMITS: Record<Plan, AddressLimits> = {
  free: {
    activeAddresses: 5,
    creationsPer30Days: 10,
    primaryRotationDays: 30,
    hourlyMessagesPerAddress: 200,
    maxMessageBytes: 10 * 1024 * 1024,
    storageBytes: 500 * 1024 * 1024,
  },
};

/** GitHub accounts younger than this get the reduced limits below. */
export const NEW_GITHUB_ACCOUNT_DAYS = 7;
export const NEW_ACCOUNT_LIMITS: Pick<AddressLimits, "activeAddresses" | "creationsPer30Days"> = {
  activeAddresses: 2,
  creationsPer30Days: 4,
};

/** Days a retired primary keeps receiving after rotation. */
export const PRIMARY_RETIRE_GRACE_DAYS = 14;
/** Days held mail stays on the server. */
export const MAIL_RETENTION_DAYS = 30;
/** Days a deletion request can be undone by signing in again. */
export const ACCOUNT_DELETE_GRACE_DAYS = 7;
/** Largest page returned by GET /v1/mail. */
export const MAIL_PAGE_MAX = 20;

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** `deeplink` → quire://auth/callback; `loopback:<port>` → http://127.0.0.1:<port>/callback */
export type AuthRedirect = "deeplink" | `loopback:${number}`;

export const DEEP_LINK_CALLBACK = "quire://auth/callback";

export interface DeviceInfo {
  name: string;
  platform: string;
  appVersion: string;
}

export interface ExchangeRequest {
  code: string;
  codeVerifier: string;
  device: DeviceInfo;
}

export interface RefreshRequest {
  refreshToken: string;
}

export interface UserProfile {
  id: string;
  githubLogin: string;
  avatarUrl: string | null;
  email: string | null;
  plan: Plan;
  createdAt: string;
  deleteRequestedAt: string | null;
  mailEnabled: boolean;
}

export interface TokenPair {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
}

export interface ExchangeResponse extends TokenPair {
  deviceId: string;
  user: UserProfile;
}

export type RefreshResponse = TokenPair;

export interface DeviceRecord {
  id: string;
  name: string;
  platform: string;
  appVersion: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

export type AddressKind = "primary" | "alias";

export interface AddressRecord {
  id: string;
  kind: AddressKind;
  /** Full address, e.g. quiet-river.k7m2qa+stratechery@quire.zhuwenq.cc */
  address: string;
  label: string | null;
  createdAt: string;
  disabledAt: string | null;
  /** Set on a primary that was rotated away and stops receiving at this time. */
  retiresAt: string | null;
}

export interface AddressUsage {
  active: number;
  createdLast30Days: number;
  storageBytes: number;
}

export interface AddressesResponse {
  addresses: AddressRecord[];
  limits: AddressLimits;
  usage: AddressUsage;
  acceptOnlyRegisteredAliases: boolean;
}

export interface CreateAliasRequest {
  /** Becomes the +tag: lowercase letters, digits and dashes, 1–32 characters. */
  tag: string;
  label?: string;
}

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------

export type AuthVerdict = "pass" | "fail" | "softfail" | "neutral" | "none" | "temperror" | "permerror" | "unknown";

export interface MailAuthResults {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
}

export type MailFlag = "throttled" | "gmail-forwarding";

export interface SenderRecord {
  id: string;
  /** List-Id when present, otherwise the lowercase From address. */
  key: string;
  displayName: string;
  firstSeenAt: string;
  lastSeenAt: string;
  messageCount: number;
  canOneClickUnsubscribe: boolean;
  unsubscribeUrl: string | null;
  blockedAt: string | null;
  unsubscribedAt: string | null;
}

export interface MailMessage {
  seq: number;
  id: string;
  receivedAt: string;
  /** Recipient address as delivered (with +tag if any). */
  to: string;
  plusTag: string | null;
  sender: Pick<SenderRecord, "id" | "key" | "displayName">;
  from: string;
  subject: string;
  messageId: string | null;
  size: number;
  auth: MailAuthResults;
  flags: MailFlag[];
  /** The original RFC 822 message, base64. */
  raw: string;
}

export interface MailPage {
  messages: MailMessage[];
  /** Pass as `after` for the next page; null when there were no messages. */
  next: number | null;
  hasMore: boolean;
}

export interface CursorRequest {
  seq: number;
}

export type UnsubscribeMethod = "one-click" | "browser" | "unsupported";

export interface UnsubscribeResponse {
  method: UnsubscribeMethod;
  url?: string;
  ok: boolean;
}
