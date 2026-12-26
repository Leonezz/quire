use crate::domains::materials::model::{
    ExtractionInfo, MaterialMeta, MediaChapter, ReaderPayload, TranscriptTrackRef,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignore_shorts: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SourceRecord {
    pub id: String,
    pub kind: String,
    pub locator: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<SourceConfig>,
    pub added_at: String,
    pub interval_minutes: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_sync_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub failure_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused_at: Option<String>,
    pub item_count: u32,
    #[serde(default)]
    pub undecided_count: u32,
    pub kept_count: u32,
    pub weekly_rate: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ItemSignals {
    /// Persist the extraction that produced this issue alongside its content.
    /// Opening a successfully normalized issue must not run the extractor again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extraction: Option<ExtractionInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub math: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub figures: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enclosure_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enclosure_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_transcript: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcripts: Option<Vec<TranscriptTrackRef>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapters_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapters: Option<Vec<MediaChapter>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ItemRecord {
    pub id: String,
    pub source_id: String,
    pub source_title: String,
    pub source_kind: String,
    pub title: String,
    pub gist: String,
    pub link: String,
    pub published_at: String,
    pub fetched_at: String,
    pub reading_minutes: u32,
    pub signals: ItemSignals,
    pub summary_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_position: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dismissed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub material_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub introduced_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemContent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reader: Option<ReaderPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plain: Option<String>,
}

impl ItemContent {
    pub(crate) fn has_body(&self) -> bool {
        self.reader.as_ref().is_some_and(ReaderPayload::has_body)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemInput {
    pub external_id: String,
    pub title: String,
    pub link: String,
    pub published_at: String,
    pub gist: String,
    pub reading_minutes: u32,
    pub signals: ItemSignals,
    pub summary_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<ItemContent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<MaterialMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SourceDetection {
    Feed {
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    Podcast {
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(rename = "siteUrl", skip_serializing_if = "Option::is_none")]
        site_url: Option<String>,
    },
    Youtube {
        url: String,
        #[serde(rename = "channelId", skip_serializing_if = "Option::is_none")]
        channel_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    Arxiv {
        category: String,
        title: String,
    },
    Page {
        url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        feed: Option<String>,
    },
    Episode {
        url: String,
        #[serde(rename = "mediaKind")]
        media_kind: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(rename = "durationSec", skip_serializing_if = "Option::is_none")]
        duration_sec: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        feed: Option<String>,
        #[serde(rename = "feedTitle", skip_serializing_if = "Option::is_none")]
        feed_title: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AddSourceResult {
    Ok {
        ok: bool,
        source: Box<SourceRecord>,
        added: u32,
    },
    Err {
        ok: bool,
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SyncSourceResult {
    Ok {
        ok: bool,
        source: SourceRecord,
        added: u32,
    },
    Err {
        ok: bool,
        code: String,
        message: String,
        source: SourceRecord,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadingEvent {
    pub id: String,
    pub kind: String,
    pub r#ref: String,
    pub at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadingStats {
    pub week_start: String,
    pub finished_this_week: u32,
    pub finished_last_week: u32,
    pub opened_this_week: u32,
}
