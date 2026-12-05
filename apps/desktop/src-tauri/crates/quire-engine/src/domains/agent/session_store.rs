use super::model::{
    AgentContext, AgentSession, AgentSessionSummary, AgentToolRow, AgentTurnRecord,
};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::Db;
use crate::infra::ids::random_hex_16;
use crate::infra::time::now_iso;
use rusqlite::{params, OptionalExtension};
use std::sync::Arc;

pub struct TurnInput {
    pub role: String,
    pub text: String,
    pub task: Option<String>,
    pub tools: Option<Vec<AgentToolRow>>,
    pub sources: Option<Vec<String>>,
    pub status: Option<String>,
}

pub fn session_title_for(task: &str, text: &str, material_title: Option<&str>) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if !collapsed.is_empty() {
        let count = collapsed.chars().count();
        if count > 60 {
            let prefix: String = collapsed.chars().take(59).collect();
            return format!("{}…", prefix.trim_end());
        }
        return collapsed;
    }
    let mut chars = task.chars();
    let cap_task = match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => "Ask".into(),
    };
    format!("{cap_task} · {}", material_title.unwrap_or("Library"))
}

const SESSION_COLS: &str = "s.id, s.title, s.context, s.thread_id, s.created_at, s.updated_at, (SELECT COUNT(*) FROM agent_turns t WHERE t.session_id = s.id) AS turn_count";

#[derive(Clone)]
pub struct SessionStore {
    db: Arc<Db>,
}

impl SessionStore {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }

    pub fn create(&self, context: &AgentContext, title: &str) -> EngineResult<AgentSession> {
        let id = random_hex_16();
        let at = now_iso();
        let clean_title = if title.trim().is_empty() {
            "Untitled"
        } else {
            title.trim()
        };
        let ctx_json = serde_json::to_string(context)?;
        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO agent_sessions (id, title, context, thread_id, created_at, updated_at) VALUES (?1, ?2, ?3, NULL, ?4, ?5)",
                params![id, clean_title, ctx_json, at, at],
            )?;
            Ok(())
        })?;
        self.get(&id)?
            .ok_or_else(|| EngineError::code("SESSION_NOT_FOUND"))
    }

    pub fn list(&self) -> EngineResult<Vec<AgentSessionSummary>> {
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {SESSION_COLS} FROM agent_sessions s ORDER BY s.updated_at DESC, s.rowid DESC"
            ))?;
            let rows = stmt.query_map([], |r| {
                let ctx_raw: String = r.get(2)?;
                let context: AgentContext =
                    serde_json::from_str(&ctx_raw).unwrap_or(AgentContext::Library);
                Ok(AgentSessionSummary {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    context,
                    created_at: r.get(4)?,
                    updated_at: r.get(5)?,
                    turn_count: r.get::<_, i64>(6)?.max(0) as u32,
                })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<AgentSession>> {
        struct SessionRow {
            sid: String,
            title: String,
            ctx_raw: String,
            thread_id: Option<String>,
            created_at: String,
            updated_at: String,
            turn_count: i64,
        }
        self.db.with_conn(|conn| {
            let session_row: Option<SessionRow> = conn
                .query_row(
                    &format!("SELECT {SESSION_COLS} FROM agent_sessions s WHERE s.id = ?1"),
                    params![id],
                    |r| {
                        Ok(SessionRow {
                            sid: r.get(0)?,
                            title: r.get(1)?,
                            ctx_raw: r.get(2)?,
                            thread_id: r.get(3)?,
                            created_at: r.get(4)?,
                            updated_at: r.get(5)?,
                            turn_count: r.get(6)?,
                        })
                    },
                )
                .optional()?;
            let Some(SessionRow {
                sid,
                title,
                ctx_raw,
                thread_id,
                created_at,
                updated_at,
                turn_count,
            }) = session_row
            else {
                return Ok(None);
            };
            let context: AgentContext =
                serde_json::from_str(&ctx_raw).unwrap_or(AgentContext::Library);
            let mut stmt = conn.prepare(
                "SELECT id, role, text, task, tools, sources, status, at FROM agent_turns WHERE session_id = ?1 ORDER BY at, rowid",
            )?;
            let turns = stmt
                .query_map(params![id], |r| {
                    let tools_raw: Option<String> = r.get(4)?;
                    let sources_raw: Option<String> = r.get(5)?;
                    Ok(AgentTurnRecord {
                        id: r.get(0)?,
                        role: r.get(1)?,
                        text: r.get(2)?,
                        task: r.get(3)?,
                        tools: tools_raw.and_then(|s| serde_json::from_str(&s).ok()),
                        sources: sources_raw.and_then(|s| serde_json::from_str(&s).ok()),
                        status: r.get(6)?,
                        at: r.get(7)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Some(AgentSession {
                id: sid,
                title,
                context,
                created_at,
                updated_at,
                turn_count: turn_count.max(0) as u32,
                thread_id,
                turns,
            }))
        })
    }

    pub fn append_turn(&self, session_id: &str, turn: TurnInput) -> EngineResult<AgentTurnRecord> {
        let id = random_hex_16();
        let at = now_iso();
        let record = AgentTurnRecord {
            id: id.clone(),
            role: turn.role,
            text: turn.text,
            task: turn.task,
            tools: turn.tools,
            sources: turn.sources,
            status: turn.status,
            at: at.clone(),
        };
        self.db.with_conn(|conn| {
            let exists: Option<i32> = conn
                .query_row(
                    "SELECT 1 FROM agent_sessions WHERE id = ?1",
                    params![session_id],
                    |r| r.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(EngineError::code("SESSION_NOT_FOUND"));
            }
            conn.execute_batch("BEGIN")?;
            let res = (|| -> EngineResult<()> {
                let tools_json = record
                    .tools
                    .as_ref()
                    .and_then(|t| serde_json::to_string(t).ok());
                let sources_json = record
                    .sources
                    .as_ref()
                    .and_then(|s| serde_json::to_string(s).ok());
                conn.execute(
                    "INSERT INTO agent_turns (id, session_id, role, text, task, tools, sources, status, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        record.id,
                        session_id,
                        record.role,
                        record.text,
                        record.task,
                        tools_json,
                        sources_json,
                        record.status,
                        record.at
                    ],
                )?;
                conn.execute(
                    "UPDATE agent_sessions SET updated_at = ?1 WHERE id = ?2",
                    params![at, session_id],
                )?;
                Ok(())
            })();
            match res {
                Ok(()) => {
                    conn.execute_batch("COMMIT")?;
                    Ok(record)
                }
                Err(e) => {
                    let _ = conn.execute_batch("ROLLBACK");
                    Err(e)
                }
            }
        })
    }

    pub fn set_thread(&self, session_id: &str, thread_id: &str) -> EngineResult<()> {
        self.db.with_conn(|conn| {
            let changed = conn.execute(
                "UPDATE agent_sessions SET thread_id = ?1 WHERE id = ?2",
                params![thread_id, session_id],
            )?;
            if changed == 0 {
                return Err(EngineError::code("SESSION_NOT_FOUND"));
            }
            Ok(())
        })
    }

    pub fn delete(&self, id: &str) -> EngineResult<()> {
        self.db.with_conn(|conn| {
            conn.execute_batch("BEGIN")?;
            let res = (|| -> EngineResult<()> {
                conn.execute(
                    "DELETE FROM agent_turns WHERE session_id = ?1",
                    params![id],
                )?;
                conn.execute("DELETE FROM agent_sessions WHERE id = ?1", params![id])?;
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
}
