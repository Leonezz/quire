use super::model::{ItemContent, ItemInput, ItemRecord, ItemSignals};
use crate::domains::materials::model::{MaterialMeta, ReaderPayload};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::schema::{items, media_states, quire_contains};
use crate::infra::db::Db;
use crate::infra::ids::sha256_hex;
use crate::infra::time::now_iso;
use diesel::dsl::max;
use diesel::prelude::*;
use std::collections::HashSet;
use std::sync::Arc;

pub fn item_id_for(source_id: &str, external_id: &str) -> String {
    sha256_hex(format!("{source_id}\0{external_id}").as_bytes())[..16].to_string()
}

fn state_of(
    queued_at: &Option<String>,
    dismissed_at: &Option<String>,
    opened_at: &Option<String>,
    kept_at: &Option<String>,
) -> &'static str {
    if queued_at.is_some() {
        "queued"
    } else if dismissed_at.is_some() {
        "dismissed"
    } else if opened_at.is_some() {
        "opened"
    } else if kept_at.is_some() {
        "kept"
    } else {
        "undecided"
    }
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = items)]
struct ItemRow {
    id: String,
    source_id: String,
    source_title: String,
    source_kind: String,
    title: String,
    gist: String,
    link: String,
    published_at: String,
    fetched_at: String,
    reading_minutes: i64,
    signals: String,
    summary_only: i64,
    opened_at: Option<String>,
    finished_at: Option<String>,
    queued_at: Option<String>,
    queue_position: Option<i64>,
    dismissed_at: Option<String>,
    material_id: Option<String>,
    introduced_by: Option<String>,
    kept_at: Option<String>,
}

impl From<ItemRow> for ItemRecord {
    fn from(row: ItemRow) -> Self {
        let signals: ItemSignals = serde_json::from_str(&row.signals).unwrap_or_default();
        Self {
            id: row.id,
            source_id: row.source_id,
            source_title: row.source_title,
            source_kind: row.source_kind,
            title: row.title,
            gist: row.gist,
            link: row.link,
            published_at: row.published_at,
            fetched_at: row.fetched_at,
            reading_minutes: row.reading_minutes.max(0) as u32,
            signals,
            summary_only: row.summary_only == 1,
            opened_at: row.opened_at,
            finished_at: row.finished_at,
            queued_at: row.queued_at,
            queue_position: row.queue_position,
            dismissed_at: row.dismissed_at,
            material_id: row.material_id,
            introduced_by: row.introduced_by.filter(|s| s == "agent"),
            kept_at: row.kept_at,
        }
    }
}

#[derive(Insertable)]
#[diesel(table_name = items)]
struct NewItemRow<'a> {
    id: &'a str,
    source_id: &'a str,
    source_title: &'a str,
    source_kind: &'a str,
    external_id: &'a str,
    title: &'a str,
    gist: &'a str,
    link: &'a str,
    published_at: &'a str,
    fetched_at: &'a str,
    reading_minutes: i64,
    signals: &'a str,
    summary_only: i64,
    state: &'a str,
    dismissed_at: Option<&'a str>,
    content_reader_schema: Option<&'a str>,
    content_reader: Option<&'a str>,
    content_markdown: Option<&'a str>,
    content_plain: Option<&'a str>,
    meta: Option<&'a str>,
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = items)]
struct ItemContentRow {
    content_reader_schema: Option<String>,
    content_reader: Option<String>,
    content_markdown: Option<String>,
    content_plain: Option<String>,
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = items)]
struct ItemDecisionTimestamps {
    queued_at: Option<String>,
    queue_position: Option<i64>,
    dismissed_at: Option<String>,
    opened_at: Option<String>,
    kept_at: Option<String>,
}

#[derive(Clone)]
pub struct ItemStore {
    db: Arc<Db>,
}

