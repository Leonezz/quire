use super::defs::AGENT_TOOLS;
use super::registry::{ToolExecError, ToolOutput};
use super::types::SourceIds;
use crate::domains::agent::codex::{ToolCall, ToolReply};
use crate::domains::agent::prompts::PAGE_CHARS;
use crate::domains::agent::review::review_artifact;
use crate::domains::feeds::ItemStore;
use crate::domains::materials::model::MaterialRecord;
use crate::domains::materials::{AnnotationStore, MaterialStore};
use crate::domains::media::ImageCache;
use crate::ports::EventPublisher;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

pub const REPEAT_LIMIT: usize = 2;
pub const REPEAT_STOP: usize = 12;
pub const CALL_LIMIT: usize = 250;
pub const CALL_STOP: usize = 300;

pub(crate) type JsonMap = serde_json::Map<String, serde_json::Value>;

pub(crate) fn quote_of(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() > 40 {
        format!("\"{}…\"", chars[..39].iter().collect::<String>())
    } else {
        format!("\"{s}\"")
    }
}

pub(crate) fn page_slice(content: &str, offset: usize) -> Result<serde_json::Value, ToolExecError> {
    let chars: Vec<char> = content.chars().collect();
    if offset > chars.len() {
        return Err(ToolExecError::runtime(format!(
            "Offset {offset} is past the end of the text ({} characters).",
            chars.len()
        )));
    }
    let end = chars.len().min(offset + PAGE_CHARS);
    let slice: String = chars[offset..end].iter().collect();
    let next_offset = if end < chars.len() {
        serde_json::Value::Number(serde_json::Number::from(end))
    } else {
        serde_json::Value::Null
    };
    Ok(serde_json::json!({
        "content": slice,
        "offset": offset,
        "nextOffset": next_offset,
        "totalCharacters": chars.len(),
    }))
}

pub(crate) fn bib_fields(mat: Option<&MaterialRecord>, as_material_kind: bool) -> JsonMap {
    let mut m = JsonMap::new();
    let Some(mat) = mat else { return m };
    let key_name = if as_material_kind {
        "materialKind"
    } else {
        "kind"
    };
    m.insert(
        key_name.into(),
        serde_json::Value::String(mat.kind.clone()),
    );
    if let Some(ref c) = mat.meta.creators {
        if !c.is_empty() {
            let names: Vec<String> = c.iter().map(|x| x.name.clone()).collect();
            m.insert("creators".into(), serde_json::to_value(names).unwrap());
        }
    }
    if let Some(ref p) = mat.meta.publication {
        m.insert("publication".into(), serde_json::Value::String(p.clone()));
    }
    if let Some(ref d) = mat.meta.date {
        m.insert("date".into(), serde_json::Value::String(d.clone()));
    }
    if let Some(ref d) = mat.meta.doi {
        m.insert("doi".into(), serde_json::Value::String(d.clone()));
    }
    if let Some(ref a) = mat.meta.arxiv_id {
        m.insert("arxivId".into(), serde_json::Value::String(a.clone()));
    }
    m
}

pub(crate) fn artifact_tool_value(saved: &MaterialRecord) -> serde_json::Value {
    let art_type = saved
        .artifact
        .as_ref()
        .map(|a| a.artifact_type.as_str())
        .unwrap_or("markdown");
    let version = saved.artifact.as_ref().map(|a| a.version).unwrap_or(1);
    let src = saved
        .artifact_source
        .as_deref()
        .or(saved.markdown.as_deref())
        .unwrap_or("");
    let review = review_artifact(
        art_type,
        &saved.title,
        src,
        saved.lineage.as_deref().unwrap_or(&[]),
    );
    let mut out = serde_json::json!({
        "id": saved.id,
        "title": saved.title,
        "type": art_type,
        "version": version,
    });
    if !review.is_empty() {
        out["review"] = serde_json::to_value(review).unwrap();
        out["next"] = serde_json::Value::String(
            "The artifact is saved. Fix the review notes that apply with artifact_update (one pass), then reply.".into(),
        );
    }
    out
}

#[derive(Default)]
struct TurnExecutorState {
    calls: usize,
    reads: HashMap<String, usize>,
}

pub struct TurnExecutionContext {
    seen: Mutex<HashSet<String>>,
    guard_state: Mutex<TurnExecutorState>,
    exec_lock: tokio::sync::Mutex<Option<(String, String)>>,
    pub(crate) store: Arc<MaterialStore>,
    pub(crate) items: ItemStore,
    pub(crate) annotations: AnnotationStore,
    pub(crate) images: ImageCache,
    pub(crate) events: Arc<dyn EventPublisher>,
}

