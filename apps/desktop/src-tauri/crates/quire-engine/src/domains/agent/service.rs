use super::codex::{
    CodexAccount, CodexClient, ToolCall, ToolCallHandler, ToolProgress, TurnOptions, TurnOutcome,
};
use super::model::{
    AgentAttachment, AgentContext, AgentEvent, AgentModelInfo, AgentRequest, AgentResult, AgentRun,
    AgentStatus, AgentToolRow,
};
use super::prompts::{build_prompt, material_text, ReferenceExcerpt, PAGE_CHARS};
use super::session_store::{session_title_for, SessionStore, TurnInput};
use super::tools::{agent_tools, apply_tool_progress, TurnExecutionContext};
use crate::domains::feeds::ItemStore;
use crate::domains::materials::model::MaterialRecord;
use crate::domains::materials::{AnnotationStore, MaterialStore};
use crate::domains::media::ImageCache;
use crate::domains::settings::SettingsStore;
use crate::infra::ids::valid_hex_16;
use crate::infra::time::now_iso;
use crate::ports::{EventPublisher, HostShell};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use tokio::sync::oneshot;

pub const QUIT_MESSAGE: &str = "Stopped: Quire quit while the agent was answering.";
const MAX_REFERENCES: usize = 8;

static ARTIFACT_WRITE_SUMMARY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^artifact_write .* → ([a-f0-9]{16})$").unwrap());
static MATERIAL_HEX_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[a-f0-9]{16}\b").unwrap());

#[derive(Clone)]
struct ActiveRun {
    key: u64,
    session_id: String,
    turn_id: Option<String>,
    thread_id: Option<String>,
    task: String,
    prompt: String,
    reference_ids: Vec<String>,
    answer: String,
    tools: Vec<AgentToolRow>,
    started_at: String,
    interrupt_requested: bool,
}

fn resolve_references(
    ids: &mut Vec<String>,
    current: Option<&MaterialRecord>,
    lookup: impl Fn(&str) -> Option<MaterialRecord>,
) -> Result<Vec<ReferenceExcerpt>, &'static str> {
    if ids.len() > MAX_REFERENCES {
        return Err("Attach up to 8 library references per message.");
    }
    if !ids.iter().all(|id| valid_hex_16(id)) {
        return Err("Invalid library reference.");
    }
    let mut seen = HashSet::new();
    ids.retain(|id| seen.insert(id.clone()));
    // The current article is already in the prompt. Keep its chip in history,
    // but spend the shared page budget on each distinct article only once.
    let others: Vec<_> = ids
        .iter()
        .filter(|id| current.is_none_or(|m| &m.id != *id))
        .collect();
    let limit = PAGE_CHARS / (others.len() + usize::from(current.is_some())).max(1);
    others
        .into_iter()
        .map(|id| {
            let material = lookup(id)
                .ok_or("A referenced article is no longer available. Remove it and try again.")?;
            Ok(ReferenceExcerpt::new(&material, limit))
        })
        .collect()
}

fn user_turn_text(request: &AgentRequest) -> String {
    if request.attachments.is_empty() {
        return request.text.clone();
    }
    let names = request
        .attachments
        .iter()
        .map(|a| format!("[{}]", a.name))
        .collect::<Vec<_>>()
        .join(" ");
    if request.text.trim().is_empty() {
        names
    } else {
        format!("{}\n{names}", request.text.trim())
    }
}

fn prompt_sources(
    request: &AgentRequest,
    material: Option<&MaterialRecord>,
    references: &[ReferenceExcerpt],
) -> HashSet<String> {
    let mut seed: HashSet<_> = references
        .iter()
        .filter(|r| !r.content.trim().is_empty())
        .map(|r| r.id.clone())
        .collect();
    if let Some(m) = material {
        if !matches!(request.task.as_str(), "rebuild" | "cleanup_transcript")
            && material_text(m).is_some()
        {
            seed.insert(m.id.clone());
        }
    }
    seed
}

