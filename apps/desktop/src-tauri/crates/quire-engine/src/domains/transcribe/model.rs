use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeJobSnapshot {
    pub job_id: String,
    pub material_id: String,
    pub provider: String,
    pub phase: String,
    pub completed_chunks: u32,
    pub total_chunks: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TranscribeEvent {
    Preparing {
        #[serde(rename = "jobId")]
        job_id: String,
        #[serde(rename = "materialId")]
        material_id: String,
    },
    Progress {
        #[serde(rename = "jobId")]
        job_id: String,
        #[serde(rename = "materialId")]
        material_id: String,
        #[serde(rename = "completedChunks")]
        completed_chunks: u32,
        #[serde(rename = "totalChunks")]
        total_chunks: u32,
    },
    Completed {
        #[serde(rename = "jobId")]
        job_id: String,
        #[serde(rename = "materialId")]
        material_id: String,
    },
    Failed {
        #[serde(rename = "jobId")]
        job_id: String,
        #[serde(rename = "materialId")]
        material_id: String,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrModelStatus {
    pub model: String,
    pub downloaded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    pub local_runtime_ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrModelDownloadProgress {
    pub model: String,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrConnectionTestResult {
    pub latency_ms: u64,
    pub supports_verbose_json: bool,
    pub model: String,
}