impl TurnExecutionContext {
    pub(crate) fn new(
        seed: HashSet<String>,
        store: Arc<MaterialStore>,
        items: ItemStore,
        annotations: AnnotationStore,
        images: ImageCache,
        events: Arc<dyn EventPublisher>,
    ) -> Self {
        Self {
            seen: Mutex::new(seed),
            guard_state: Mutex::new(TurnExecutorState::default()),
            exec_lock: tokio::sync::Mutex::new(None),
            store,
            items,
            annotations,
            images,
            events,
        }
    }

    pub(crate) fn mark_seen(&self, id: impl Into<String>) {
        if let Ok(mut s) = self.seen.lock() {
            s.insert(id.into());
        }
    }

    pub(crate) fn seen_sources(&self) -> Vec<String> {
        self.seen
            .lock()
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub(crate) fn verify_seen_sources<const MIN: usize, const MAX: usize>(
        &self,
        sources: SourceIds<MIN, MAX>,
    ) -> Result<Vec<String>, ToolExecError> {
        let ids = sources.into_strings();
        let seen = self.seen.lock().unwrap();
        let unseen: Vec<&str> = ids
            .iter()
            .map(String::as_str)
            .filter(|id| !seen.contains(*id))
            .collect();
        if !unseen.is_empty() {
            return Err(ToolExecError::runtime(format!(
                "These sources were not retrieved during this turn, so they cannot be cited: {}. Read them with material_read (or find them with library_search) first.",
                unseen.join(", ")
            )));
        }
        Ok(ids)
    }

    pub(crate) fn check_guard(&self, call: &ToolCall) -> Option<ToolReply> {
        let mut st = self.guard_state.lock().unwrap();
        st.calls += 1;
        if st.calls > CALL_LIMIT {
            let stop = if st.calls >= CALL_STOP {
                Some(format!(
                    "The agent made {CALL_STOP} tool calls in one turn and was stopped. Ask again with a narrower request."
                ))
            } else {
                None
            };
            let err = format!(
                "This turn has made {} tool calls; at most {CALL_LIMIT} are answered. Stop calling tools and answer with what you have.",
                st.calls
            );
            return Some(ToolReply {
                success: false,
                text: serde_json::json!({ "ok": false, "error": err }).to_string(),
                summary: Some(format!(
                    "{} refused: too many tool calls in this turn",
                    call.tool
                )),
                stop_turn: stop,
            });
        }
        let key = AGENT_TOOLS.read_guard_key(&call.tool, &call.arguments)?;
        let count = st.reads.entry(key).or_insert(0);
        *count += 1;
        if *count <= REPEAT_LIMIT {
            return None;
        }
        let stop = if *count >= REPEAT_STOP {
            Some(format!(
                "The agent called {} with the same arguments {} times without making progress and was stopped.",
                call.tool, *count
            ))
        } else {
            None
        };
        let err = format!(
            "{} was already answered {REPEAT_LIMIT} times with these exact arguments in this turn, and the answer has not changed. Use the result you have.",
            call.tool
        );
        Some(ToolReply {
            success: false,
            text: serde_json::json!({ "ok": false, "error": err }).to_string(),
            summary: Some(format!(
                "{} refused: repeated with the same arguments",
                call.tool
            )),
            stop_turn: stop,
        })
    }

    pub(crate) async fn execute_one(&self, call: ToolCall) -> Result<ToolOutput, ToolExecError> {
        let mut cache_guard = self.exec_lock.lock().await;
        AGENT_TOOLS
            .dispatch(self, &mut cache_guard, &call.tool, call.arguments)
            .await
    }

    pub(crate) async fn handle_call(&self, call: ToolCall) -> ToolReply {
        if let Some(refused) = self.check_guard(&call) {
            return refused;
        }
        let tool_name = call.tool.clone();
        match self.execute_one(call).await {
            Ok(ToolOutput { mut data, summary }) => {
                if let Some(obj) = data.as_object_mut() {
                    obj.insert("ok".into(), serde_json::Value::Bool(true));
                }
                ToolReply {
                    success: true,
                    text: data.to_string(),
                    summary: Some(summary),
                    stop_turn: None,
                }
            }
            Err(ToolExecError {
                is_invalid_args,
                message,
            }) => {
                let prefix = if is_invalid_args {
                    "Invalid arguments: "
                } else {
                    ""
                };
                ToolReply {
                    success: false,
                    text: serde_json::json!({
                        "ok": false,
                        "error": format!("{prefix}{message}")
                    })
                    .to_string(),
                    summary: Some(format!("{tool_name} failed: {message}")),
                    stop_turn: None,
                }
            }
        }
    }
}