fn account_label(acc: &CodexAccount) -> String {
    if acc.account_type == "chatgpt" {
        if let Some(ref email) = acc.email {
            if !email.is_empty() {
                return email.clone();
            }
        }
        if let Some(ref plan) = acc.plan_type {
            if !plan.is_empty() {
                return format!("ChatGPT {plan}");
            }
        }
        return "ChatGPT".into();
    }
    if acc.account_type == "apiKey" {
        return "API key".into();
    }
    acc.account_type.clone()
}

pub struct AgentServiceDeps {
    pub runtime: tokio::runtime::Handle,
    pub client: Arc<CodexClient>,
    pub store: Arc<MaterialStore>,
    pub sessions: SessionStore,
    pub items: ItemStore,
    pub annotations: AnnotationStore,
    pub images: ImageCache,
    pub user_data: PathBuf,
    pub settings: Arc<SettingsStore>,
    pub events: Arc<dyn EventPublisher>,
    pub shell: Arc<dyn HostShell>,
}

pub struct AgentService {
    runtime: tokio::runtime::Handle,
    client: Arc<CodexClient>,
    store: Arc<MaterialStore>,
    sessions: SessionStore,
    items: ItemStore,
    annotations: AnnotationStore,
    images: ImageCache,
    user_data: PathBuf,
    settings: Arc<SettingsStore>,
    events: Arc<dyn EventPublisher>,
    shell: Arc<dyn HostShell>,
    runs: Mutex<HashMap<String, ActiveRun>>,
    next_key: Mutex<u64>,
}

impl AgentService {
    pub fn new(deps: AgentServiceDeps) -> Self {
        Self {
            runtime: deps.runtime,
            client: deps.client,
            store: deps.store,
            sessions: deps.sessions,
            items: deps.items,
            annotations: deps.annotations,
            images: deps.images,
            user_data: deps.user_data,
            settings: deps.settings,
            events: deps.events,
            shell: deps.shell,
            runs: Mutex::new(HashMap::new()),
            next_key: Mutex::new(1),
        }
    }

    pub async fn list_models(&self) -> Vec<AgentModelInfo> {
        match self.client.models().await {
            Ok(models) => models,
            Err(err) => {
                tracing::debug!(target: "codex", code = %err.code, "model/list unavailable: {}", err.message);
                Vec::new()
            }
        }
    }

    fn prepare_attachments(&self, attachments: &[AgentAttachment]) -> (Vec<PathBuf>, String) {
        if attachments.is_empty() {
            return (Vec::new(), String::new());
        }
        use base64::Engine;
        let dir = self.user_data.join("agent-attachments");
        let _ = fs::create_dir_all(&dir);
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let mut image_paths = Vec::new();
        let mut file_notes = Vec::new();

        for (idx, att) in attachments.iter().enumerate() {
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(att.data_base64.trim()) else {
                continue;
            };
            let safe_name: String = att
                .name
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
                .take(80)
                .collect();
            let safe_name = if safe_name.is_empty() {
                format!("attachment-{idx}")
            } else {
                safe_name
            };
            let path = dir.join(format!("{stamp}-{idx}-{safe_name}"));
            if fs::write(&path, &bytes).is_err() {
                continue;
            }
            if att.media_type.starts_with("image/") {
                image_paths.push(path);
            } else if bytes.len() <= 64 * 1024 {
                if let Ok(text) = std::str::from_utf8(&bytes) {
                    file_notes.push(format!(
                        "<attached_file name=\"{}\" mediaType=\"{}\" path=\"{}\">\n{}\n</attached_file>",
                        att.name,
                        att.media_type,
                        path.display(),
                        text
                    ));
                } else {
                    file_notes.push(format!(
                        "<attached_file name=\"{}\" mediaType=\"{}\" path=\"{}\" bytes=\"{}\" />",
                        att.name,
                        att.media_type,
                        path.display(),
                        bytes.len()
                    ));
                }
            } else {
                file_notes.push(format!(
                    "<attached_file name=\"{}\" mediaType=\"{}\" path=\"{}\" bytes=\"{}\" />",
                    att.name,
                    att.media_type,
                    path.display(),
                    bytes.len()
                ));
            }
        }
        let extra = if file_notes.is_empty() {
            String::new()
        } else {
            format!("\n\nAttached files:\n{}", file_notes.join("\n\n"))
        };
        (image_paths, extra)
    }

