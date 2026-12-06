use quire_engine::account::AccountStatus;
use quire_engine::agent::{AgentEvent, SessionStore};
use quire_engine::feedback::model::FeedbackProgress;
use quire_engine::media::MediaCacheProgress;
use quire_engine::normalizer::{BridgeRequest, NormalizerTransport};
use quire_engine::ports::EventPublisher;
use quire_engine::transcribe::AsrModelDownloadProgress;
use quire_engine::transcribe::TranscribeEvent;
use quire_engine::updates::model::UpdateState;
use quire_engine::{EngineError, EngineResult};
use tauri::{AppHandle, Emitter, Manager};

pub struct TauriEventPublisher {
    app: AppHandle,
    sessions: Option<SessionStore>,
}

impl TauriEventPublisher {
    pub fn new(app: AppHandle, sessions: SessionStore) -> Self {
        Self {
            app,
            sessions: Some(sessions),
        }
    }

    pub fn without_sessions(app: AppHandle) -> Self {
        Self {
            app,
            sessions: None,
        }
    }

    fn notify_if_unfocused(&self, event: &AgentEvent) {
        let (session_id, body) = match event {
            AgentEvent::Completed {
                session_id, text, ..
            } => {
                let first = text
                    .lines()
                    .map(str::trim)
                    .find(|l| !l.is_empty())
                    .unwrap_or("")
                    .to_string();
                (session_id.as_str(), first)
            }
            AgentEvent::Failed {
                session_id,
                message,
                ..
            } => (session_id.as_str(), message.clone()),
            _ => return,
        };

        if let Some(win) = self.app.get_webview_window("main") {
            if win.is_focused().unwrap_or(false) {
                return;
            }
        }

        let title = self
            .sessions
            .as_ref()
            .and_then(|s| s.get(session_id).ok().flatten())
            .map(|s| s.title)
            .unwrap_or_else(|| "Quire".into());

        #[cfg(target_os = "macos")]
        {
            let script = format!(
                "display notification {:?} with title {:?}",
                body.chars().take(200).collect::<String>(),
                title.chars().take(80).collect::<String>()
            );
            let _ = std::process::Command::new("/usr/bin/osascript")
                .arg("-e")
                .arg(script)
                .spawn();
        }
    }
}

impl EventPublisher for TauriEventPublisher {
    fn library_changed(&self) {
        let _ = self.app.emit("library:changed", ());
    }

    fn sources_changed(&self) {
        let _ = self.app.emit("sources:changed", ());
    }

    fn sessions_changed(&self) {
        let _ = self.app.emit("agent:sessions:changed", ());
    }

    fn agent_status_changed(&self) {
        let _ = self.app.emit("agent:status:changed", ());
    }

    fn feedback_changed(&self) {
        let _ = self.app.emit("feedback:changed", ());
    }

    fn account_changed(&self, status: &AccountStatus) {
        let _ = self.app.emit("account:changed", status);
    }

    fn agent_event(&self, event: &AgentEvent) {
        let _ = self.app.emit("agent:event", event);
        self.notify_if_unfocused(event);
    }

    fn transcribe_event(&self, event: &TranscribeEvent) {
        let _ = self.app.emit("transcribe:event", event);
    }

    fn update_state(&self, state: &UpdateState) {
        let _ = self.app.emit("update:state", state);
    }

    fn media_cache_progress(&self, progress: &MediaCacheProgress) {
        let _ = self.app.emit("media:cache:progress", progress);
    }

    fn asr_model_progress(&self, progress: &AsrModelDownloadProgress) {
        let _ = self.app.emit("asr:model:progress", progress);
    }

    fn feedback_progress(&self, progress: &FeedbackProgress) {
        let _ = self.app.emit("feedback:progress", progress);
    }
}

pub struct TauriNormalizerTransport {
    app: AppHandle,
}

impl TauriNormalizerTransport {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl NormalizerTransport for TauriNormalizerTransport {
    fn dispatch(&self, request: BridgeRequest) -> EngineResult<()> {
        self.app
            .emit("normalizer:request", &request)
            .map_err(|e| EngineError::msg(e.to_string()))
    }
}
