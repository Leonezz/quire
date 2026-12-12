use super::model::{
    AgentContext, AgentSession, AgentSessionSummary, AgentToolRow, AgentTurnRecord,
};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::schema::{agent_sessions, agent_turns};
use crate::infra::db::Db;
use crate::infra::ids::random_hex_16;
use crate::infra::time::now_iso;
use diesel::dsl::count_star;
use diesel::prelude::*;
use std::collections::HashMap;
use std::sync::Arc;

pub struct TurnInput {
    pub role: String,
    pub text: String,
    pub task: Option<String>,
    pub tools: Option<Vec<AgentToolRow>>,
    pub reference_ids: Vec<String>,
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

#[derive(Queryable, Selectable)]
#[diesel(table_name = agent_sessions)]
struct SessionRow {
    id: String,
    title: String,
    context: String,
    thread_id: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Insertable)]
#[diesel(table_name = agent_sessions)]
struct NewSessionRow<'a> {
    id: &'a str,
    title: &'a str,
    context: &'a str,
    thread_id: Option<&'a str>,
    created_at: &'a str,
    updated_at: &'a str,
}

#[derive(Queryable, Selectable)]
#[diesel(table_name = agent_turns)]
struct TurnRow {
    id: String,
    role: String,
    text: String,
    task: Option<String>,
    tools: Option<String>,
    sources: Option<String>,
    status: Option<String>,
    at: String,
}

// The same nullable JSON column stores the user's requested IDs or the
// agent's retrieved sources. Keep these meanings separate on the wire.
impl From<TurnRow> for AgentTurnRecord {
    fn from(row: TurnRow) -> Self {
        let mut sources = row.sources.and_then(|s| serde_json::from_str(&s).ok());
        let reference_ids = if row.role == "user" {
            sources.take().unwrap_or_default()
        } else {
            Vec::new()
        };
        Self {
            id: row.id,
            role: row.role,
            text: row.text,
            task: row.task,
            tools: row.tools.and_then(|s| serde_json::from_str(&s).ok()),
            reference_ids,
            sources,
            status: row.status,
            at: row.at,
        }
    }
}