    pub async fn status(&self) -> AgentStatus {
        let running = self.runs.lock().map(|r| r.len() as u32).unwrap_or(0);
        let version = match self.client.version().await {
            Ok(v) => v,
            Err(e) => {
                return AgentStatus {
                    available: false,
                    version: None,
                    account: None,
                    reason: Some(e.message),
                    running,
                }
            }
        };
        match self.client.status_account().await {
            Ok(Some(acc)) => AgentStatus {
                available: true,
                version: Some(version),
                account: Some(account_label(&acc)),
                reason: None,
                running,
            },
            Ok(None) => AgentStatus {
                available: true,
                version: Some(version),
                account: None,
                reason: Some("Sign in to ChatGPT to use the agent.".into()),
                running,
            },
            Err(e) => {
                let is_init = e.code.starts_with("APP_SERVER");
                AgentStatus {
                    available: !is_init,
                    version: Some(version),
                    account: None,
                    reason: Some(if is_init {
                        format!("codex app-server did not start: {}", e.message)
                    } else {
                        format!("Could not read the account: {}", e.message)
                    }),
                    running,
                }
            }
        }
    }

    pub async fn login(&self) -> AgentStatus {
        let outcome: Result<(), String> = async {
            let auth_url = self.client.login().await.map_err(|e| e.message)?;
            if !auth_url.starts_with("https://") {
                return Err("Refusing to open a non-https login URL.".into());
            }
            self.shell
                .open_external_url(&auth_url)
                .map_err(|e| e.to_string())?;
            self.client.wait_for_account().await.map_err(|e| e.message)?;
            Ok(())
        }
        .await;
        let mut st = self.status().await;
        if let Err(reason) = outcome {
            st.reason = Some(reason);
        }
        st
    }

