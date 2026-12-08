use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub sync_interval_minutes: u32,
    pub keep_capture: bool,
    pub codex_path: String,
    pub agent_model: String,
    pub agent_reasoning_effort: String,
    pub agent_sandbox_mode: String,
    pub data_directory: String,
    pub check_updates_automatically: bool,
    pub reflow_judge: String,
    pub typesafe_api_key_set: bool,
    pub asr_provider: String,
    pub asr_base_url: String,
    pub asr_model: String,
    pub asr_api_key_set: bool,
    pub local_whisper_model: String,
    pub remove_cached_media_after_finish: bool,
    #[serde(default)]
    pub youtube_connected: bool,
}
