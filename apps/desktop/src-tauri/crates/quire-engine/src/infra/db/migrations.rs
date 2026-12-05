use crate::error::{EngineError, EngineResult};
use regex::Regex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

pub const SCHEMA_VERSION: i32 = 6;

pub(super) const SCHEMA_V1: &str = "
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  locator TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  site_url TEXT,
  added_at TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL,
  last_sync_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  paused_at TEXT
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  source_title TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  gist TEXT NOT NULL,
  link TEXT NOT NULL,
  published_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  reading_minutes INTEGER NOT NULL,
  signals TEXT NOT NULL,
  summary_only INTEGER NOT NULL,
  state TEXT NOT NULL,
  opened_at TEXT,
  finished_at TEXT,
  queued_at TEXT,
  queue_position INTEGER,
  dismissed_at TEXT,
  material_id TEXT,
  introduced_by TEXT,
  content_reader_schema TEXT,
  content_reader TEXT,
  content_markdown TEXT,
  content_plain TEXT,
  UNIQUE (source_id, external_id)
);
CREATE INDEX IF NOT EXISTS items_source_id ON items (source_id);
CREATE INDEX IF NOT EXISTS items_state ON items (state);
CREATE INDEX IF NOT EXISTS items_queue_position ON items (queue_position);
CREATE TABLE IF NOT EXISTS reading_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reading_events_at ON reading_events (at);
";