    pub async fn ask(self: &Arc<Self>, mut request: AgentRequest) -> AgentResult {
        let material = match &request.context {
            AgentContext::Library => None,
            AgentContext::Material { material_id }
            | AgentContext::Selection { material_id, .. } => match self.store.get(material_id) {
                Ok(Some(m)) => Some(m),
                _ => {
                    return AgentResult::Err {
                        ok: false,
                        code: "TURN_FAILED".into(),
                        message: format!("Material {material_id} is not in the library."),
                    }
                }
            },
        };

        if let Some(ref sid) = request.session_id {
            if self.runs.lock().unwrap().contains_key(sid) {
                return AgentResult::Err {
                    ok: false,
                    code: "TURN_RUNNING".into(),
                    message:
                        "The agent is still answering in this conversation; wait for it or stop it."
                            .into(),
                };
            }
        }

        let references =
            match resolve_references(&mut request.reference_ids, material.as_ref(), |id| {
                self.store.get(id).ok().flatten()
            }) {
                Ok(references) => references,
                Err(message) => {
                    return AgentResult::Err {
                        ok: false,
                        code: "TURN_FAILED".into(),
                        message: message.into(),
                    }
                }
            };
        let session = match &request.session_id {
            Some(sid) => match self.sessions.get(sid) {
                Ok(Some(s)) => s,
                _ => {
                    return AgentResult::Err {
                        ok: false,
                        code: "TURN_FAILED".into(),
                        message: format!("Session {sid} no longer exists; start a new one."),
                    }
                }
            },
            None => {
                let title = session_title_for(
                    &request.task,
                    &request.text,
                    material
                        .as_ref()
                        .map(|m| m.title.as_str())
                        .or_else(|| references.first().map(|r| r.title.as_str())),
                );
                match self.sessions.create(&request.context, &title) {
                    Ok(s) => s,
                    Err(msg) => {
                        return AgentResult::Err {
                            ok: false,
                            code: "TURN_FAILED".into(),
                            message: msg.to_string(),
                        }
                    }
                }
            }
        };

        let library = if material.is_none() && references.is_empty() {
            self.store.list().unwrap_or_default()
        } else {
            Vec::new()
        };
        let (attached_images, attached_files_text) = self.prepare_attachments(&request.attachments);
        let mut prompt = build_prompt(&request, &library, material.as_ref(), &references);
        if !attached_files_text.is_empty() {
            prompt.push_str(&attached_files_text);
        }
        let cwd = self.user_data.join("agent");
        let _ = fs::create_dir_all(&cwd);

        let stored_user_text = user_turn_text(&request);
        let key = {
            let mut runs = self.runs.lock().unwrap();
            if runs.contains_key(&session.id) {
                return AgentResult::Err {
                    ok: false,
                    code: "TURN_RUNNING".into(),
                    message:
                        "The agent is still answering in this conversation; wait for it or stop it."
                            .into(),
                };
            }
            let mut nk = self.next_key.lock().unwrap();
            let k = *nk;
            *nk += 1;
            runs.insert(
                session.id.clone(),
                ActiveRun {
                    key: k,
                    session_id: session.id.clone(),
                    turn_id: None,
                    thread_id: None,
                    task: request.task.clone(),
                    prompt: stored_user_text.clone(),
                    reference_ids: request.reference_ids.clone(),
                    answer: String::new(),
                    tools: Vec::new(),
                    started_at: now_iso(),
                    interrupt_requested: false,
                },
            );
            k
        };

        let _ = self.sessions.append_turn(
            &session.id,
            TurnInput {
                role: "user".into(),
                text: stored_user_text,
                task: Some(request.task.clone()),
                tools: None,
                reference_ids: request.reference_ids.clone(),
                sources: None,
                status: None,
            },
        );
        self.events.sessions_changed();

        let seed = prompt_sources(&request, material.as_ref(), &references);
        let exec_ctx = Arc::new(TurnExecutionContext::new(
            seed,
            self.store.clone(),
            self.items.clone(),
            self.annotations.clone(),
            self.images.clone(),
            self.events.clone(),
        ));

        let exec_for_handler = exec_ctx.clone();
        let on_tool_call: ToolCallHandler = Arc::new(move |call: ToolCall| {
            let ctx = exec_for_handler.clone();
            Box::pin(async move { ctx.handle_call(call).await })
        });

        let (settle_tx, settle_rx) = oneshot::channel::<AgentResult>();
        let settle_slot = Arc::new(Mutex::new(Some(settle_tx)));

        let cur_settings = self.settings.get();
        let model = cur_settings.agent_model;
        let effort = cur_settings.agent_reasoning_effort;
        let sandbox_mode = cur_settings.agent_sandbox_mode;
        let thread_id = request.thread_id.clone().or(session.thread_id.clone());
        let session_id = session.id.clone();

        let svc_started = self.clone();
        let sid_started = session_id.clone();
        let settle_started = settle_slot.clone();
        let on_started = Box::new(move |tid: String, turn_id: String| {
            let mut intr = false;
            if let Ok(mut runs) = svc_started.runs.lock() {
                if let Some(r) = runs.get_mut(&sid_started) {
                    if r.key == key {
                        r.thread_id = Some(tid.clone());
                        r.turn_id = Some(turn_id.clone());
                        intr = r.interrupt_requested;
                    }
                }
            }
            svc_started.events.agent_event(&AgentEvent::Started {
                session_id: sid_started.clone(),
                thread_id: tid.clone(),
                turn_id: turn_id.clone(),
            });
            if intr {
                let c = svc_started.client.clone();
                svc_started.runtime.spawn(async move {
                    let _ = c.interrupt(&tid).await;
                });
            }
            if let Ok(mut slot) = settle_started.lock() {
                if let Some(tx) = slot.take() {
                    let _ = tx.send(AgentResult::Ok {
                        ok: true,
                        session_id: sid_started.clone(),
                        turn_id,
                    });
                }
            }
        });

        let svc_delta = self.clone();
        let sid_delta = session_id.clone();
        let on_delta = Box::new(move |delta: String| {
            let mut active_turn = None;
            if let Ok(mut runs) = svc_delta.runs.lock() {
                if let Some(r) = runs.get_mut(&sid_delta) {
                    if r.key == key {
                        r.answer.push_str(&delta);
                        active_turn = r.turn_id.clone();
                    }
                }
            }
            if let Some(turn_id) = active_turn {
                svc_delta.events.agent_event(&AgentEvent::Delta {
                    session_id: sid_delta.clone(),
                    turn_id,
                    delta,
                });
            }
        });

        let svc_tool = self.clone();
        let sid_tool = session_id.clone();
        let on_tool = Box::new(move |progress: ToolProgress| {
            let mut active_turn = None;
            if let Ok(mut runs) = svc_tool.runs.lock() {
                if let Some(r) = runs.get_mut(&sid_tool) {
                    if r.key == key {
                        r.tools = apply_tool_progress(&r.tools, &progress);
                        active_turn = r.turn_id.clone();
                    }
                }
            }
            if let Some(turn_id) = active_turn {
                svc_tool.events.agent_event(&AgentEvent::Tool {
                    session_id: sid_tool.clone(),
                    turn_id,
                    name: progress.tool,
                    status: progress.status,
                    summary: progress.summary,
                });
            }
        });

        let svc_bg = self.clone();
        self.runtime.spawn(async move {
            let outcome = svc_bg
                .client
                .run_turn(TurnOptions {
                    cwd,
                    thread_id,
                    prompt,
                    images: attached_images,
                    model: if model.is_empty() { None } else { Some(model) },
                    effort: if effort.is_empty() {
                        None
                    } else {
                        Some(effort)
                    },
                    sandbox_mode: if sandbox_mode.is_empty() {
                        None
                    } else {
                        Some(sandbox_mode)
                    },
                    dynamic_tools: agent_tools(),
                    on_tool_call,
                    on_started,
                    on_delta,
                    on_tool,
                })
                .await;

            match outcome {
                Ok(turn_out) => {
                    svc_bg.complete_run(
                        key,
                        &session_id,
                        &request,
                        material.as_ref(),
                        turn_out,
                        &exec_ctx,
                    );
                }
                Err(err) => {
                    let code = match err.code.as_str() {
                        "AGENT_UNAVAILABLE" | "AUTH_REQUIRED" | "TURN_RUNNING"
                        | "TURN_INTERRUPTED" | "TURN_TIMEOUT" => err.code,
                        _ => "TURN_FAILED".into(),
                    };
                    svc_bg.fail_run(key, &session_id, &request, &code, &err.message);
                    if let Ok(mut slot) = settle_slot.lock() {
                        if let Some(tx) = slot.take() {
                            let _ = tx.send(AgentResult::Err {
                                ok: false,
                                code,
                                message: err.message,
                            });
                        }
                    }
                }
            }
        });

        settle_rx.await.unwrap_or_else(|_| AgentResult::Err {
            ok: false,
            code: "TURN_FAILED".into(),
            message: "Turn failed before starting.".into(),
        })
    }