impl ItemStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }

    pub fn db(&self) -> &Db {
        &self.db
    }

    pub fn upsert(
        &self,
        source_id: &str,
        source_title: &str,
        source_kind: &str,
        inputs: &[ItemInput],
    ) -> EngineResult<u32> {
        self.db.transaction(|conn| {
            Self::upsert_on(conn, source_id, source_title, source_kind, inputs, false)
        })
    }

    /// Also used by mail so the item and its delivery receipt commit together.
    pub(crate) fn upsert_on(
        conn: &mut SqliteConnection,
        source_id: &str,
        source_title: &str,
        source_kind: &str,
        inputs: &[ItemInput],
        dismiss_new: bool,
    ) -> EngineResult<u32> {
        let fetched_at = now_iso();
        let before: i64 = items::table
            .filter(items::source_id.eq(source_id))
            .count()
            .get_result(conn)?;

        for input in inputs {
            let id = item_id_for(source_id, &input.external_id);
            let signals_json = serde_json::to_string(&input.signals)?;
            let reader_schema = input
                .content
                .as_ref()
                .and_then(|c| c.reader.as_ref().map(|r| r.schema()));
            let reader_payload = input
                .content
                .as_ref()
                .and_then(|c| c.reader.as_ref().map(|r| r.payload()));
            let md = input.content.as_ref().and_then(|c| c.markdown.as_deref());
            let plain = input.content.as_ref().and_then(|c| c.plain.as_deref());
            let meta_json = input
                .meta
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?
                .filter(|s| s != "{}");
            let summary_only = if input.summary_only { 1i64 } else { 0i64 };
            let reading_minutes = input.reading_minutes as i64;

            let new_row = NewItemRow {
                id: &id,
                source_id,
                source_title,
                source_kind,
                external_id: &input.external_id,
                title: &input.title,
                gist: &input.gist,
                link: &input.link,
                published_at: &input.published_at,
                fetched_at: &fetched_at,
                reading_minutes,
                signals: &signals_json,
                summary_only,
                state: if dismiss_new {
                    "dismissed"
                } else {
                    "undecided"
                },
                dismissed_at: dismiss_new.then_some(fetched_at.as_str()),
                content_reader_schema: reader_schema,
                content_reader: reader_payload,
                content_markdown: md,
                content_plain: plain,
                meta: meta_json.as_deref(),
            };

            diesel::insert_into(items::table)
                .values(&new_row)
                .on_conflict((items::source_id, items::external_id))
                .do_update()
                .set((
                    items::source_title.eq(source_title),
                    items::title.eq(&input.title),
                    items::gist.eq(&input.gist),
                    items::link.eq(&input.link),
                    items::published_at.eq(&input.published_at),
                    items::reading_minutes.eq(reading_minutes),
                    items::signals.eq(&signals_json),
                    items::summary_only.eq(summary_only),
                    items::content_reader_schema.eq(reader_schema),
                    items::content_reader.eq(reader_payload),
                    items::content_markdown.eq(md),
                    items::content_plain.eq(plain),
                    items::meta.eq(meta_json.as_deref()),
                ))
                .execute(conn)?;
        }

        let after: i64 = items::table
            .filter(items::source_id.eq(source_id))
            .count()
            .get_result(conn)?;
        Ok((after - before).max(0) as u32)
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<ItemRecord>> {
        self.db.with_conn(|conn| {
            let row = items::table
                .find(id)
                .select(ItemRow::as_select())
                .first(conn)
                .optional()?;
            Ok(row.map(ItemRecord::from))
        })
    }

    pub fn by_material_id(&self, material_id: &str) -> EngineResult<Option<ItemRecord>> {
        self.db.with_conn(|conn| {
            let row = items::table
                .filter(items::material_id.eq(material_id))
                .order(items::fetched_at.desc())
                .select(ItemRow::as_select())
                .first(conn)
                .optional()?;
            Ok(row.map(ItemRecord::from))
        })
    }

    pub fn update_content(
        &self,
        id: &str,
        link: &str,
        title: Option<&str>,
        reading_minutes: u32,
        gist: &str,
        content: &ItemContent,
        signals: &ItemSignals,
        meta: Option<&MaterialMeta>,
    ) -> EngineResult<()> {
        let reader_schema = content.reader.as_ref().map(|r| r.schema());
        let reader_payload = content.reader.as_ref().map(|r| r.payload());
        let signals_json = serde_json::to_string(signals)?;
        let md = content.markdown.as_deref();
        let plain = content.plain.as_deref();
        let meta_json = meta
            .map(serde_json::to_string)
            .transpose()?
            .filter(|s| s != "{}");

        self.db.transaction(|conn| {
            let (existing_title, existing_meta): (String, Option<String>) = items::table
                .find(id)
                .select((items::title, items::meta))
                .first::<(String, Option<String>)>(conn)
                .optional()?
                .ok_or_else(|| EngineError::code("ITEM_NOT_FOUND"))?;
            let next_title = title.filter(|t| !t.trim().is_empty()).unwrap_or(&existing_title);
            let next_meta = meta_json.or(existing_meta);

            diesel::update(items::table.find(id))
                .set((
                    items::link.eq(link),
                    items::title.eq(next_title),
                    items::reading_minutes.eq(reading_minutes as i64),
                    items::gist.eq(gist),
                    items::signals.eq(&signals_json),
                    items::content_reader_schema.eq(reader_schema),
                    items::content_reader.eq(reader_payload),
                    items::content_markdown.eq(md),
                    items::content_plain.eq(plain),
                    items::meta.eq(next_meta.as_deref()),
                ))
                .execute(conn)?;
            Ok(())
        })
    }

    pub fn content(&self, id: &str) -> EngineResult<Option<ItemContent>> {
        self.db.with_conn(|conn| {
            let Some(row) = items::table
                .find(id)
                .select(ItemContentRow::as_select())
                .first(conn)
                .optional()?
            else {
                return Ok(None);
            };
            // Reject only the detached cache, after the fallible SQLite read.
            // The issue's archive and its external projections remain usable.
            let reader =
                ReaderPayload::cached(row.content_reader_schema.as_deref(), row.content_reader);
            if reader.is_none() && row.content_markdown.is_none() && row.content_plain.is_none() {
                return Ok(None);
            }
            Ok(Some(ItemContent {
                reader,
                markdown: row.content_markdown,
                plain: row.content_plain,
            }))
        })
    }

    pub fn meta(&self, id: &str) -> EngineResult<Option<MaterialMeta>> {
        self.db.with_conn(|conn| {
            let raw: Option<Option<String>> = items::table
                .find(id)
                .select(items::meta)
                .first(conn)
                .optional()?;
            match raw.flatten() {
                Some(s) => Ok(Some(serde_json::from_str(&s)?)),
                None => Ok(None),
            }
        })
    }

    pub fn inbox(&self) -> EngineResult<Vec<ItemRecord>> {
        self.db.with_conn(|conn| {
            let rows: Vec<ItemRow> = items::table
                .filter(items::state.eq("undecided"))
                .order((items::published_at.desc(), items::id.asc()))
                .limit(500)
                .select(ItemRow::as_select())
                .load(conn)?;
            Ok(rows.into_iter().map(ItemRecord::from).collect())
        })
    }

    pub fn for_source(&self, source_id: &str) -> EngineResult<Vec<ItemRecord>> {
        self.db.with_conn(|conn| {
            let rows: Vec<ItemRow> = items::table
                .filter(items::source_id.eq(source_id))
                .filter(items::dismissed_at.is_null())
                .order((items::published_at.desc(), items::id.asc()))
                .select(ItemRow::as_select())
                .load(conn)?;
            Ok(rows.into_iter().map(ItemRecord::from).collect())
        })
    }

    pub fn queue(&self) -> EngineResult<Vec<ItemRecord>> {
        self.db.with_conn(|conn| {
            let rows: Vec<ItemRow> = items::table
                .filter(items::state.eq("queued"))
                .order((items::queue_position.asc(), items::id.asc()))
                .select(ItemRow::as_select())
                .load(conn)?;
            Ok(rows.into_iter().map(ItemRecord::from).collect())
        })
    }

    pub fn decide(&self, id: &str, decision: &str) -> EngineResult<ItemRecord> {
        let now = now_iso();
        self.db.transaction(|conn| {
            let mut ts: ItemDecisionTimestamps = items::table
                .find(id)
                .select(ItemDecisionTimestamps::as_select())
                .first(conn)
                .optional()?
                .ok_or_else(|| EngineError::code("ITEM_NOT_FOUND"))?;

            match decision {
                "queue" => {
                    let max_pos: Option<i64> = items::table
                        .filter(items::state.eq("queued"))
                        .select(max(items::queue_position))
                        .first(conn)?;
                    if ts.queued_at.is_none() {
                        ts.queued_at = Some(now);
                    }
                    if ts.queue_position.is_none() {
                        ts.queue_position = Some(max_pos.unwrap_or(-1) + 1);
                    }
                    ts.dismissed_at = None;
                }
                "unqueue" => {
                    ts.queued_at = None;
                    ts.queue_position = None;
                }
                "dismiss" => {
                    if ts.dismissed_at.is_none() {
                        ts.dismissed_at = Some(now);
                    }
                    ts.queued_at = None;
                    ts.queue_position = None;
                }
                "undismiss" => {
                    ts.dismissed_at = None;
                }
                _ => return Err(EngineError::code("IPC_INVALID_DECISION")),
            }

            let next_state = state_of(&ts.queued_at, &ts.dismissed_at, &ts.opened_at, &ts.kept_at);
            diesel::update(items::table.find(id))
                .set((
                    items::queued_at.eq(ts.queued_at.as_deref()),
                    items::queue_position.eq(ts.queue_position),
                    items::dismissed_at.eq(ts.dismissed_at.as_deref()),
                    items::state.eq(next_state),
                ))
                .execute(conn)?;

            let updated = items::table
                .find(id)
                .select(ItemRow::as_select())
                .first(conn)?;
            Ok(ItemRecord::from(updated))
        })
    }

    pub fn reorder(&self, ids: &[String]) -> EngineResult<()> {
        self.db.transaction(|conn| {
            let current = items::table
                .filter(items::state.eq("queued"))
                .select(items::id)
                .load::<String>(conn)?;
            let unique: HashSet<&String> = ids.iter().collect();
            if current.len() != ids.len()
                || unique.len() != ids.len()
                || current.iter().any(|id| !unique.contains(id))
            {
                return Err(EngineError::code("QUEUE_ORDER_MISMATCH"));
            }
            for (pos, id) in ids.iter().enumerate() {
                diesel::update(items::table.find(id))
                    .set(items::queue_position.eq(Some(pos as i64)))
                    .execute(conn)?;
            }
            Ok(())
        })
    }

    pub fn mark_opened(
        &self,
        id: &str,
        material_id: &str,
        restart: bool,
    ) -> EngineResult<ItemRecord> {
        let now = now_iso();
        self.db.transaction(|conn| {
            let mut ts: ItemDecisionTimestamps = items::table
                .find(id)
                .select(ItemDecisionTimestamps::as_select())
                .first(conn)
                .optional()?
                .ok_or_else(|| EngineError::code("ITEM_NOT_FOUND"))?;
            if ts.opened_at.is_none() {
                ts.opened_at = Some(now.clone());
            }
            let next_state = state_of(&ts.queued_at, &ts.dismissed_at, &ts.opened_at, &ts.kept_at);
            diesel::update(items::table.find(id))
                .set((
                    items::opened_at.eq(ts.opened_at.as_deref()),
                    items::material_id.eq(Some(material_id)),
                    items::state.eq(next_state),
                ))
                .execute(conn)?;
            if restart {
                // Completion belongs to the material, like mark_finished. Preserve reading
                // history, queue order, downloaded files and playback preferences.
                diesel::update(items::table.filter(items::material_id.eq(material_id)))
                    .set(items::finished_at.eq(None::<String>))
                    .execute(conn)?;
                diesel::update(media_states::table.find(material_id))
                    .set((
                        media_states::position_sec.eq(0.0),
                        media_states::updated_at.eq(now),
                    ))
                    .execute(conn)?;
            }
            let updated = items::table
                .find(id)
                .select(ItemRow::as_select())
                .first(conn)?;
            Ok(ItemRecord::from(updated))
        })
    }

    pub fn mark_kept(&self, id: &str, material_id: &str) -> EngineResult<ItemRecord> {
        let now = now_iso();
        self.db.transaction(|conn| {
            let mut ts: ItemDecisionTimestamps = items::table
                .find(id)
                .select(ItemDecisionTimestamps::as_select())
                .first(conn)
                .optional()?
                .ok_or_else(|| EngineError::code("ITEM_NOT_FOUND"))?;
            if ts.kept_at.is_none() {
                ts.kept_at = Some(now);
            }
            let next_state = state_of(&ts.queued_at, &ts.dismissed_at, &ts.opened_at, &ts.kept_at);
            diesel::update(items::table.find(id))
                .set((
                    items::kept_at.eq(ts.kept_at.as_deref()),
                    items::material_id.eq(Some(material_id)),
                    items::state.eq(next_state),
                ))
                .execute(conn)?;
            let updated = items::table
                .find(id)
                .select(ItemRow::as_select())
                .first(conn)?;
            Ok(ItemRecord::from(updated))
        })
    }

    pub fn unlink_material(&self, material_id: &str) -> EngineResult<usize> {
        self.db.with_conn(|conn| {
            Ok(
                diesel::update(items::table.filter(items::material_id.eq(material_id)))
                    .set(items::material_id.eq(None::<String>))
                    .execute(conn)?,
            )
        })
    }

    pub fn mark_finished(&self, material_id: &str) -> EngineResult<usize> {
        let now = now_iso();
        self.db.with_conn(|conn| {
            Ok(diesel::update(
                items::table
                    .filter(items::material_id.eq(material_id))
                    .filter(items::finished_at.is_null()),
            )
            .set(items::finished_at.eq(Some(now)))
            .execute(conn)?)
        })
    }

    pub fn search(&self, query: &str) -> EngineResult<Vec<ItemRecord>> {
        let words: Vec<String> = query
            .to_lowercase()
            .split_whitespace()
            .take(8)
            .map(String::from)
            .collect();
        if words.is_empty() {
            return Ok(Vec::new());
        }

        self.db.with_conn(|conn| {
            let mut boxed = items::table.into_boxed();
            for word in &words {
                boxed = boxed.filter(
                    quire_contains(items::title, word)
                        .or(quire_contains(items::source_title, word)),
                );
            }
            let rows: Vec<ItemRow> = boxed
                .order((items::published_at.desc(), items::id.asc()))
                .limit(50)
                .select(ItemRow::as_select())
                .load(conn)?;
            Ok(rows.into_iter().map(ItemRecord::from).collect())
        })
    }

    pub fn remove_undecided_of(&self, source_id: &str) -> EngineResult<usize> {
        self.db.with_conn(|conn| {
            Ok(diesel::delete(
                items::table
                    .filter(items::source_id.eq(source_id))
                    .filter(items::state.eq("undecided")),
            )
            .execute(conn)?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(external_id: &str, title: &str) -> ItemInput {
        ItemInput {
            external_id: external_id.into(),
            title: title.into(),
            link: format!("https://example.test/{external_id}"),
            published_at: "2026-09-10T00:00:00Z".into(),
            gist: "A summary".into(),
            reading_minutes: 3,
            signals: ItemSignals::default(),
            summary_only: true,
            content: None,
            meta: None,
        }
    }

    fn store() -> ItemStore {
        ItemStore::new(Arc::new(Db::open_in_memory().unwrap()))
    }

    #[test]
    fn sync_preserves_decisions_and_refreshes_metadata_per_source() -> EngineResult<()> {
        let items = store();
        let mut a = input("a", "First");
        a.meta = Some(MaterialMeta::default());
        assert_eq!(items.upsert("s", "Notes", "feed", &[a])?, 1);
        let id = item_id_for("s", "a");
        assert!(items.meta(&id)?.is_none());
        items.decide(&id, "queue")?;
        let mut renamed = input("a", "Renamed");
        renamed.meta = Some(MaterialMeta {
            title: Some("Original paper".into()),
            ..Default::default()
        });
        assert_eq!(
            items.upsert("s", "Notes", "feed", &[renamed, input("b", "Other")])?,
            1
        );
        assert_eq!(
            items.meta(&id)?.unwrap().title.as_deref(),
            Some("Original paper")
        );
        assert_eq!(items.queue()?[0].title, "Renamed");
        assert_eq!(
            items.upsert("t", "Letters", "feed", &[input("a", "First")])?,
            1
        );
        assert_eq!(items.inbox()?.len(), 2);
        Ok(())
    }

    #[test]
    fn reorder_requires_exact_queue_and_dismiss_clears_position() -> EngineResult<()> {
        let items = store();
        items.upsert("s", "Notes", "feed", &[input("a", "A"), input("b", "B")])?;
        let a = item_id_for("s", "a");
        let b = item_id_for("s", "b");
        assert_eq!(items.decide(&a, "queue")?.queue_position, Some(0));
        assert_eq!(items.decide(&b, "queue")?.queue_position, Some(1));
        items.reorder(&[b.clone(), a.clone()])?;
        for ids in [
            vec![a.clone()],
            vec![a.clone(), a.clone()],
            vec![a.clone(), "x".into()],
        ] {
            assert_eq!(
                items.reorder(&ids).unwrap_err().to_string(),
                "QUEUE_ORDER_MISMATCH"
            );
        }
        assert_eq!(items.queue()?[0].id, b);
        let dismissed = items.decide(&b, "dismiss")?;
        assert!(dismissed.queued_at.is_none() && dismissed.queue_position.is_none());
        assert!(items.inbox()?.is_empty());
        items.decide(&b, "undismiss")?;
        assert_eq!(items.inbox()?[0].id, b);
        assert!(items.decide("missing", "queue").is_err());
        Ok(())
    }

    #[test]
    fn kept_and_opened_items_stay_decided_when_unqueued_or_unlinked() -> EngineResult<()> {
        let items = store();
        items.upsert("s", "Notes", "feed", &[input("a", "A"), input("b", "B")])?;
        let a = item_id_for("s", "a");
        let b = item_id_for("s", "b");
        let first = items.mark_kept(&a, "m")?;
        assert!(first.opened_at.is_none() && first.kept_at.is_some());
        assert_eq!(items.mark_kept(&a, "n")?.kept_at, first.kept_at);
        items.decide(&a, "queue")?;
        items.decide(&a, "unqueue")?;
        assert_eq!(items.inbox()?[0].id, b);
        let opened = items.mark_opened(&a, "n", false)?;
        assert_eq!(
            items.mark_opened(&a, "m", false)?.opened_at,
            opened.opened_at
        );
        items.mark_opened(&b, "m", false)?;
        assert_eq!(items.mark_finished("m")?, 2);
        assert_eq!(items.mark_finished("m")?, 0);
        assert_eq!(items.unlink_material("m")?, 2);
        assert!(items.get(&a)?.unwrap().material_id.is_none());
        assert!(items.inbox()?.is_empty());
        assert!(items.mark_opened("missing", "m", false).is_err());
        assert!(items.mark_kept("missing", "m").is_err());
        Ok(())
    }

    #[test]
    fn only_read_again_clears_completion_and_rewinds_linked_playback() -> EngineResult<()> {
        use crate::domains::media::{MediaState, MediaStateStore};

        let items = store();
        let media = MediaStateStore::new(items.db.clone());
        items.upsert("s", "Notes", "feed", &[input("a", "A"), input("b", "B")])?;
        let a = item_id_for("s", "a");
        let b = item_id_for("s", "b");
        items.decide(&a, "queue")?;
        let first = items.mark_opened(&a, "m", false)?;
        items.mark_opened(&b, "m", false)?;
        items.mark_finished("m")?;
        media.save(MediaState {
            material_id: "m".into(),
            position_sec: 98.0,
            duration_sec: Some(100.0),
            playback_speed: 1.5,
            updated_at: String::new(),
        })?;
        assert!(items.mark_opened(&a, "m", false)?.finished_at.is_some());
        assert!(items.mark_opened("missing", "m", true).is_err());
        assert_eq!(media.get("m")?.unwrap().position_sec, 98.0);
        assert!(media.list_positions()?.is_empty());
        let restarted = items.mark_opened(&a, "m", true)?;
        assert!(restarted.finished_at.is_none());
        assert!(items.get(&b)?.unwrap().finished_at.is_none());
        assert_eq!(restarted.opened_at, first.opened_at);
        assert_eq!(restarted.queue_position, first.queue_position);
        let state = media.get("m")?.unwrap();
        assert_eq!(state.position_sec, 0.0);
        assert_eq!(state.duration_sec, Some(100.0));
        assert_eq!(state.playback_speed, 1.5);
        assert_eq!(items.mark_finished("m")?, 2);
        Ok(())
    }

    #[test]
    fn search_matches_literal_words_in_all_states_before_limiting_results() -> EngineResult<()> {
        let items = store();
        let mut rows: Vec<_> = (0..210)
            .map(|i| input(&i.to_string(), "100X fooXbar"))
            .collect();
        let mut older = input("older", r"100% Foo_Bar \ ÉTUDE");
        older.published_at = "2025-01-01T00:00:00Z".into();
        rows.push(older);
        items.upsert("s", "Systems Notes", "feed", &rows)?;
        let id = item_id_for("s", "older");
        items.decide(&id, "dismiss")?;
        for query in ["%", "_", "100%", "FOO_bar systems", r"notes \", "étude"] {
            let matches = items.search(query)?;
            assert_eq!(matches.len(), 1, "query {query}");
            assert_eq!(matches[0].id, id);
        }
        assert!(items.search("  ")?.is_empty());
        assert!(items.search("absent notes")?.is_empty());
        assert_eq!(items.search("notes")?.len(), 50);
        Ok(())
    }
}
