use super::item_store::ItemStore;
use super::model::{SourceConfig, SourceRecord};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::schema::{items, sources};
use crate::infra::db::Db;
use crate::infra::ids::random_hex_16;
use crate::infra::time::now_iso;
use chrono::{Duration, Utc};
use diesel::prelude::*;
use std::sync::Arc;

pub struct SourceHealthUpdate<'a> {
    pub last_sync_at: &'a str,
    pub last_success_at: Option<&'a str>,
    pub last_error: Option<&'a str>,
    pub failure_count: u32,
    pub title: Option<&'a str>,
    pub site_url: Option<&'a str>,
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = sources)]
struct SourceRow {
    id: String,
    kind: String,
    locator: String,
    title: String,
    site_url: Option<String>,
    added_at: String,
    interval_minutes: i64,
    last_sync_at: Option<String>,
    last_success_at: Option<String>,
    last_error: Option<String>,
    failure_count: i64,
    paused_at: Option<String>,
    config: String,
}

#[derive(Insertable)]
#[diesel(table_name = sources)]
struct NewSourceRow<'a> {
    id: &'a str,
    kind: &'a str,
    locator: &'a str,
    title: &'a str,
    site_url: Option<&'a str>,
    added_at: &'a str,
    interval_minutes: i64,
    last_sync_at: Option<&'a str>,
    last_success_at: Option<&'a str>,
    last_error: Option<&'a str>,
    failure_count: i64,
    paused_at: Option<&'a str>,
    config: &'a str,
}

fn health_of_conn(conn: &mut SqliteConnection, source_id: &str) -> EngineResult<(u32, u32, u32, f64)> {
    let since = (Utc::now() - Duration::days(28))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let item_count: i64 = items::table
        .filter(items::source_id.eq(source_id))
        .count()
        .get_result(conn)?;
    let undecided_count: i64 = items::table
        .filter(items::source_id.eq(source_id))
        .filter(items::state.eq("undecided"))
        .count()
        .get_result(conn)?;
    let kept_count: i64 = items::table
        .filter(items::source_id.eq(source_id))
        .filter(items::material_id.is_not_null())
        .count()
        .get_result(conn)?;
    let recent: i64 = items::table
        .filter(items::source_id.eq(source_id))
        .filter(items::published_at.ge(&since))
        .count()
        .get_result(conn)?;
    let weekly = (((recent as f64) / 4.0) * 10.0).round() / 10.0;
    Ok((
        item_count.max(0) as u32,
        undecided_count.max(0) as u32,
        kept_count.max(0) as u32,
        weekly,
    ))
}