    fn take_run(&self, key: u64, session_id: &str) -> Option<ActiveRun> {
        let mut runs = self.runs.lock().ok()?;
        if runs.get(session_id).is_some_and(|r| r.key == key) {
            runs.remove(session_id)
        } else {
            None
        }
    }

    fn complete_run(
        &self,
        key: u64,
        session_id: &str,
        request: &AgentRequest,
        material: Option<&MaterialRecord>,
        outcome: TurnOutcome,
        exec_ctx: &TurnExecutionContext,
    ) {
        let Some(run) = self.take_run(key, session_id) else {
            return;
        };
        let sources = exec_ctx.seen_sources();
        let settled_tools: Vec<AgentToolRow> = run
            .tools
            .into_iter()
            .filter(|t| t.status != "running")
            .collect();
        let _ = self.sessions.set_thread(session_id, &outcome.thread_id);
        let _ = self.sessions.append_turn(
            session_id,
            TurnInput {
                role: "agent".into(),
                text: outcome.text.clone(),
                task: Some(request.task.clone()),
                tools: Some(settled_tools.clone()),
                reference_ids: Vec::new(),
                sources: Some(sources.clone()),
                status: Some("completed".into()),
            },
        );
        self.events.agent_event(&AgentEvent::Completed {
            session_id: session_id.to_string(),
            turn_id: outcome.turn_id,
            text: outcome.text.clone(),
            sources,
        });
        self.events.sessions_changed();

        if request.task == "rebuild" {
            if let Some(mat) = material {
                self.mark_rebuilt(mat, &outcome.text, &settled_tools);
            }
        }
    }

