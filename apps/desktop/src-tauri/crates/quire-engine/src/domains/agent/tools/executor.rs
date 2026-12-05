use crate::domains::agent::codex::{ToolCall, ToolReply};
use crate::domains::agent::prompts::PAGE_CHARS;
use crate::domains::agent::review::review_artifact;
use crate::domains::feeds::ItemStore;
use crate::domains::materials::model::{MaterialRecord, OpenUrlResult};
use crate::domains::materials::{
    image_urls_of_record, search_hits, AnnotationStore, MaterialStore, SaveArtifactInput,
    UpdateArtifactChange, ARTIFACT_TYPES, MAX_ARTIFACT_SOURCE,
};
use crate::domains::media::ImageCache;
use crate::infra::ids::valid_hex_16;
use crate::infra::time::format_clock;
use crate::ports::EventPublisher;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

pub const REPEAT_LIMIT: usize = 2;
pub const REPEAT_STOP: usize = 12;
pub const CALL_LIMIT: usize = 250;
pub const CALL_STOP: usize = 300;

type ToolExecError = (bool, String);
type JsonMap = serde_json::Map<String, serde_json::Value>;

fn arg_err(msg: impl Into<String>) -> ToolExecError {
    (true, msg.into())
}

fn run_err(msg: impl ToString) -> ToolExecError {
    (false, msg.to_string())
}

fn quote_of(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() > 40 {
        format!("\"{}…\"", chars[..39].iter().collect::<String>())
    } else {
        format!("\"{s}\"")
    }
}

fn page_slice(content: &str, offset: usize) -> Result<serde_json::Value, String> {
    let chars: Vec<char> = content.chars().collect();
    if offset > chars.len() {
        return Err(format!(
            "Offset {offset} is past the end of the text ({} characters).",
            chars.len()
        ));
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

fn bib_fields(mat: Option<&MaterialRecord>, as_material_kind: bool) -> JsonMap {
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

fn read_key(tool: &str, raw: &serde_json::Value) -> Option<String> {
    if !matches!(
        tool,
        "library_search"
            | "library_recent"
            | "material_read"
            | "material_source"
            | "transcript_read_raw"
            | "material_annotations"
            | "inbox_list"
    ) {
        return None;
    }
    let obj = raw.as_object()?;
    let mut cloned = obj.clone();
    if (tool == "material_read" || tool == "material_source" || tool == "transcript_read_raw")
        && !cloned.contains_key("offset")
    {
        cloned.insert("offset".into(), serde_json::json!(0));
    }
    let mut keys: Vec<&String> = cloned.keys().collect();
    keys.sort();
    let pairs: Vec<(&String, &serde_json::Value)> =
        keys.into_iter().map(|k| (k, &cloned[k])).collect();
    Some(format!(
        "{tool} {}",
        serde_json::to_string(&pairs).unwrap_or_default()
    ))
}

fn check_obj(raw: &serde_json::Value, allowed: &[&str]) -> Result<JsonMap, ToolExecError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| arg_err("Arguments must be a JSON object."))?;
    let extra: Vec<&str> = obj
        .keys()
        .map(String::as_str)
        .filter(|k| !allowed.contains(k))
        .collect();
    if !extra.is_empty() {
        return Err(arg_err(format!(
            "Unknown argument(s): {}. Allowed: {}.",
            extra.join(", "),
            allowed.join(", ")
        )));
    }
    Ok(obj.clone())
}

fn check_text(obj: &JsonMap, key: &str, max: usize) -> Result<String, ToolExecError> {
    let s = obj
        .get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| arg_err(format!("\"{key}\" must be a non-empty string.")))?;
    if s.chars().count() > max {
        return Err(arg_err(format!("\"{key}\" is longer than {max} characters.")));
    }
    Ok(s.to_string())
}

fn check_id(obj: &JsonMap, key: &str) -> Result<String, ToolExecError> {
    let s = obj
        .get(key)
        .and_then(|v| v.as_str())
        .filter(|s| valid_hex_16(s))
        .ok_or_else(|| arg_err(format!("\"{key}\" must be a 16-character hex material id.")))?;
    Ok(s.to_string())
}