#[derive(Insertable)]
#[diesel(table_name = agent_turns)]
struct NewTurnRow<'a> {
    id: &'a str,
    session_id: &'a str,
    role: &'a str,
    text: &'a str,
    task: Option<&'a str>,
    tools: Option<&'a str>,
    sources: Option<&'a str>,
    status: Option<&'a str>,
    at: &'a str,
}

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
            let new_row = NewSessionRow {
                id: &id,
                title: clean_title,
                context: &ctx_json,
                thread_id: None,
                created_at: &at,
                updated_at: &at,
            };
            diesel::insert_into(agent_sessions::table)
                .values(&new_row)
                .execute(conn)?;
            Ok(())
        })?;
        self.get(&id)?
            .ok_or_else(|| EngineError::code("SESSION_NOT_FOUND"))
    }

    pub fn list(&self) -> EngineResult<Vec<AgentSessionSummary>> {
        self.db.with_conn(|conn| {
            let sessions: Vec<SessionRow> = agent_sessions::table
                .order((agent_sessions::updated_at.desc(), agent_sessions::id.desc()))
                .select(SessionRow::as_select())
                .load(conn)?;

            let counts: HashMap<String, u32> = agent_turns::table
                .group_by(agent_turns::session_id)
                .select((agent_turns::session_id, count_star()))
                .load::<(String, i64)>(conn)?
                .into_iter()
                .map(|(sid, c)| (sid, c.max(0) as u32))
                .collect();

            Ok(sessions
                .into_iter()
                .map(|row| {
                    let context: AgentContext =
                        serde_json::from_str(&row.context).unwrap_or(AgentContext::Library);
                    let turn_count = counts.get(&row.id).copied().unwrap_or(0);
                    AgentSessionSummary {
                        id: row.id,
                        title: row.title,
                        context,
                        created_at: row.created_at,
                        updated_at: row.updated_at,
                        turn_count,
                    }
                })
                .collect())
        })
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<AgentSession>> {
        self.db.with_conn(|conn| {
            let Some(session_row) = agent_sessions::table
                .find(id)
                .select(SessionRow::as_select())
                .first(conn)
                .optional()?
            else {
                return Ok(None);
            };

            let context: AgentContext =
                serde_json::from_str(&session_row.context).unwrap_or(AgentContext::Library);

            let turn_rows: Vec<TurnRow> = agent_turns::table
                .filter(agent_turns::session_id.eq(id))
                .order((agent_turns::at.asc(), agent_turns::id.asc()))
                .select(TurnRow::as_select())
                .load(conn)?;

            let turns: Vec<AgentTurnRecord> =
                turn_rows.into_iter().map(AgentTurnRecord::from).collect();

            let turn_count = turns.len() as u32;
            Ok(Some(AgentSession {
                id: session_row.id,
                title: session_row.title,
                context,
                created_at: session_row.created_at,
                updated_at: session_row.updated_at,
                turn_count,
                thread_id: session_row.thread_id,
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
            reference_ids: turn.reference_ids,
            sources: turn.sources,
            status: turn.status,
            at: at.clone(),
        };
        self.db.transaction(|conn| {
            let exists = agent_sessions::table
                .find(session_id)
                .select(agent_sessions::id)
                .first::<String>(conn)
                .optional()?;
            if exists.is_none() {
                return Err(EngineError::code("SESSION_NOT_FOUND"));
            }

            let tools_json = record
                .tools
                .as_ref()
                .and_then(|t| serde_json::to_string(t).ok());
            let ids = if record.role == "user" {
                (!record.reference_ids.is_empty()).then_some(&record.reference_ids)
            } else {
                record.sources.as_ref()
            };
            let sources_json = ids.map(serde_json::to_string).transpose()?;
            let new_turn = NewTurnRow {
                id: &record.id,
                session_id,
                role: &record.role,
                text: &record.text,
                task: record.task.as_deref(),
                tools: tools_json.as_deref(),
                sources: sources_json.as_deref(),
                status: record.status.as_deref(),
                at: &record.at,
            };
            diesel::insert_into(agent_turns::table)
                .values(&new_turn)
                .execute(conn)?;
            diesel::update(agent_sessions::table.find(session_id))
                .set(agent_sessions::updated_at.eq(&at))
                .execute(conn)?;
            Ok(record)
        })
    }

    pub fn set_thread(&self, session_id: &str, thread_id: &str) -> EngineResult<()> {
        self.db.with_conn(|conn| {
            let changed = diesel::update(agent_sessions::table.find(session_id))
                .set(agent_sessions::thread_id.eq(Some(thread_id)))
                .execute(conn)?;
            if changed == 0 {
                return Err(EngineError::code("SESSION_NOT_FOUND"));
            }
            Ok(())
        })
    }

    pub fn delete(&self, id: &str) -> EngineResult<()> {
        self.db.transaction(|conn| {
            diesel::delete(agent_turns::table.filter(agent_turns::session_id.eq(id)))
                .execute(conn)?;
            diesel::delete(agent_sessions::table.find(id)).execute(conn)?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_keeps_requested_references_separate_from_retrieved_sources() {
        let store = SessionStore::new(Arc::new(Db::open_in_memory().unwrap()));
        let session = store.create(&AgentContext::Library, "Test").unwrap();
        for (role, reference_ids, sources) in [
            ("user", vec!["0000000000000001".into()], None),
            ("agent", vec![], Some(vec!["0000000000000002".into()])),
            ("user", vec![], None),
        ] {
            let turn = store
                .append_turn(
                    &session.id,
                    TurnInput {
                        role: role.into(),
                        text: "Only the displayed message".into(),
                        task: Some("ask".into()),
                        tools: None,
                        sources,
                        reference_ids,
                        status: None,
                    },
                )
                .unwrap();
            let reloaded = store
                .get(&session.id)
                .unwrap()
                .unwrap()
                .turns
                .into_iter()
                .find(|record| record.id == turn.id)
                .unwrap();
            assert_eq!(turn, reloaded);
            let wire = serde_json::to_value(&reloaded).unwrap();
            assert_eq!(
                wire.get("referenceIds").is_some(),
                !turn.reference_ids.is_empty()
            );
            assert_eq!(wire.get("sources").is_some(), role == "agent");
        }
    }
}