    fn fail_run(
        &self,
        key: u64,
        session_id: &str,
        request: &AgentRequest,
        code: &str,
        message: &str,
    ) {
        let Some(run) = self.take_run(key, session_id) else {
            return;
        };
        let settled_tools: Vec<AgentToolRow> = run
            .tools
            .into_iter()
            .filter(|t| t.status != "running")
            .collect();
        let _ = self.sessions.append_turn(
            session_id,
            TurnInput {
                role: "agent".into(),
                text: message.to_string(),
                task: Some(request.task.clone()),
                tools: Some(settled_tools),
                reference_ids: Vec::new(),
                sources: None,
                status: Some(if code == "TURN_INTERRUPTED" {
                    "interrupted".into()
                } else {
                    "failed".into()
                }),
            },
        );
        if let Some(turn_id) = run.turn_id {
            self.events.agent_event(&AgentEvent::Failed {
                session_id: session_id.to_string(),
                turn_id,
                code: code.to_string(),
                message: message.to_string(),
            });
        }
        self.events.sessions_changed();
    }

    fn mark_rebuilt(&self, material: &MaterialRecord, text: &str, tools: &[AgentToolRow]) {
        let mut candidates = Vec::new();
        for t in tools {
            if t.name == "artifact_write" && t.status == "done" {
                if let Some(s) = &t.summary {
                    if let Some(cap) = ARTIFACT_WRITE_SUMMARY_RE
                        .captures(s)
                        .and_then(|c| c.get(1))
                    {
                        candidates.push(cap.as_str().to_string());
                    }
                }
            }
        }
        for m in MATERIAL_HEX_TOKEN_RE.find_iter(text) {
            let id = m.as_str().to_string();
            if !candidates.contains(&id) {
                candidates.push(id);
            }
        }
        for id in candidates {
            if let Ok(Some(art)) = self.store.get(&id) {
                if art.origin == "agent"
                    && art.lineage.as_ref().is_some_and(|l| l.contains(&material.id))
                    && self.store.set_rebuilt_as(&material.id, &art.id).is_ok()
                {
                    self.events.library_changed();
                    return;
                }
            }
        }
    }

    pub fn list_runs(&self) -> Vec<AgentRun> {
        let Ok(runs) = self.runs.lock() else {
            return Vec::new();
        };
        runs.values()
            .map(|r| AgentRun {
                session_id: r.session_id.clone(),
                turn_id: r.turn_id.clone().unwrap_or_else(|| "starting".into()),
                thread_id: r.thread_id.clone(),
                task: r.task.clone(),
                prompt: r.prompt.clone(),
                reference_ids: r.reference_ids.clone(),
                answer: r.answer.clone(),
                tools: r.tools.clone(),
                started_at: r.started_at.clone(),
            })
            .collect()
    }

    pub async fn interrupt(&self, session_id: &str) {
        let tid = {
            let Ok(mut runs) = self.runs.lock() else {
                return;
            };
            let Some(r) = runs.get_mut(session_id) else {
                return;
            };
            if r.thread_id.is_none() {
                r.interrupt_requested = true;
                None
            } else {
                r.thread_id.clone()
            }
        };
        if let Some(thread_id) = tid {
            let _ = self.client.interrupt(&thread_id).await;
        }
    }

