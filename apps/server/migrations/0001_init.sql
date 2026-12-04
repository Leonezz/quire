-- Quire server schema v1. Design: docs/design/accounts-and-email.md
-- All timestamps are ISO-8601 UTC strings.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  github_id INTEGER NOT NULL UNIQUE,
  github_login TEXT NOT NULL,
  github_created_at TEXT,
  avatar_url TEXT,
  email TEXT,
  plan TEXT NOT NULL DEFAULT 'free',
  accept_only_registered_aliases INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  delete_requested_at TEXT
);

-- One row per sign-in attempt between /auth/github/start and /auth/github/callback.
CREATE TABLE auth_pending (
  id TEXT PRIMARY KEY,
  gh_state TEXT NOT NULL UNIQUE,
  gh_verifier TEXT NOT NULL,
  app_state TEXT NOT NULL,
  app_code_challenge TEXT NOT NULL,
  redirect TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- One-time codes handed to the app through the deep link / loopback redirect.
CREATE TABLE login_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  app_code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  refresh_hash TEXT NOT NULL,
  refresh_prev_hash TEXT,
  revoked_at TEXT,
  mail_cursor INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX devices_user ON devices (user_id);

-- kind = 'primary': local_part is the base address and owns one Email Routing rule.
-- kind = 'alias':   a registered +tag on a primary; no routing rule of its own.
CREATE TABLE addresses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  local_part TEXT NOT NULL,
  tag TEXT,
  primary_id TEXT,
  label TEXT,
  routing_rule_id TEXT,
  counts_toward_limit INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  retires_at TEXT,
  disabled_at TEXT,
  disable_reason TEXT
);
CREATE UNIQUE INDEX addresses_primary_local ON addresses (local_part) WHERE kind = 'primary';
CREATE UNIQUE INDEX addresses_alias_tag ON addresses (primary_id, tag) WHERE kind = 'alias';
CREATE INDEX addresses_user ON addresses (user_id);

-- Base local parts that were ever handed out; never reassigned.
CREATE TABLE address_tombstones (
  local_part TEXT PRIMARY KEY,
  retired_at TEXT NOT NULL
);

CREATE TABLE senders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  list_unsubscribe TEXT,
  list_unsubscribe_post TEXT,
  blocked_at TEXT,
  unsubscribed_at TEXT,
  UNIQUE (user_id, key)
);

CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  address_id TEXT NOT NULL,
  rcpt TEXT NOT NULL,
  plus_tag TEXT,
  sender_id TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  message_id TEXT,
  subject TEXT NOT NULL,
  received_at TEXT NOT NULL,
  size INTEGER NOT NULL,
  auth TEXT NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]',
  blob_key TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX messages_user_seq ON messages (user_id, seq);
CREATE INDEX messages_address_received ON messages (address_id, received_at);
CREATE INDEX messages_expires ON messages (expires_at);