pub(super) const SCHEMA_V2: &str = "
CREATE TABLE IF NOT EXISTS material_meta (
  material_id TEXT PRIMARY KEY,
  title TEXT,
  byline TEXT,
  published_at TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  note TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  context TEXT NOT NULL,
  thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  task TEXT,
  tools TEXT,
  status TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_turns_session ON agent_turns (session_id, at);
CREATE INDEX IF NOT EXISTS agent_sessions_updated ON agent_sessions (updated_at);
";

const SCHEMA_V4_META: &str = "
CREATE TABLE IF NOT EXISTS material_meta (
  material_id TEXT PRIMARY KEY,
  overrides TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
";

const SCHEMA_V5_MEDIA: &str = "
CREATE TABLE IF NOT EXISTS media_states (
  material_id TEXT PRIMARY KEY,
  position_sec REAL NOT NULL DEFAULT 0,
  duration_sec REAL,
  playback_speed REAL NOT NULL DEFAULT 1.0,
  updated_at TEXT NOT NULL
);
";

/// v6: newsletter mail pulled from the Quire server. One row per server message; the raw
/// message is kept gzipped under `<data>/mail/` as the item's original.
const SCHEMA_V6_MAIL: &str = "
CREATE TABLE IF NOT EXISTS mail_messages (
  server_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  message_id TEXT,
  received_at TEXT NOT NULL,
  raw_path TEXT NOT NULL,
  auth TEXT NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS mail_messages_item ON mail_messages (item_id);
";

static LEGACY_BYLINE_SPLIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r",|\band\b").expect("valid legacy byline split regex"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct LegacyCreator {
    role: String,
    name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct LegacyOverrides {
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    creators: Option<Vec<LegacyCreator>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

fn has_column(conn: &Connection, table: &str, column: &str) -> EngineResult<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for name in names {
        if name? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn migrate_to_v2(conn: &Connection) -> EngineResult<()> {
    if !has_column(conn, "items", "kept_at")? {
        conn.execute_batch("ALTER TABLE items ADD COLUMN kept_at TEXT;")?;
    }
    conn.execute_batch(SCHEMA_V2)?;
    Ok(())
}

pub(super) fn migrate_to_v3(conn: &Connection) -> EngineResult<()> {
    if !has_column(conn, "agent_turns", "sources")? {
        conn.execute_batch("ALTER TABLE agent_turns ADD COLUMN sources TEXT;")?;
    }
    Ok(())
}

fn legacy_overrides_json(
    title: Option<String>,
    byline: Option<String>,
    published_at: Option<String>,
    tags_json: &str,
    note: Option<String>,
) -> EngineResult<String> {
    let creators: Vec<LegacyCreator> = byline
        .as_deref()
        .map(|b| {
            LEGACY_BYLINE_SPLIT_RE
                .split(b)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|name| LegacyCreator {
                    role: "author".into(),
                    name: name.into(),
                })
                .collect()
        })
        .unwrap_or_default();
    let tags: Vec<String> = serde_json::from_str(tags_json).unwrap_or_default();
    let overrides = LegacyOverrides {
        title: title.filter(|s| !s.is_empty()),
        creators: if creators.is_empty() {
            None
        } else {
            Some(creators)
        },
        date: published_at.filter(|s| !s.is_empty()),
        tags: if tags.is_empty() { None } else { Some(tags) },
        note: note.filter(|s| !s.is_empty()),
    };
    Ok(serde_json::to_string(&overrides)?)
}

pub(super) fn migrate_to_v4(conn: &Connection) -> EngineResult<()> {
    if !has_column(conn, "items", "meta")? {
        conn.execute_batch("ALTER TABLE items ADD COLUMN meta TEXT;")?;
    }
    if has_column(conn, "material_meta", "overrides")? {
        return Ok(());
    }
    struct LegacyMetaRow {
        material_id: String,
        title: Option<String>,
        byline: Option<String>,
        published_at: Option<String>,
        tags: String,
        note: Option<String>,
        updated_at: String,
    }
    let rows: Vec<LegacyMetaRow> = {
        let mut stmt = conn.prepare(
            "SELECT material_id, title, byline, published_at, tags, note, updated_at FROM material_meta",
        )?;
        let mapped = stmt.query_map([], |row| {
            Ok(LegacyMetaRow {
                material_id: row.get(0)?,
                title: row.get(1)?,
                byline: row.get(2)?,
                published_at: row.get(3)?,
                tags: row.get(4)?,
                note: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };

    conn.execute_batch("BEGIN")?;
    let outcome = (|| -> EngineResult<()> {
        conn.execute_batch("DROP TABLE material_meta;")?;
        conn.execute_batch(SCHEMA_V4_META)?;
        let mut insert = conn.prepare(
            "INSERT INTO material_meta (material_id, overrides, updated_at) VALUES (?1, ?2, ?3)",
        )?;
        for LegacyMetaRow {
            material_id,
            title,
            byline,
            published_at,
            tags,
            note,
            updated_at,
        } in rows
        {
            let json = legacy_overrides_json(title, byline, published_at, &tags, note)?;
            if json != "{}" {
                insert.execute(params![material_id, json, updated_at])?;
            }
        }
        Ok(())
    })();
    match outcome {
        Ok(()) => {
            conn.execute_batch("COMMIT")?;
            Ok(())
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(err)
        }
    }
}

pub(super) fn migrate_to_v5(conn: &Connection) -> EngineResult<()> {
    if !has_column(conn, "sources", "config")? {
        conn.execute_batch("ALTER TABLE sources ADD COLUMN config TEXT NOT NULL DEFAULT '{}';")?;
    }
    conn.execute_batch(SCHEMA_V5_MEDIA)?;
    Ok(())
}

pub(super) fn run_migrations(conn: &Connection) -> EngineResult<()> {
    let version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(EngineError::unavailable(format!(
            "The library database is schema version {version}, newer than this build understands ({SCHEMA_VERSION}). Update Quire or restore an older database."
        )));
    }
    if version < 1 {
        conn.execute_batch(SCHEMA_V1)?;
    }
    if version < 2 {
        migrate_to_v2(conn)?;
    }
    if version < 3 {
        migrate_to_v3(conn)?;
    }
    if version < 4 {
        migrate_to_v4(conn)?;
    }
    if version < 5 {
        migrate_to_v5(conn)?;
    }
    if version < 6 {
        conn.execute_batch(SCHEMA_V6_MAIL)?;
    }
    if version < SCHEMA_VERSION {
        conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
    }
    Ok(())
}