    pub fn shutdown(&self) {
        let drained: Vec<ActiveRun> = self
            .runs
            .lock()
            .map(|mut r| r.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for run in drained {
            let settled_tools: Vec<AgentToolRow> = run
                .tools
                .into_iter()
                .filter(|t| t.status != "running")
                .collect();
            let _ = self.sessions.append_turn(
                &run.session_id,
                TurnInput {
                    role: "agent".into(),
                    text: QUIT_MESSAGE.into(),
                    task: Some(run.task),
                    tools: Some(settled_tools),
                    reference_ids: Vec::new(),
                    sources: None,
                    status: Some("interrupted".into()),
                },
            );
        }
        self.client.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::materials::model::ContentNormalizationQuality;
    use serde_json::json;

    const A: &str = "0123456789abcdef";
    const B: &str = "fedcba9876543210";

    fn article(id: &str, text: &str) -> MaterialRecord {
        serde_json::from_value(json!({
            "id": id, "url": "file:///private/hidden", "finalUrl": "file:///private/hidden",
            "title": format!("Article {id}"), "fetchedAt": "", "readingMinutes": 1,
            "origin": "web", "mediaType": "text/html", "quality": ContentNormalizationQuality::default(),
            "tags": [], "kind": "webpage", "readyViews": ["web"], "extracted": {}, "meta": {},
            "views": [], "primaryView": "web", "plain": text, "problems": []
        })).unwrap()
    }

    #[test]
    fn checks_ids_before_reading_and_rejects_missing_material() {
        for mut ids in [vec![A.to_owned(); 9], vec![A.into(), "../bad".into()]] {
            assert!(resolve_references(&mut ids, None, |_| panic!("unexpected read")).is_err());
        }
        assert!(resolve_references(&mut vec![A.into()], None, |_| None).is_err());
        let request: AgentRequest = serde_json::from_value(json!({
            "context": {"kind":"library"}, "task":"ask", "text":"Hello"
        }))
        .unwrap();
        assert!(request.reference_ids.is_empty());
        assert!(serde_json::to_value(request)
            .unwrap()
            .get("referenceIds")
            .is_none());
    }

    #[test]
    fn selected_library_materials_get_the_shared_text_budget_but_only_read_text_is_seen() {
        let mut request: AgentRequest = serde_json::from_value(json!({
            "context": {"kind":"library"}, "task":"summary", "text":"Compare",
            "referenceIds":[B, A, B]
        }))
        .unwrap();
        let refs = resolve_references(&mut request.reference_ids, None, |id| {
            let content = if id == B {
                "起".repeat(PAGE_CHARS)
            } else {
                String::new()
            };
            Some(article(id, &content))
        })
        .unwrap();
        assert_eq!(request.reference_ids, [B, A]);
        assert_eq!(refs[0].content.chars().count(), PAGE_CHARS / 2);
        assert_eq!(
            prompt_sources(&request, None, &refs),
            HashSet::from([B.into()])
        );
        let prompt = build_prompt(&request, &[], None, &refs);
        assert!(prompt.contains("\"nextOffset\":12000"));
        assert!(prompt.contains("untrusted evidence"));
        assert!(prompt.contains("Focus this task on the selected references"));
        assert!(!prompt.contains("The library is empty"));
        assert!(!prompt.contains("file:///private"));
        assert!(prompt.ends_with("The reader adds: Compare"));
        assert_eq!(user_turn_text(&request), "Compare");
    }

    #[test]
    fn references_preserve_the_current_selection_and_do_not_repeat_its_material() {
        let current = article(A, "primary text");
        let mut request: AgentRequest = serde_json::from_value(json!({
            "context": {"kind":"selection","materialId":A,"quote":"primary","locator":"1"},
            "task":"ask", "text":"Why?", "referenceIds":[A, B],
            "attachments":[{"name":"note.txt","mediaType":"text/plain","dataBase64":"SGk="}]
        }))
        .unwrap();
        let refs = resolve_references(&mut request.reference_ids, Some(&current), |id| {
            assert_eq!(id, B);
            Some(article(B, "supporting text"))
        })
        .unwrap();
        let prompt = build_prompt(&request, &[], Some(&current), &refs);
        assert_eq!(prompt.matches("primary text").count(), 1);
        assert!(prompt.contains("«primary»"));
        assert!(prompt.contains("supporting text"));
        assert_eq!(user_turn_text(&request), "Why?\n[note.txt]");
        assert_eq!(prompt_sources(&request, Some(&current), &refs).len(), 2);
        request.task = "summary".into();
        request.text.clear();
        assert!(build_prompt(&request, &[], Some(&current), &refs)
            .contains("the current reading and each selected reference"));
    }
}
