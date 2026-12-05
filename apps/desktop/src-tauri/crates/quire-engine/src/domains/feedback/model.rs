use crate::domains::materials::model::{
    ContentNormalizationQuality, NormalizationProblem, TextViewReport,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackViewport {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scroll_fraction: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackSelectionDraft {
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
    pub rect: FeedbackRect,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RenderingFeedbackDraft {
    pub material_id: String,
    pub view: String,
    pub kinds: Vec<String>,
    pub note: String,
    pub include_capture: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viewport: Option<FeedbackViewport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<FeedbackSelectionDraft>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefs: Option<HashMap<String, serde_json::Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RenderingFeedbackPackage {
    pub zip_path: String,
    pub zip_bytes: u64,
    pub screenshots: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composite: Option<String>,
    pub issue_opened: bool,
    pub revealed: bool,
    pub copied_to_clipboard: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackAppInfo {
    pub version: String,
    pub platform: String,
    pub normalize: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackCaptureMeta {
    pub included: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackSelectionSaved {
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackReaderState {
    pub scroll_fraction: f64,
    pub prefs: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RenderingFeedback {
    pub id: String,
    pub created_at: String,
    pub material_id: String,
    pub url: String,
    pub title: String,
    pub view: String,
    pub kinds: Vec<String>,
    pub note: String,
    pub app: FeedbackAppInfo,
    pub quality: ContentNormalizationQuality,
    pub problems: Vec<NormalizationProblem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<TextViewReport>,
    pub capture: FeedbackCaptureMeta,
    pub bundle_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package: Option<RenderingFeedbackPackage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<FeedbackSelectionSaved>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reader_state: Option<FeedbackReaderState>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackProgress {
    pub id: String,
    pub step: String,
    pub message: String,
}
