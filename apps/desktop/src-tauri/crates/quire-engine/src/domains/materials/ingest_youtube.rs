use super::identity::{material_id_of, with_aliases, with_names_of};
use super::model::{
    view_label, ContentNormalizationQuality, Creator, MaterialMeta, MaterialRecord, MaterialView,
    MaterialViewContent, MediaInfo, OpenUrlResult, ReaderPayload, SHOWNOTES_VIEW_MEDIA_TYPE,
    TRANSCRIPT_VIEW_MEDIA_TYPE,
};
use super::store::MaterialStore;
use super::stored::{
    apply_overrides, byline_of, fallback_extracted_for, upsert_view, views_of, StoredRecord,
};
use crate::domains::feeds::model::{ItemContent, ItemRecord};
use crate::domains::youtube::{
    canonical_youtube_watch_url, cookie_header_for_youtube, fetch_youtube_page_with_cookies,
    fetch_youtube_watch_metadata_with_cookies, fetch_ytdlp_subtitles, parse_youtube_video_id,
    plan_storyboard_crops,
};
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::valid_hex_16;
use crate::infra::net::{assert_public_http_url, fetch_page};
use crate::infra::text::reading_minutes;
use crate::infra::time::now_iso;
use crate::normalizer::{
    MarkdownSource, NormalizeTranscriptInput, NormalizedTranscriptResult, RefineTranscriptInput,
    StoryboardCropInputRegion, TranscriptCueDto, TranscriptKeyframeDto, TranscriptMediaKind,
};
use base64::Engine;
use std::fs;
use url::Url;

