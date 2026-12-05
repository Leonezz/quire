use super::model::{ItemContent, ItemInput, ItemRecord, ItemSignals};
use crate::domains::materials::model::{MaterialMeta, ReaderPayload};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::Db;
use crate::infra::ids::sha256_hex;
use crate::infra::time::now_iso;
use rusqlite::{params, OptionalExtension};
use std::collections::HashSet;
use std::sync::Arc;

const ITEM_COLS: &str = "id, source_id, source_title, source_kind, external_id, title, gist, link, published_at, fetched_at, reading_minutes, signals, summary_only, opened_at, finished_at, queued_at, queue_position, dismissed_at, material_id, introduced_by, kept_at";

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

fn row_to_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<ItemRecord> {
    let signals_raw: String = row.get(11)?;
    let signals: ItemSignals = serde_json::from_str(&signals_raw).unwrap_or_default();
    let summary_int: i64 = row.get(12)?;
    let introduced: Option<String> = row.get(19)?;
    Ok(ItemRecord {
        id: row.get(0)?,
        source_id: row.get(1)?,
        source_title: row.get(2)?,
        source_kind: row.get(3)?,
        title: row.get(5)?,
        gist: row.get(6)?,
        link: row.get(7)?,
        published_at: row.get(8)?,
        fetched_at: row.get(9)?,
        reading_minutes: row.get::<_, i64>(10)?.max(0) as u32,
        signals,
        summary_only: summary_int == 1,
        opened_at: row.get(13)?,
        finished_at: row.get(14)?,
        queued_at: row.get(15)?,
        queue_position: row.get(16)?,
        dismissed_at: row.get(17)?,
        material_id: row.get(18)?,
        introduced_by: introduced.filter(|s| s == "agent"),
        kept_at: row.get(20)?,
    })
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
        let fetched_at = now_iso();
        self.db.with_conn(|conn| {
            let before: i64 = conn.query_row(
                "SELECT COUNT(*) FROM items WHERE source_id = ?1",
                params![source_id],
                |r| r.get(0),
            )?;
            conn.execute_batch("BEGIN")?;
            let res = (|| -> EngineResult<()> {
                let mut stmt = conn.prepare(&format!(
                    "INSERT INTO items ({ITEM_COLS}, state, content_reader_schema, content_reader, content_markdown, content_plain, meta)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'undecided', ?14, ?15, ?16, ?17, ?18)
                     ON CONFLICT (source_id, external_id) DO UPDATE SET
                       source_title = excluded.source_title, title = excluded.title, gist = excluded.gist, link = excluded.link,
                       published_at = excluded.published_at, reading_minutes = excluded.reading_minutes, signals = excluded.signals,
                       summary_only = excluded.summary_only, content_reader_schema = excluded.content_reader_schema,
                       content_reader = excluded.content_reader, content_markdown = excluded.content_markdown,
                       content_plain = excluded.content_plain, meta = excluded.meta"
                ))?;
                for input in inputs {
                    let id = item_id_for(source_id, &input.external_id);
                    let signals_json =
                        serde_json::to_string(&input.signals).unwrap_or_else(|_| "{}".into());
                    let reader_schema = input
                        .content
                        .as_ref()
                        .and_then(|c| c.reader.as_ref().map(|r| r.schema.as_str()));
                    let reader_payload = input
                        .content
                        .as_ref()
                        .and_then(|c| c.reader.as_ref().map(|r| r.payload.as_str()));
                    let md = input.content.as_ref().and_then(|c| c.markdown.as_deref());
                    let plain = input.content.as_ref().and_then(|c| c.plain.as_deref());
                    let meta_json = input
                        .meta
                        .as_ref()
                        .and_then(|m| serde_json::to_string(m).ok())
                        .filter(|s| s != "{}");
                    stmt.execute(params![
                        id,
                        source_id,
                        source_title,
                        source_kind,
                        input.external_id,
                        input.title,
                        input.gist,
                        input.link,
                        input.published_at,
                        fetched_at,
                        input.reading_minutes as i64,
                        signals_json,
                        if input.summary_only { 1i64 } else { 0i64 },
                        reader_schema,
                        reader_payload,
                        md,
                        plain,
                        meta_json,
                    ])?;
                }
                Ok(())
            })();
            match res {
                Ok(()) => conn.execute_batch("COMMIT")?,
                Err(err) => {
                    let _ = conn.execute_batch("ROLLBACK");
                    return Err(err);
                }
            }
            let after: i64 = conn.query_row(
                "SELECT COUNT(*) FROM items WHERE source_id = ?1",
                params![source_id],
                |r| r.get(0),
            )?;
            Ok((after - before).max(0) as u32)
        })
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<ItemRecord>> {
        self.db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    &format!("SELECT {ITEM_COLS} FROM items WHERE id = ?1"),
                    params![id],
                    row_to_item,
                )
                .optional()?)
        })
    }

    pub fn by_material_id(&self, material_id: &str) -> EngineResult<Option<ItemRecord>> {
        self.db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    &format!(
                        "SELECT {ITEM_COLS} FROM items WHERE material_id = ?1 ORDER BY fetched_at DESC LIMIT 1"
                    ),
                    params![material_id],
                    row_to_item,
                )
                .optional()?)
        })
    }

    pub fn update_content(
        &self,
        id: &str,
        link: &str,
        reading_minutes: u32,
        gist: &str,
        content: &ItemContent,
        meta: Option<&MaterialMeta>,
    ) -> EngineResult<()> {
        let reader_schema = content.reader.as_ref().map(|r| r.schema.as_str());
        let reader_payload = content.reader.as_ref().map(|r| r.payload.as_str());
        let md = content.markdown.as_deref();
        let plain = content.plain.as_deref();
        let meta_json = meta
            .and_then(|m| serde_json::to_string(m).ok())
            .filter(|s| s != "{}");
        self.db.with_conn(|conn| {
            conn.execute(
                "UPDATE items SET link = ?1, reading_minutes = ?2, gist = ?3,
                 content_reader_schema = ?4, content_reader = ?5, content_markdown = ?6,
                 content_plain = ?7, meta = COALESCE(?8, meta)
                 WHERE id = ?9",
                params![
                    link,
                    reading_minutes as i64,
                    gist,
                    reader_schema,
                    reader_payload,
                    md,
                    plain,
                    meta_json,
                    id,
                ],
            )?;
            Ok(())
        })
    }

    pub fn content(&self, id: &str) -> EngineResult<Option<ItemContent>> {
        struct RawContentRow {
            schema: Option<String>,
            payload: Option<String>,
            markdown: Option<String>,
            plain: Option<String>,
        }
        self.db.with_conn(|conn| {
            let row: Option<RawContentRow> = conn
                .query_row(
                    "SELECT content_reader_schema, content_reader, content_markdown, content_plain FROM items WHERE id = ?1",
                    params![id],
                    |r| {
                        Ok(RawContentRow {
                            schema: r.get(0)?,
                            payload: r.get(1)?,
                            markdown: r.get(2)?,
                            plain: r.get(3)?,
                        })
                    },
                )
                .optional()?;
            let Some(RawContentRow {
                schema,
                payload,
                markdown,
                plain,
            }) = row
            else {
                return Ok(None);
            };
            let reader = match (schema.as_deref(), payload) {
                (Some("reader.document.v1" | "reader.document.v2"), Some(p)) => {
                    Some(ReaderPayload {
                        schema: schema.unwrap(),
                        payload: p,
                    })
                }
                _ => None,
            };
            if reader.is_none() && markdown.is_none() && plain.is_none() {
                return Ok(None);
            }
            Ok(Some(ItemContent {
                reader,
                markdown,
                plain,
            }))
        })
    }

    pub fn meta(&self, id: &str) -> EngineResult<Option<MaterialMeta>> {
        self.db.with_conn(|conn| {
            let raw: Option<Option<String>> = conn
                .query_row("SELECT meta FROM items WHERE id = ?1", params![id], |r| {
                    r.get(0)
                })
                .optional()?;
            match raw.flatten() {
                Some(s) => Ok(Some(serde_json::from_str(&s)?)),
                None => Ok(None),
            }
        })
    }

    pub fn inbox(&self) -> EngineResult<Vec<ItemRecord>> {
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {ITEM_COLS} FROM items WHERE state = 'undecided' ORDER BY published_at DESC, id LIMIT 500"
            ))?;
            let rows = stmt.query_map([], row_to_item)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn queue(&self) -> EngineResult<Vec<ItemRecord>> {
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {ITEM_COLS} FROM items WHERE state = 'queued' ORDER BY queue_position ASC, id"
            ))?;
            let rows = stmt.query_map([], row_to_item)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    fn refresh_state(conn: &rusqlite::Connection, id: &str) -> EngineResult<()> {
        let (queued, dismissed, opened, kept): (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = conn.query_row(
            "SELECT queued_at, dismissed_at, opened_at, kept_at FROM items WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let state = state_of(&queued, &dismissed, &opened, &kept);
        conn.execute(
            "UPDATE items SET state = ?1 WHERE id = ?2",
            params![state, id],
        )?;
        Ok(())
    }

    pub fn decide(&self, id: &str, decision: &str) -> EngineResult<ItemRecord> {
        let now = now_iso();
        self.db.with_conn(|conn| {
            let exists: Option<i32> = conn
                .query_row("SELECT 1 FROM items WHERE id = ?1", params![id], |r| {
                    r.get(0)
                })
                .optional()?;
            if exists.is_none() {
                return Err(EngineError::code("ITEM_NOT_FOUND"));
            }
            match decision {
                "queue" => {
                    let max: Option<i64> = conn.query_row(
                        "SELECT MAX(queue_position) FROM items WHERE state = 'queued'",
                        [],
                        |r| r.get(0),
                    )?;
                    conn.execute(
                        "UPDATE items SET queued_at = COALESCE(queued_at, ?1), queue_position = COALESCE(queue_position, ?2), dismissed_at = NULL WHERE id = ?3",
                        params![now, max.unwrap_or(-1) + 1, id],
                    )?;
                }
                "unqueue" => {
                    conn.execute(
                        "UPDATE items SET queued_at = NULL, queue_position = NULL WHERE id = ?1",
                        params![id],
                    )?;
                }
                "dismiss" => {
                    conn.execute(
                        "UPDATE items SET dismissed_at = COALESCE(dismissed_at, ?1), queued_at = NULL, queue_position = NULL WHERE id = ?2",
                        params![now, id],
                    )?;
                }
                "undismiss" => {
                    conn.execute(
                        "UPDATE items SET dismissed_at = NULL WHERE id = ?1",
                        params![id],
                    )?;
                }
                _ => return Err(EngineError::code("IPC_INVALID_DECISION")),
            }
            Self::refresh_state(conn, id)?;
            Ok(conn.query_row(
                &format!("SELECT {ITEM_COLS} FROM items WHERE id = ?1"),
                params![id],
                row_to_item,
            )?)
        })
    }

    pub fn reorder(&self, ids: &[String]) -> EngineResult<()> {
        let current: Vec<String> = self.queue()?.into_iter().map(|i| i.id).collect();
        let unique: HashSet<&String> = ids.iter().collect();
        let same = current.len() == ids.len()
            && unique.len() == ids.len()
            && ids.iter().all(|id| current.contains(id));
        if !same {
            return Err(EngineError::code("QUEUE_ORDER_MISMATCH"));
        }
        self.db.with_conn(|conn| {
            conn.execute_batch("BEGIN")?;
            let res = (|| -> EngineResult<()> {
                let mut stmt =
                    conn.prepare("UPDATE items SET queue_position = ?1 WHERE id = ?2")?;
                for (pos, id) in ids.iter().enumerate() {
                    stmt.execute(params![pos as i64, id])?;
                }
                Ok(())
            })();
            match res {
                Ok(()) => {
                    conn.execute_batch("COMMIT")?;
                    Ok(())
                }
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK");
                    Err(e)
                }
            }
        })
    }

    pub fn mark_opened(&self, id: &str, material_id: &str) -> EngineResult<ItemRecord> {
        let now = now_iso();
        self.db.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE items SET opened_at = COALESCE(opened_at, ?1), material_id = ?2 WHERE id = ?3",
                params![now, material_id, id],
            )?;
            if changed == 0 {
                return Err(EngineError::code("ITEM_NOT_FOUND"));
            }
            Self::refresh_state(conn, id)?;
            Ok(conn.query_row(
                &format!("SELECT {ITEM_COLS} FROM items WHERE id = ?1"),
                params![id],
                row_to_item,
            )?)
        })
    }

    pub fn mark_kept(&self, id: &str, material_id: &str) -> EngineResult<ItemRecord> {
        let now = now_iso();
        self.db.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE items SET kept_at = COALESCE(kept_at, ?1), material_id = ?2 WHERE id = ?3",
                params![now, material_id, id],
            )?;
            if changed == 0 {
                return Err(EngineError::code("ITEM_NOT_FOUND"));
            }
            Self::refresh_state(conn, id)?;
            Ok(conn.query_row(
                &format!("SELECT {ITEM_COLS} FROM items WHERE id = ?1"),
                params![id],
                row_to_item,
            )?)
        })
    }

    pub fn unlink_material(&self, material_id: &str) -> EngineResult<usize> {
        self.db.with_conn(|conn| {
            Ok(conn.execute(
                "UPDATE items SET material_id = NULL WHERE material_id = ?1",
                params![material_id],
            )?)
        })
    }

    pub fn mark_finished(&self, material_id: &str) -> EngineResult<usize> {
        let now = now_iso();
        self.db.with_conn(|conn| {
            Ok(conn.execute(
                "UPDATE items SET finished_at = ?1 WHERE material_id = ?2 AND finished_at IS NULL",
                params![now, material_id],
            )?)
        })
    }

    pub fn search(&self, query: &str) -> EngineResult<Vec<ItemRecord>> {
        let words: Vec<String> = query
            .to_lowercase()
            .split_whitespace()
            .filter(|w| !w.is_empty())
            .take(8)
            .map(String::from)
            .collect();
        if words.is_empty() {
            return Ok(Vec::new());
        }
        let clauses: Vec<String> = (0..words.len())
            .map(|i| {
                let p1 = i * 2 + 1;
                let p2 = i * 2 + 2;
                format!(
                    "(LOWER(title) LIKE ?{p1} ESCAPE '\\' OR LOWER(source_title) LIKE ?{p2} ESCAPE '\\')"
                )
            })
            .collect();
        let sql = format!(
            "SELECT {ITEM_COLS} FROM items WHERE {} ORDER BY published_at DESC LIMIT 50",
            clauses.join(" AND ")
        );
        let mut bind_values: Vec<String> = Vec::with_capacity(words.len() * 2);
        for word in words {
            let escaped = word
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            let pat = format!("%{escaped}%");
            bind_values.push(pat.clone());
            bind_values.push(pat);
        }
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(&sql)?;
            let params_refs: Vec<&dyn rusqlite::ToSql> = bind_values
                .iter()
                .map(|s| s as &dyn rusqlite::ToSql)
                .collect();
            let rows = stmt.query_map(params_refs.as_slice(), row_to_item)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn remove_undecided_of(&self, source_id: &str) -> EngineResult<usize> {
        self.db.with_conn(|conn| {
            Ok(conn.execute(
                "DELETE FROM items WHERE source_id = ?1 AND state = 'undecided'",
                params![source_id],
            )?)
        })
    }
}