fn into_source_record(conn: &mut SqliteConnection, row: SourceRow) -> EngineResult<SourceRecord> {
    let mut parsed_cfg: SourceConfig = serde_json::from_str(&row.config).unwrap_or_default();
    if row.kind == "youtube" && parsed_cfg.ignore_shorts.is_none() {
        parsed_cfg.ignore_shorts = Some(true);
    }
    let config = if parsed_cfg.ignore_shorts.is_some() {
        Some(parsed_cfg)
    } else {
        None
    };
    let (item_count, undecided_count, kept_count, weekly_rate) = health_of_conn(conn, &row.id)?;
    Ok(SourceRecord {
        id: row.id,
        kind: row.kind,
        locator: row.locator,
        title: row.title,
        site_url: row.site_url,
        config,
        added_at: row.added_at,
        interval_minutes: row.interval_minutes.max(1) as u32,
        last_sync_at: row.last_sync_at,
        last_success_at: row.last_success_at,
        last_error: row.last_error,
        failure_count: row.failure_count.max(0) as u32,
        paused_at: row.paused_at,
        item_count,
        undecided_count,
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
        self.db.transaction(|conn| {
            let new_row = NewSourceRow {
                id: &id,
                kind,
                locator,
                title,
                site_url,
                added_at: &added_at,
                interval_minutes: 30,
                last_sync_at: None,
                last_success_at: None,
                last_error: None,
                failure_count: 0,
                paused_at: None,
                config: default_cfg,
            };
            diesel::insert_into(sources::table)
                .values(&new_row)
                .execute(conn)?;
            let row = sources::table
                .find(&id)
                .select(SourceRow::as_select())
                .first(conn)?;
            into_source_record(conn, row)
        })
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<SourceRecord>> {
        self.db.with_conn(|conn| {
            let found = sources::table
                .find(id)
                .select(SourceRow::as_select())
                .first(conn)
                .optional()?;
            found.map(|r| into_source_record(conn, r)).transpose()
        })
    }

    pub fn by_locator(&self, locator: &str) -> EngineResult<Option<SourceRecord>> {
        self.db.with_conn(|conn| {
            let found = sources::table
                .filter(sources::locator.eq(locator))
                .select(SourceRow::as_select())
                .first(conn)
                .optional()?;
            found.map(|r| into_source_record(conn, r)).transpose()
        })
    }

    pub fn list(&self) -> EngineResult<Vec<SourceRecord>> {
        self.db.with_conn(|conn| {
            let rows: Vec<SourceRow> = sources::table
                .order((sources::added_at.asc(), sources::id.asc()))
                .select(SourceRow::as_select())
                .load(conn)?;
            rows.into_iter()
                .map(|r| into_source_record(conn, r))
                .collect()
        })
    }

    pub fn update_health(
        &self,
        id: &str,
        update: SourceHealthUpdate<'_>,
    ) -> EngineResult<SourceRecord> {
        self.db.transaction(|conn| {
            let existing: SourceRow = sources::table
                .find(id)
                .select(SourceRow::as_select())
                .first(conn)
                .optional()?
                .ok_or_else(|| EngineError::code("SOURCE_NOT_FOUND"))?;

            let next_success = update
                .last_success_at
                .map(String::from)
                .or(existing.last_success_at);
            let next_title = update.title.unwrap_or(&existing.title);
            let next_site_url = update.site_url.map(String::from).or(existing.site_url);

            diesel::update(sources::table.find(id))
                .set((
                    sources::last_sync_at.eq(Some(update.last_sync_at)),
                    sources::last_success_at.eq(next_success.as_deref()),
                    sources::last_error.eq(update.last_error),
                    sources::failure_count.eq(update.failure_count as i64),
                    sources::title.eq(next_title),
                    sources::site_url.eq(next_site_url.as_deref()),
                ))
                .execute(conn)?;

            let refreshed = sources::table
                .find(id)
                .select(SourceRow::as_select())
                .first(conn)?;
            into_source_record(conn, refreshed)
        })
    }

    pub fn pause(&self, id: &str, paused: bool) -> EngineResult<SourceRecord> {
        let paused_at = if paused { Some(now_iso()) } else { None };
        self.db.transaction(|conn| {
            let changed = diesel::update(sources::table.find(id))
                .set(sources::paused_at.eq(paused_at.as_deref()))
                .execute(conn)?;
            if changed == 0 {
                return Err(EngineError::code("SOURCE_NOT_FOUND"));
            }
            let row = sources::table
                .find(id)
                .select(SourceRow::as_select())
                .first(conn)?;
            into_source_record(conn, row)
        })
    }

    pub fn remove(&self, id: &str, items: &ItemStore) -> EngineResult<()> {
        if self.get(id)?.is_none() {
            return Err(EngineError::code("SOURCE_NOT_FOUND"));
        }
        items.remove_undecided_of(id)?;
        self.db.with_conn(|conn| {
            diesel::delete(sources::table.find(id)).execute(conn)?;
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
        assert_eq!(sources.list().unwrap()[0].undecided_count, 1);

        let queued = items.decide(&inbox[0].id, "queue").unwrap();
        assert!(queued.queued_at.is_some());
        assert_eq!(items.inbox().unwrap().len(), 0);
        assert_eq!(items.for_source(&src.id).unwrap().len(), 1);
        assert!(items.for_source("other").unwrap().is_empty());
        assert_eq!(items.queue().unwrap().len(), 1);

        items.decide(&queued.id, "unqueue").unwrap();
        items.mark_opened(&queued.id, "material", false).unwrap();
        assert!(items.inbox().unwrap().is_empty());
        assert_eq!(sources.list().unwrap()[0].undecided_count, 0);
        assert!(items.for_source(&src.id).unwrap()[0].opened_at.is_some());
        items.decide(&queued.id, "dismiss").unwrap();
        assert!(items.for_source(&src.id).unwrap().is_empty());
    }
}