impl MaterialStore {
    pub async fn open_youtube_video(
        &self,
        video_id: &str,
        requested_url: &str,
        origin: &str,
        fallback_content: Option<ItemContent>,
        override_meta: Option<MaterialMeta>,
    ) -> Result<OpenUrlResult, (String, String)> {
        let watch_url = canonical_youtube_watch_url(video_id);
        let parsed_watch = Url::parse(&watch_url)
            .map_err(|_| ("URL_INVALID".into(), "Invalid YouTube URL.".into()))?;
        let previous = self
            .find_by_url(&parsed_watch)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        if let Some(ref existing) = previous {
            let has_transcript = existing
                .media
                .as_ref()
                .is_some_and(|m| m.transcript_origin != "absent");
            let possibly_bot_gated = existing.media.as_ref().is_some_and(|m| {
                m.provider == "youtube"
                    && m.transcript_origin == "absent"
                    && (m.duration_sec.is_none() || origin == "web")
            });
            if existing.media.is_some() && (has_transcript || !possibly_bot_gated) {
                return self
                    .existing_result(
                        existing.clone(),
                        override_meta.as_ref(),
                        &[requested_url.to_string(), watch_url],
                    )
                    .await
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()));
            }
        }
        let yt_cookies = self.youtube_cookies.active_cookies_json();
        let yt_cookie_hdr = yt_cookies.as_deref().and_then(cookie_header_for_youtube);
        if let Some(ref existing) = previous {
            let needs_cookie_upgrade = yt_cookie_hdr.is_some()
                && existing.media.as_ref().is_some_and(|m| {
                    m.provider == "youtube"
                        && m.transcript_origin == "absent"
                        && (m.duration_sec.is_none() || origin == "web")
                });
            if existing.media.is_some() && !needs_cookie_upgrade {
                return self
                    .existing_result(
                        existing.clone(),
                        override_meta.as_ref(),
                        &[requested_url.to_string(), watch_url],
                    )
                    .await
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()));
            }
        }

        let id = previous
            .as_ref()
            .map(|p| p.id.clone())
            .unwrap_or_else(|| material_id_of(&parsed_watch));
        let fetched_at = now_iso();
        let mut yt =
            fetch_youtube_watch_metadata_with_cookies(&self.http, video_id, yt_cookies.as_deref())
                .await
                .map_err(|e| (e.code, e.message))?;

        let source = MarkdownSource::ShowNotes {
            media_kind: TranscriptMediaKind::Video,
            duration_sec: yt.duration_sec,
        };
        let mut notes_reader: Option<ReaderPayload> = None;
        let mut notes_md: Option<String> = None;
        let mut notes_plain: Option<String> = None;

        if let Some(ref desc) = yt.description {
            let mut formatted_md = desc.clone();
            if let Ok(parts) = self
                .normalizer
                .normalize_markdown(&id, desc, &watch_url, source)
                .await
            {
                notes_reader = parts.reader;
                if let Some(formatted) = parts.markdown {
                    formatted_md = formatted;
                }
                if yt.chapters.is_empty() {
                    if let Some(ch) = parts.chapters {
                        yt.chapters = ch;
                    }
                }
            }
            notes_plain = Some(desc.clone());
            notes_md = Some(formatted_md);
        } else if let Some(fc) = fallback_content {
            notes_reader = fc.reader;
            notes_md = fc.markdown;
            notes_plain = fc.plain;
        }

        if notes_reader.is_none()
            && notes_plain.as_deref().unwrap_or("").trim().is_empty()
            && notes_md.as_deref().unwrap_or("").trim().is_empty()
        {
            let fallback = "No video description was provided.".to_string();
            if let Ok(parts) = self
                .normalizer
                .normalize_markdown(&id, &fallback, &watch_url, source)
                .await
            {
                notes_reader = parts.reader;
            }
            notes_md = Some(fallback.clone());
            notes_plain = Some(fallback);
        }

        let notes_mins = yt
            .duration_sec
            .filter(|&d| d > 0)
            .map(|d| ((d as f64) / 60.0).round().max(1.0) as u32)
            .unwrap_or_else(|| reading_minutes(notes_plain.as_deref().unwrap_or("")));

        let shownotes_content = MaterialViewContent {
            view: "shownotes".into(),
            media_type: SHOWNOTES_VIEW_MEDIA_TYPE.into(),
            pdf: None,
            reader: notes_reader,
            markdown: notes_md,
            plain: notes_plain,
            reading_minutes: notes_mins,
            quality: ContentNormalizationQuality::default(),
            problems: Vec::new(),
            time_anchors: None,
            artifact_body: None,
        };
        let shownotes_bytes = serde_json::to_string(&shownotes_content)
            .map(|s| s.len() as u64)
            .unwrap_or(0);
        self.write_view_content(&id, &shownotes_content, None)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        let shownotes_view = MaterialView {
            id: "shownotes".into(),
            label: view_label("shownotes").into(),
            url: watch_url.clone(),
            media_type: SHOWNOTES_VIEW_MEDIA_TYPE.into(),
            status: "ready".into(),
            fetched_at: Some(fetched_at.clone()),
            byte_length: Some(shownotes_bytes),
            pdf: None,
            error: None,
        };

        let mut keyframes: Vec<TranscriptKeyframeDto> = Vec::new();
        if let Some(ref sb) = yt.storyboard {
            let batches = plan_storyboard_crops(sb, &yt.chapters, yt.duration_sec);
            for batch in batches {
                let Ok(sheet_u) = assert_public_http_url(&batch.sheet_url) else {
                    continue;
                };
                let Ok(sheet_page) = fetch_page(
                    &self.http,
                    &sheet_u,
                    "image/jpeg,image/webp,image/*,*/*;q=0.5",
                )
                .await
                else {
                    continue;
                };
                let req_regions: Vec<StoryboardCropInputRegion> = batch
                    .regions
                    .iter()
                    .map(|r| StoryboardCropInputRegion {
                        index: r.index,
                        x: r.x,
                        y: r.y,
                        width: r.width,
                        height: r.height,
                    })
                    .collect();
                let Ok(cropped) = self
                    .normalizer
                    .crop_storyboard_sheet(&sheet_page.bytes, &sheet_page.media_type, &req_regions)
                    .await
                else {
                    continue;
                };
                for frame in cropped {
                    let Some(meta_region) = batch.regions.iter().find(|r| r.index == frame.index)
                    else {
                        continue;
                    };
                    let Ok(png_bytes) =
                        base64::engine::general_purpose::STANDARD.decode(&frame.png_base64)
                    else {
                        continue;
                    };
                    if let Ok(fig_url) = self.figures.write(&id, frame.index, &png_bytes) {
                        keyframes.push(TranscriptKeyframeDto {
                            time_sec: meta_region.time_sec,
                            url: fig_url,
                            caption: Some(meta_region.caption.clone()),
                            width: Some(frame.width),
                            height: Some(frame.height),
                        });
                    }
                }
            }
            keyframes.sort_by(|a, b| {
                a.time_sec
                    .partial_cmp(&b.time_sec)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
        }

        let mut normalized_tx = None;
        let mut transcript_origin = "absent".to_string();
        let mut caption_url_used = watch_url.clone();

        for track in &yt.captions {
            let sep = if track.base_url.contains('?') {
                '&'
            } else {
                '?'
            };
            let srv3_url = format!("{}{}fmt=srv3", track.base_url, sep);
            for candidate_url in [srv3_url.as_str(), track.base_url.as_str()] {
                let Ok(cu) = assert_public_http_url(candidate_url) else {
                    continue;
                };
                let Ok(cap_page) = fetch_youtube_page_with_cookies(
                    &self.http,
                    &cu,
                    "*/*",
                    yt_cookie_hdr.as_deref(),
                )
                .await
                else {
                    continue;
                };
                let raw_text = String::from_utf8_lossy(&cap_page.bytes).to_string();
                if raw_text.trim().is_empty() {
                    continue;
                }
                if let Ok(tx) = self
                    .normalizer
                    .normalize_transcript(NormalizeTranscriptInput {
                        source_id: Some(id.clone()),
                        media_kind: Some(TranscriptMediaKind::Video),
                        duration_sec: yt.duration_sec,
                        raw_text: Some(raw_text),
                        media_type: Some(cap_page.media_type),
                        cues: None,
                        chapters: if yt.chapters.is_empty() {
                            None
                        } else {
                            Some(yt.chapters.clone())
                        },
                        keyframes: if keyframes.is_empty() {
                            None
                        } else {
                            Some(keyframes.clone())
                        },
                        title: Some(yt.title.clone()),
                    })
                    .await
                {
                    if tx.reader.has_transcript() {
                        caption_url_used = candidate_url.to_string();
                        transcript_origin = if track.is_auto {
                            "auto_captions".into()
                        } else {
                            "captions".into()
                        };
                        normalized_tx = Some(tx);
                        break;
                    }
                }
            }
            if normalized_tx.is_some() {
                break;
            }
        }

        if normalized_tx.is_none() && (!yt.captions.is_empty() || yt.duration_sec.is_none()) {
            let all_declared_auto =
                !yt.captions.is_empty() && yt.captions.iter().all(|c| c.is_auto);
            if let Some((raw_text, cap_media_type, is_auto)) =
                fetch_ytdlp_subtitles(video_id, yt_cookies.as_deref(), &self.root.join("tmp-asr"))
                    .await
            {
                if let Ok(tx) = self
                    .normalizer
                    .normalize_transcript(NormalizeTranscriptInput {
                        source_id: Some(id.clone()),
                        media_kind: Some(TranscriptMediaKind::Video),
                        duration_sec: yt.duration_sec,
                        raw_text: Some(raw_text),
                        media_type: Some(cap_media_type),
                        cues: None,
                        chapters: if yt.chapters.is_empty() {
                            None
                        } else {
                            Some(yt.chapters.clone())
                        },
                        keyframes: if keyframes.is_empty() {
                            None
                        } else {
                            Some(keyframes.clone())
                        },
                        title: Some(yt.title.clone()),
                    })
                    .await
                {
                    if tx.reader.has_transcript() {
                        transcript_origin = if is_auto || all_declared_auto {
                            "auto_captions".into()
                        } else {
                            "captions".into()
                        };
                        normalized_tx = Some(tx);
                    }
                }
            }
        }

        let (primary_view, media_type, reader, markdown, plain, time_anchors, reading_mins, views) =
            if let Some(tx) = normalized_tx {
                fs::create_dir_all(self.dir())
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
                if let Ok(raw_json) = serde_json::to_string(&tx.cues) {
                    let _ = super::store::atomic_write(
                        &self.dir().join(format!("{id}.transcript.raw.json")),
                        raw_json.as_bytes(),
                    );
                }
                let tx_content = MaterialViewContent {
                    view: "transcript".into(),
                    media_type: TRANSCRIPT_VIEW_MEDIA_TYPE.into(),
                    pdf: None,
                    reader: Some(tx.reader.clone()),
                    markdown: Some(tx.markdown.clone()),
                    plain: Some(tx.plain.clone()),
                    reading_minutes: tx.reading_minutes,
                    quality: ContentNormalizationQuality::default(),
                    problems: Vec::new(),
                    time_anchors: Some(tx.time_anchors.clone()),
                    artifact_body: None,
                };
                let tx_len = serde_json::to_string(&tx_content)
                    .map(|s| s.len() as u64)
                    .unwrap_or(0);
                self.write_view_content(&id, &tx_content, None)
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
                let tx_view = MaterialView {
                    id: "transcript".into(),
                    label: view_label("transcript").into(),
                    url: caption_url_used,
                    media_type: TRANSCRIPT_VIEW_MEDIA_TYPE.into(),
                    status: "ready".into(),
                    fetched_at: Some(fetched_at.clone()),
                    byte_length: Some(tx_len),
                    pdf: None,
                    error: None,
                };
                (
                    "transcript".to_string(),
                    TRANSCRIPT_VIEW_MEDIA_TYPE.to_string(),
                    Some(tx.reader),
                    Some(tx.markdown),
                    Some(tx.plain),
                    Some(tx.time_anchors),
                    tx.reading_minutes,
                    vec![tx_view, shownotes_view],
                )
            } else {
                (
                    "shownotes".to_string(),
                    SHOWNOTES_VIEW_MEDIA_TYPE.to_string(),
                    shownotes_content.reader,
                    shownotes_content.markdown,
                    shownotes_content.plain,
                    None,
                    shownotes_content.reading_minutes,
                    vec![shownotes_view],
                )
            };

        let mut base_meta = MaterialMeta {
            kind: Some("videoRecording".into()),
            title: Some(yt.title.clone()),
            publication: yt.author.clone(),
            date: yt.published_at.clone(),
            creators: yt.author.map(|name| {
                vec![Creator {
                    role: "author".into(),
                    name,
                    given: None,
                    family: None,
                }]
            }),
            ..Default::default()
        };
        if let Some(ref ov) = override_meta {
            base_meta = apply_overrides(&base_meta, Some(ov));
        }

        let mut rec = StoredRecord {
            id,
            url: watch_url.clone(),
            final_url: watch_url.clone(),
            title: yt.title,
            byline: byline_of(base_meta.creators.as_deref()),
            published_at: yt.published_at,
            fetched_at,
            reading_minutes: reading_mins,
            origin: origin.to_string(),
            media_type,
            quality: ContentNormalizationQuality::default(),
            lineage: previous.as_ref().and_then(|p| p.lineage.clone()),
            rebuilt_as: previous.as_ref().and_then(|p| p.rebuilt_as.clone()),
            artifact: None,
            extraction: None,
            aliases: None,
            canonical_url: None,
            pdf: None,
            media: Some(MediaInfo {
                kind: "video".into(),
                provider: "youtube".into(),
                stream_url: watch_url,
                video_id: Some(yt.video_id),
                duration_sec: yt.duration_sec,
                cached_bytes: previous
                    .as_ref()
                    .and_then(|p| p.media.as_ref())
                    .and_then(|m| m.cached_bytes),
                transcript_origin,
                chapters: if yt.chapters.is_empty() {
                    None
                } else {
                    Some(yt.chapters)
                },
            }),
            capture: None,
            arxiv_version: None,
            extracted: None,
            item_meta: Some(base_meta),
            views: Some(views),
            primary_view: Some(primary_view),
            lang: yt.captions.first().map(|c| c.language_code.clone()),
            dir: None,
            reader,
            markdown,
            plain,
            time_anchors,
            problems: Vec::new(),
            artifact_source: None,
        };
        rec.extracted = Some(fallback_extracted_for(&rec));
        if let Some(ref prev) = previous {
            rec = with_names_of(prev, rec);
        }
        rec = with_aliases(rec, &[requested_url.to_string()]);
        let saved = self
            .save_stored(rec)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        Ok(OpenUrlResult::success(
            self.decorate(&saved)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?,
            false,
        ))
    }

    pub async fn materialize_youtube_item(
        &self,
        item: &ItemRecord,
        content: Option<ItemContent>,
        meta: Option<MaterialMeta>,
    ) -> OpenUrlResult {
        let video_id = item
            .signals
            .video_id
            .clone()
            .or_else(|| parse_youtube_video_id(&item.link));
        let Some(vid) = video_id else {
            return OpenUrlResult::failure(
                "YOUTUBE_ID_INVALID",
                format!("Not a YouTube video link: {}", item.link),
            );
        };
        match self
            .open_youtube_video(&vid, &item.link, "feed", content, meta)
            .await
        {
            Ok(res) => res,
            Err((code, msg)) => OpenUrlResult::failure(code, msg),
        }
    }

    pub fn read_raw_transcript(&self, id: &str) -> EngineResult<Option<Vec<TranscriptCueDto>>> {
        if !valid_hex_16(id) {
            return Ok(None);
        }
        let path = self.dir().join(format!("{id}.transcript.raw.json"));
        let Some(bytes) = self.read_optional(&path)? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    pub fn save_transcribed_view(
        &self,
        id: &str,
        tx: NormalizedTranscriptResult,
        origin: &str,
        overwrite_raw: bool,
    ) -> EngineResult<MaterialRecord> {
        let mut record = self.require_stored(id)?;
        if !tx.reader.has_transcript() {
            return Err(EngineError::validation(
                "The transcript has no timed content for the primary media.",
            ));
        }
        fs::create_dir_all(self.dir())?;
        if overwrite_raw {
            if let Ok(raw_json) = serde_json::to_string(&tx.cues) {
                let _ = super::store::atomic_write(
                    &self.dir().join(format!("{id}.transcript.raw.json")),
                    raw_json.as_bytes(),
                );
            }
        }
        let tx_content = MaterialViewContent {
            view: "transcript".into(),
            media_type: TRANSCRIPT_VIEW_MEDIA_TYPE.into(),
            pdf: None,
            reader: Some(tx.reader.clone()),
            markdown: Some(tx.markdown.clone()),
            plain: Some(tx.plain.clone()),
            reading_minutes: tx.reading_minutes,
            quality: ContentNormalizationQuality::default(),
            problems: Vec::new(),
            time_anchors: Some(tx.time_anchors.clone()),
            artifact_body: None,
        };
        let tx_len = serde_json::to_string(&tx_content)
            .map(|s| s.len() as u64)
            .unwrap_or(0);
        self.write_view_content(id, &tx_content, None)?;

        let tx_view = MaterialView {
            id: "transcript".into(),
            label: view_label("transcript").into(),
            url: record.url.clone(),
            media_type: TRANSCRIPT_VIEW_MEDIA_TYPE.into(),
            status: "ready".into(),
            fetched_at: Some(now_iso()),
            byte_length: Some(tx_len),
            pdf: None,
            error: None,
        };

        let existing_views = views_of(&record);
        record.views = Some(upsert_view(&existing_views, tx_view));
        record.primary_view = Some("transcript".into());
        record.media_type = TRANSCRIPT_VIEW_MEDIA_TYPE.into();
        record.reader = Some(tx.reader);
        record.markdown = Some(tx.markdown);
        record.plain = Some(tx.plain);
        record.time_anchors = Some(tx.time_anchors);
        record.reading_minutes = tx.reading_minutes;
        if let Some(ref mut media) = record.media {
            media.transcript_origin = origin.to_string();
            if let Some(ch) = tx.chapters.filter(|c| !c.is_empty()) {
                if media
                    .chapters
                    .as_ref()
                    .is_none_or(|existing| existing.is_empty())
                    || origin == "agent_refined"
                {
                    media.chapters = Some(ch);
                }
            }
        }
        let saved = self.save_stored(record)?;
        self.decorate(&saved)
    }

    pub async fn refine_material_transcript(
        &self,
        id: &str,
        refined_markdown: &str,
    ) -> EngineResult<MaterialRecord> {
        let record = self.require_stored(id)?;
        let raw_cues = self.read_raw_transcript(id)?.ok_or_else(|| {
            EngineError::not_found(format!(
                "Material {id} ({}) has no raw transcript cues stored (`{id}.transcript.raw.json`).",
                record.title
            ))
        })?;
        // The primary view can be the description. The timed figures belong to
        // the transcript, regardless of the currently selected view.
        let transcript = self.get_view(id, "transcript")?;
        let existing_keyframes = transcript
            .as_ref()
            .and_then(|view| view.reader.as_ref())
            .map(ReaderPayload::keyframes)
            .unwrap_or_default();
        let tx = self
            .normalizer
            .refine_transcript(RefineTranscriptInput {
                source_id: Some(record.id.clone()),
                media_kind: record.media.as_ref().and_then(TranscriptMediaKind::of),
                duration_sec: record.media.as_ref().and_then(|m| m.duration_sec),
                markdown: refined_markdown.to_string(),
                raw_cues,
                keyframes: if existing_keyframes.is_empty() {
                    None
                } else {
                    Some(existing_keyframes.to_vec())
                },
                title: Some(record.title.clone()),
            })
            .await?;
        self.save_transcribed_view(id, tx, "agent_refined", false)
    }
}
