use super::item_store::ItemStore;
use super::model::{SourceConfig, SourceRecord};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::Db;
use crate::infra::ids::random_hex_16;
use crate::infra::time::now_iso;
use chrono::{Duration, Utc};
use rusqlite::{params, OptionalExtension};
use std::sync::Arc;

pub struct SourceHealthUpdate<'a> {
    pub last_sync_at: &'a str,
    pub last_success_at: Option<&'a str>,
    pub last_error: Option<&'a str>,
    pub failure_count: u32,
    pub title: Option<&'a str>,
    pub site_url: Option<&'a str>,
}

const SOURCE_COLS: &str = "id, kind, locator, title, site_url, added_at, interval_minutes, last_sync_at, last_success_at, last_error, failure_count, paused_at, config";

fn health_of_conn(conn: &rusqlite::Connection, source_id: &str) -> EngineResult<(u32, u32, f64)> {
    let since = (Utc::now() - Duration::days(28)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let (item_count, kept_count, recent): (i64, Option<i64>, Option<i64>) = conn.query_row(
        "SELECT COUNT(*), SUM(material_id IS NOT NULL), SUM(published_at >= ?1) FROM items WHERE source_id = ?2",
        params![since, source_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let weekly = (((recent.unwrap_or(0) as f64) / 4.0) * 10.0).round() / 10.0;
    Ok((
        item_count.max(0) as u32,
        kept_count.unwrap_or(0).max(0) as u32,
        weekly,
    ))
}

fn row_to_source(
    conn: &rusqlite::Connection,
    row: &rusqlite::Row<'_>,
) -> EngineResult<SourceRecord> {
    let id: String = row.get(0)?;
    let kind: String = row.get(1)?;
    let config_raw: Option<String> = row.get(12).ok();
    let mut parsed_cfg: SourceConfig = config_raw
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    if kind == "youtube" && parsed_cfg.ignore_shorts.is_none() {
        parsed_cfg.ignore_shorts = Some(true);
    }
    let config = if parsed_cfg.ignore_shorts.is_some() {
        Some(parsed_cfg)
    } else {
        None
    };
    let (item_count, kept_count, weekly_rate) = health_of_conn(conn, &id)?;
    Ok(SourceRecord {
        id,
        kind,
        locator: row.get(2)?,
        title: row.get(3)?,
        site_url: row.get(4)?,
        config,
        added_at: row.get(5)?,
        interval_minutes: row.get::<_, i64>(6)?.max(1) as u32,
        last_sync_at: row.get(7)?,
        last_success_at: row.get(8)?,
        last_error: row.get(9)?,
        failure_count: row.get::<_, i64>(10)?.max(0) as u32,
        paused_at: row.get(11)?,
        item_count,
        kept_count,
        weekly_rate,
    })
}

#[derive(Clone)]
pub struct SourceStore {
    db: Arc<Db>,
}

impl SourceStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }

    pub fn add(
        &self,
        kind: &str,
        locator: &str,
        title: &str,
        site_url: Option<&str>,
    ) -> EngineResult<SourceRecord> {
        if self.by_locator(locator)?.is_some() {
            let label = if title.is_empty() { locator } else { title };
            return Err(EngineError::conflict(format!(
                "Already subscribed to {label}."
            )));
        }
        let id = random_hex_16();
        let added_at = now_iso();
        let default_cfg = if kind == "youtube" {
            r#"{"ignoreShorts":true}"#
        } else {
            "{}"
        };
        self.db.with_conn(|conn| {
            conn.execute(
                &format!(
                    "INSERT INTO sources ({SOURCE_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 30, NULL, NULL, NULL, 0, NULL, ?7)"
                ),
                params![id, kind, locator, title, site_url, added_at, default_cfg],
            )?;
            conn.query_row(
                &format!("SELECT {SOURCE_COLS} FROM sources WHERE id = ?1"),
                params![id],
                |r| Ok(row_to_source(conn, r)),
            )?
        })
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<SourceRecord>> {
        self.db.with_conn(|conn| {
            let found = conn
                .query_row(
                    &format!("SELECT {SOURCE_COLS} FROM sources WHERE id = ?1"),
                    params![id],
                    |r| Ok(row_to_source(conn, r)),
                )
                .optional()?;
            found.transpose()
        })
    }

    pub fn by_locator(&self, locator: &str) -> EngineResult<Option<SourceRecord>> {
        self.db.with_conn(|conn| {
            let found = conn
                .query_row(
                    &format!("SELECT {SOURCE_COLS} FROM sources WHERE locator = ?1"),
                    params![locator],
                    |r| Ok(row_to_source(conn, r)),
                )
                .optional()?;
            found.transpose()
        })
    }

    pub fn list(&self) -> EngineResult<Vec<SourceRecord>> {
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {SOURCE_COLS} FROM sources ORDER BY added_at, rowid"
            ))?;
            let rows = stmt.query_map([], |r| Ok(row_to_source(conn, r)))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row??);
            }
            Ok(out)
        })
    }

    pub fn update_health(
        &self,
        id: &str,
        update: SourceHealthUpdate<'_>,
    ) -> EngineResult<SourceRecord> {
        self.db.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE sources SET last_sync_at = ?1, last_success_at = COALESCE(?2, last_success_at), last_error = ?3,
                 failure_count = ?4, title = COALESCE(?5, title), site_url = COALESCE(?6, site_url) WHERE id = ?7",
                params![
                    update.last_sync_at,
                    update.last_success_at,
                    update.last_error,
                    update.failure_count as i64,
                    update.title,
                    update.site_url,
                    id
                ],
            )?;
            if changed == 0 {
                return Err(EngineError::code("SOURCE_NOT_FOUND"));
            }
            conn.query_row(
                &format!("SELECT {SOURCE_COLS} FROM sources WHERE id = ?1"),
                params![id],
                |r| Ok(row_to_source(conn, r)),
            )?
        })
    }

    pub fn pause(&self, id: &str, paused: bool) -> EngineResult<SourceRecord> {
        let paused_at = if paused { Some(now_iso()) } else { None };
        self.db.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE sources SET paused_at = ?1 WHERE id = ?2",
                params![paused_at, id],
            )?;
            if changed == 0 {
                return Err(EngineError::code("SOURCE_NOT_FOUND"));
            }
            conn.query_row(
                &format!("SELECT {SOURCE_COLS} FROM sources WHERE id = ?1"),
                params![id],
                |r| Ok(row_to_source(conn, r)),
            )?
        })
    }

    pub fn remove(&self, id: &str, items: &ItemStore) -> EngineResult<()> {
        if self.get(id)?.is_none() {
            return Err(EngineError::code("SOURCE_NOT_FOUND"));
        }
        items.remove_undecided_of(id)?;
        self.db.with_conn(|conn| {
            conn.execute("DELETE FROM sources WHERE id = ?1", params![id])?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::feeds::model::{ItemInput, ItemSignals};

    #[test]
    fn source_and_item_decisions_roundtrip() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db.clone());
        let items = ItemStore::new(db.clone());

        let src = sources
            .add(
                "feed",
                "https://example.com/feed.xml",
                "Example",
                Some("https://example.com"),
            )
            .unwrap();
        let added = items
            .upsert(
                &src.id,
                &src.title,
                &src.kind,
                &[ItemInput {
                    external_id: "post-1".into(),
                    title: "First Post".into(),
                    link: "https://example.com/1".into(),
                    published_at: "2026-10-01T00:00:00.000Z".into(),
                    gist: "Hello world".into(),
                    reading_minutes: 3,
                    signals: ItemSignals::default(),
                    summary_only: false,
                    content: None,
                    meta: None,
                }],
            )
            .unwrap();
        assert_eq!(added, 1);
        let inbox = items.inbox().unwrap();
        assert_eq!(inbox.len(), 1);

        let queued = items.decide(&inbox[0].id, "queue").unwrap();
        assert!(queued.queued_at.is_some());
        assert_eq!(items.inbox().unwrap().len(), 0);
        assert_eq!(items.queue().unwrap().len(), 1);
    }
}