fn check_offset(obj: &JsonMap) -> Result<usize, ToolExecError> {
    match obj.get("offset") {
        None => Ok(0usize),
        Some(v) => v
            .as_u64()
            .map(|n| n as usize)
            .ok_or_else(|| arg_err("\"offset\" must be a non-negative integer.")),
    }
}

fn artifact_tool_value(saved: &MaterialRecord) -> serde_json::Value {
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

pub(crate) struct TurnExecutionContext {
    seen: Mutex<HashSet<String>>,
    guard_state: Mutex<TurnExecutorState>,
    exec_lock: tokio::sync::Mutex<Option<(String, String)>>,
    store: Arc<MaterialStore>,
    items: ItemStore,
    annotations: AnnotationStore,
    images: ImageCache,
    events: Arc<dyn EventPublisher>,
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

    pub(crate) fn seen_sources(&self) -> Vec<String> {
        self.seen
            .lock()
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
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
                summary: Some(format!("{} refused: too many tool calls in this turn", call.tool)),
                stop_turn: stop,
            });
        }
        let key = read_key(&call.tool, &call.arguments)?;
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
            summary: Some(format!("{} refused: repeated with the same arguments", call.tool)),
            stop_turn: stop,
        })
    }

    pub(crate) async fn execute_one(
        &self,
        call: ToolCall,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let mut cache_guard = self.exec_lock.lock().await;
        match call.tool.as_str() {
            "library_search" => self.exec_library_search(&call.arguments),
            "library_recent" => self.exec_library_recent(&call.arguments),
            "material_read" => self.exec_material_read(&call.arguments),
            "material_source" => self.exec_material_source(&call.arguments, &mut cache_guard).await,
            "material_annotations" => self.exec_material_annotations(&call.arguments),
            "inbox_list" => self.exec_inbox_list(&call.arguments),
            "library_import" => self.exec_library_import(&call.arguments).await,
            "artifact_write" => self.exec_artifact_write(&call.arguments).await,
            "artifact_update" | "artifact_rewrite" => {
                self.exec_artifact_edit(&call.tool, &call.arguments).await
            }
            "transcript_read_raw" => self.exec_transcript_read_raw(&call.arguments),
            "transcript_save_refined" => self.exec_transcript_save_refined(&call.arguments).await,
            other => Err(run_err(format!("Unknown tool {other}."))),
        }
    }

    fn exec_library_search(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["query"])?;
        let query = check_text(&args, "query", 200)?;
        let mat_hits = self.store.search(&query).map_err(run_err)?;
        let item_hits = self.items.search(&query).map_err(run_err)?;
        let merged = search_hits(&query, &mat_hits, &item_hits);
        let mut hits_json = Vec::new();
        for hit in merged.into_iter().take(20) {
            let mut val = serde_json::to_value(&hit).unwrap();
            if hit.kind == "material" {
                self.seen.lock().unwrap().insert(hit.id.clone());
                if let Ok(Some(rec)) = self.store.get(&hit.id) {
                    if let Some(m) = val.as_object_mut() {
                        for (k, v) in bib_fields(Some(&rec), true) {
                            m.insert(k, v);
                        }
                    }
                }
            }
            hits_json.push(val);
        }
        let count = hits_json.len();
        let total_words = query.split_whitespace().count();
        let mut out = serde_json::json!({ "hits": hits_json });
        if total_words > 8 {
            out["note"] =
                serde_json::Value::String("Only the first 8 words of the query were used.".into());
        }
        Ok((
            out,
            format!(
                "library_search {} → {count} hit{}",
                quote_of(&query),
                if count == 1 { "" } else { "s" }
            ),
        ))
    }

    fn exec_library_recent(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["limit"])?;
        let limit = match args.get("limit") {
            None => 20usize,
            Some(v) => {
                let n = v
                    .as_u64()
                    .filter(|&n| (1..=100).contains(&n))
                    .ok_or_else(|| arg_err("\"limit\" must be an integer between 1 and 100."))?;
                n as usize
            }
        };
        let list = self.store.list().map_err(run_err)?;
        let mut materials = Vec::new();
        for summary in list.into_iter().take(limit) {
            self.seen.lock().unwrap().insert(summary.id.clone());
            let rec = self.store.get(&summary.id).ok().flatten();
            let mut m = JsonMap::new();
            m.insert("id".into(), serde_json::json!(summary.id));
            m.insert("title".into(), serde_json::json!(summary.title));
            m.insert("url".into(), serde_json::json!(summary.url));
            m.insert(
                "readingMinutes".into(),
                serde_json::json!(summary.reading_minutes),
            );
            m.insert("origin".into(), serde_json::json!(summary.origin));
            m.insert("kind".into(), serde_json::json!(summary.kind));
            if let Some(b) = summary.byline {
                m.insert("byline".into(), serde_json::json!(b));
            }
            if let Some(p) = summary.published_at {
                m.insert("publishedAt".into(), serde_json::json!(p));
            }
            for (k, v) in bib_fields(rec.as_ref(), false) {
                m.insert(k, v);
            }
            materials.push(serde_json::Value::Object(m));
        }
        let count = materials.len();
        Ok((
            serde_json::json!({ "materials": materials }),
            format!(
                "library_recent → {count} material{}",
                if count == 1 { "" } else { "s" }
            ),
        ))
    }

    fn exec_material_read(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["id", "offset"])?;
        let id = check_id(&args, "id")?;
        let offset = check_offset(&args)?;
        let mat = self.store.get(&id).map_err(run_err)?.ok_or_else(|| {
            run_err(format!(
                "Material {id} is not in the library. Find ids with library_search or library_recent."
            ))
        })?;
        let content = mat
            .artifact_source
            .as_deref()
            .or(mat.markdown.as_deref())
            .or(mat.plain.as_deref())
            .ok_or_else(|| {
                run_err(format!(
                    "Material {id} ({}) has no text to read; it is probably a scanned PDF.",
                    mat.title
                ))
            })?;
        self.seen.lock().unwrap().insert(id.clone());
        let paged = page_slice(content, offset).map_err(run_err)?;
        let mut out = JsonMap::new();
        out.insert("id".into(), serde_json::json!(id));
        out.insert("title".into(), serde_json::json!(mat.title));
        if let Some(ref b) = mat.byline {
            out.insert("byline".into(), serde_json::json!(b));
        }
        out.insert("url".into(), serde_json::json!(mat.url));
        for (k, v) in bib_fields(Some(&mat), false) {
            out.insert(k, v);
        }
        if let Some(po) = paged.as_object() {
            for (k, v) in po {
                out.insert(k.clone(), v.clone());
            }
        }
        Ok((
            serde_json::Value::Object(out),
            format!("material_read {id} @{offset} → {}", quote_of(&mat.title)),
        ))
    }

    async fn exec_material_source(
        &self,
        raw_args: &serde_json::Value,
        cache_guard: &mut Option<(String, String)>,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["id", "offset"])?;
        let id = check_id(&args, "id")?;
        let offset = check_offset(&args)?;
        let mat = self.store.get(&id).map_err(run_err)?.ok_or_else(|| {
            run_err(format!(
                "Material {id} is not in the library. Find ids with library_search or library_recent."
            ))
        })?;
        if mat.capture.is_none() {
            return Err(run_err(format!(
                "Material {id} ({}) has no captured page: it was fetched with capture off, dropped as a file, or is a PDF or an artifact. There is nothing to rebuild from; read it with material_read instead.",
                mat.title
            )));
        }
        self.seen.lock().unwrap().insert(id.clone());
        let text = if let Some((ref cid, ref ctext)) = *cache_guard {
            if cid == &id {
                ctext.clone()
            } else {
                let t = self
                    .store
                    .capture_text(&id)
                    .await
                    .map_err(run_err)?
                    .ok_or_else(|| {
                        run_err(format!(
                            "Material {id} ({}) has a capture record but its page file is missing.",
                            mat.title
                        ))
                    })?;
                *cache_guard = Some((id.clone(), t.clone()));
                t
            }
        } else {
            let t = self
                .store
                .capture_text(&id)
                .await
                .map_err(run_err)?
                .ok_or_else(|| {
                    run_err(format!(
                        "Material {id} ({}) has a capture record but its page file is missing.",
                        mat.title
                    ))
                })?;
            *cache_guard = Some((id.clone(), t.clone()));
            t
        };
        let paged = page_slice(&text, offset).map_err(run_err)?;
        let mut out = JsonMap::new();
        out.insert("id".into(), serde_json::json!(id));
        out.insert("title".into(), serde_json::json!(mat.title));
        out.insert("url".into(), serde_json::json!(mat.url));
        if let Some(po) = paged.as_object() {
            for (k, v) in po {
                out.insert(k.clone(), v.clone());
            }
        }
        Ok((
            serde_json::Value::Object(out),
            format!("material_source {id} @{offset} → {}", quote_of(&mat.title)),
        ))
    }

    fn exec_material_annotations(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["id"])?;
        let id = check_id(&args, "id")?;
        if !self.store.has(&id) {
            return Err(run_err(format!("Material {id} is not in the library.")));
        }
        self.seen.lock().unwrap().insert(id.clone());
        let list = self.annotations.list(&id).map_err(run_err)?;
        let mapped: Vec<serde_json::Value> = list
            .into_iter()
            .map(|a| {
                let mut m = JsonMap::new();
                m.insert("quote".into(), serde_json::json!(a.quote));
                m.insert("kind".into(), serde_json::json!(a.kind));
                m.insert("color".into(), serde_json::json!(a.color));
                m.insert("createdAt".into(), serde_json::json!(a.created_at));
                if let Some(n) = a.note {
                    m.insert("note".into(), serde_json::json!(n));
                }
                serde_json::Value::Object(m)
            })
            .collect();
        let count = mapped.len();
        Ok((
            serde_json::json!({ "annotations": mapped }),
            format!("material_annotations {id} → {count}"),
        ))
    }

    fn exec_inbox_list(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["limit"])?;
        let limit = match args.get("limit") {
            None => 20usize,
            Some(v) => {
                let n = v
                    .as_u64()
                    .filter(|&n| (1..=100).contains(&n))
                    .ok_or_else(|| arg_err("\"limit\" must be an integer between 1 and 100."))?;
                n as usize
            }
        };
        let items: Vec<serde_json::Value> = self
            .items
            .inbox()
            .map_err(run_err)?
            .into_iter()
            .take(limit)
            .map(|i| {
                serde_json::json!({
                    "id": i.id,
                    "title": i.title,
                    "sourceTitle": i.source_title,
                    "gist": i.gist,
                    "link": i.link,
                    "publishedAt": i.published_at,
                })
            })
            .collect();
        let count = items.len();
        Ok((
            serde_json::json!({ "items": items }),
            format!(
                "inbox_list → {count} item{}",
                if count == 1 { "" } else { "s" }
            ),
        ))
    }

    async fn exec_library_import(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["url"])?;
        let url = check_text(&args, "url", 4096)?;
        match self.store.open_url(&url, "web", None).await {
            OpenUrlResult::Ok {
                material, existing, ..
            } => {
                self.seen.lock().unwrap().insert(material.id.clone());
                if existing == Some(true) {
                    return Ok((
                        serde_json::json!({
                            "id": material.id,
                            "title": material.title,
                            "readingMinutes": material.reading_minutes,
                            "existing": true,
                        }),
                        format!(
                            "library_import → {} (already in the library)",
                            quote_of(&material.title)
                        ),
                    ));
                }
                let urls = image_urls_of_record(&material);
                let cache = self.images.clone();
                tokio::spawn(async move {
                    let _ = cache.prefetch(urls, 3).await;
                });
                self.events.library_changed();
                Ok((
                    serde_json::json!({
                        "id": material.id,
                        "title": material.title,
                        "readingMinutes": material.reading_minutes,
                    }),
                    format!("library_import → {}", quote_of(&material.title)),
                ))
            }
            OpenUrlResult::Err { code, message, .. } => {
                Err(run_err(format!("Could not import {url}: {message} ({code})")))
            }
        }
    }

    async fn exec_artifact_write(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(
            raw_args,
            &["title", "type", "language", "content", "markdown", "sources"],
        )?;
        let title = check_text(&args, "title", 200)?;
        let content_key = if !args.contains_key("content") && args.contains_key("markdown") {
            "markdown"
        } else {
            "content"
        };
        let source = check_text(&args, content_key, MAX_ARTIFACT_SOURCE)?;
        let art_type = args
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("markdown")
            .to_string();
        if !ARTIFACT_TYPES.contains(&art_type.as_str()) {
            return Err(arg_err(format!(
                "\"type\" must be one of {}.",
                ARTIFACT_TYPES.join(", ")
            )));
        }
        let language = if args.contains_key("language") {
            Some(check_text(&args, "language", 40)?)
        } else {
            None
        };
        let sources = self.check_sources(args.get("sources"), 1)?;
        let saved = self
            .store
            .save_artifact(SaveArtifactInput {
                title,
                artifact_type: Some(art_type),
                source: Some(source),
                markdown: None,
                language,
                lineage: sources,
            })
            .await
            .map_err(run_err)?;
        self.seen.lock().unwrap().insert(saved.id.clone());
        self.events.library_changed();
        Ok((
            artifact_tool_value(&saved),
            format!("artifact_write {} → {}", quote_of(&saved.title), saved.id),
        ))
    }

    async fn exec_artifact_edit(
        &self,
        tool_name: &str,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let is_update = tool_name == "artifact_update";
        let args = if is_update {
            check_obj(raw_args, &["id", "old_str", "new_str", "sources"])?
        } else {
            check_obj(raw_args, &["id", "content", "title", "sources"])?
        };
        let id = check_id(&args, "id")?;
        let sources = match args.get("sources") {
            Some(v) => Some(self.check_sources(Some(v), 0)?),
            None => None,
        };
        let change = if is_update {
            let old_str = check_text(&args, "old_str", MAX_ARTIFACT_SOURCE)?;
            let new_str = args
                .get("new_str")
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    arg_err(format!(
                        "\"new_str\" must be a string of at most {MAX_ARTIFACT_SOURCE} characters."
                    ))
                })?;
            if new_str.chars().count() > MAX_ARTIFACT_SOURCE {
                return Err(arg_err(format!(
                    "\"new_str\" must be a string of at most {MAX_ARTIFACT_SOURCE} characters."
                )));
            }
            UpdateArtifactChange {
                source: None,
                edit: Some((old_str, new_str.to_string())),
                title: None,
                lineage: sources,
            }
        } else {
            let content = check_text(&args, "content", MAX_ARTIFACT_SOURCE)?;
            let title = if args.contains_key("title") {
                Some(check_text(&args, "title", 200)?)
            } else {
                None
            };
            UpdateArtifactChange {
                source: Some(content),
                edit: None,
                title,
                lineage: sources,
            }
        };
        let saved = self.store.update_artifact(&id, change).await.map_err(run_err)?;
        self.seen.lock().unwrap().insert(saved.id.clone());
        self.events.library_changed();
        let ver = saved.artifact.as_ref().map(|a| a.version).unwrap_or(1);
        Ok((
            artifact_tool_value(&saved),
            format!("{tool_name} {} → {} v{ver}", quote_of(&saved.title), saved.id),
        ))
    }

    fn exec_transcript_read_raw(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["id", "offset"])?;
        let id = check_id(&args, "id")?;
        let offset = check_offset(&args)?;
        let mat = self
            .store
            .get(&id)
            .map_err(run_err)?
            .ok_or_else(|| run_err(format!("Material {id} is not in the library.")))?;
        let raw_cues = self
            .store
            .read_raw_transcript(&id)
            .map_err(run_err)?
            .ok_or_else(|| {
                run_err(format!(
                    "Material {id} ({}) has no raw transcript cues stored.",
                    mat.title
                ))
            })?;
        self.seen.lock().unwrap().insert(id.clone());
        let formatted = raw_cues
            .iter()
            .map(|c| {
                let clock = format_clock(c.start_sec);
                match &c.speaker {
                    Some(sp) if !sp.trim().is_empty() => {
                        format!("[{clock}] {}: {}", sp.trim(), c.text)
                    }
                    _ => format!("[{clock}] {}", c.text),
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        let paged = page_slice(&formatted, offset).map_err(run_err)?;
        let mut out = JsonMap::new();
        out.insert("id".into(), serde_json::json!(id));
        out.insert("title".into(), serde_json::json!(mat.title));
        if let Some(ref b) = mat.byline {
            out.insert("byline".into(), serde_json::json!(b));
        }
        if let Some(ref pub_name) = mat.publication {
            out.insert("publication".into(), serde_json::json!(pub_name));
        }
        out.insert("cueCount".into(), serde_json::json!(raw_cues.len()));
        if offset == 0 {
            if let Ok(Some(notes_view)) = self.store.get_view(&id, "shownotes") {
                if let Some(notes_txt) = notes_view.markdown.or(notes_view.plain) {
                    let snippet: String = notes_txt.chars().take(6000).collect();
                    if !snippet.trim().is_empty() {
                        out.insert("showNotes".into(), serde_json::json!(snippet));
                    }
                }
            }
        }
        if let Some(po) = paged.as_object() {
            for (k, v) in po {
                out.insert(k.clone(), v.clone());
            }
        }
        Ok((
            serde_json::Value::Object(out),
            format!("transcript_read_raw {id} @{offset} → {} cues", raw_cues.len()),
        ))
    }

    async fn exec_transcript_save_refined(
        &self,
        raw_args: &serde_json::Value,
    ) -> Result<(serde_json::Value, String), ToolExecError> {
        let args = check_obj(raw_args, &["id", "markdown"])?;
        let id = check_id(&args, "id")?;
        let markdown = check_text(&args, "markdown", MAX_ARTIFACT_SOURCE)?;
        let updated = self
            .store
            .refine_material_transcript(&id, &markdown)
            .await
            .map_err(run_err)?;
        self.seen.lock().unwrap().insert(updated.id.clone());
        self.events.library_changed();
        let para_count = updated.time_anchors.as_ref().map(|a| a.len()).unwrap_or(0);
        Ok((
            serde_json::json!({
                "id": updated.id,
                "title": updated.title,
                "paragraphs": para_count,
                "transcriptOrigin": "agent_refined",
            }),
            format!(
                "transcript_save_refined {} → {para_count} paragraphs",
                quote_of(&updated.title)
            ),
        ))
    }

    fn check_sources(
        &self,
        raw: Option<&serde_json::Value>,
        min: usize,
    ) -> Result<Vec<String>, ToolExecError> {
        let arr = raw
            .and_then(|v| v.as_array())
            .ok_or_else(|| arg_err(format!("\"sources\" must be {min} to 50 material ids.")))?;
        if arr.len() < min || arr.len() > 50 {
            return Err(arg_err(format!(
                "\"sources\" must be {min} to 50 material ids."
            )));
        }
        let mut ids = Vec::with_capacity(arr.len());
        for item in arr {
            let id = item
                .as_str()
                .filter(|s| valid_hex_16(s))
                .ok_or_else(|| arg_err(format!("\"sources\" must be {min} to 50 material ids.")))?;
            ids.push(id.to_string());
        }
        let seen = self.seen.lock().unwrap();
        let unseen: Vec<&str> = ids
            .iter()
            .map(String::as_str)
            .filter(|id| !seen.contains(*id))
            .collect();
        if !unseen.is_empty() {
            return Err(run_err(format!(
                "These sources were not retrieved during this turn, so they cannot be cited: {}. Read them with material_read (or find them with library_search) first.",
                unseen.join(", ")
            )));
        }
        Ok(ids)
    }
}
