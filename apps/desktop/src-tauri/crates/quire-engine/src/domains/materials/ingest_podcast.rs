use super::identity::material_id_of;
use super::model::{
    view_label, ContentNormalizationQuality, Creator, MaterialMeta, MaterialView,
    MaterialViewContent, MediaChapter, MediaInfo, OpenUrlResult, ReaderPayload, TranscriptTrackRef,
    SHOWNOTES_VIEW_MEDIA_TYPE, TRANSCRIPT_VIEW_MEDIA_TYPE,
};
use super::store::MaterialStore;
use super::stored::{
    apply_overrides, byline_of, fallback_extracted_for, is_html_media, is_single_paragraph_reader,
    StoredRecord,
};
use crate::domains::feeds::model::{ItemContent, ItemRecord};
use crate::domains::feeds::{is_audio_stream_url, ApplePodcastEpisode};
use crate::infra::ids::id_for;
use crate::infra::net::{assert_public_http_url, fetch_page, FEED_ACCEPT, PAGE_ACCEPT};
use crate::infra::text::reading_minutes;
use crate::infra::time::now_iso;
use crate::normalizer::NormalizeTranscriptInput;
use serde::Deserialize;
use std::fs;
use url::Url;

pub struct PodcastEpisodeInput {
    pub id: String,
    pub url: String,
    pub page_url: Option<String>,
    pub stream_url: String,
    pub title: String,
    pub published_at: Option<String>,
    pub duration_sec: Option<u32>,
    pub lang: Option<String>,
    pub transcripts: Vec<TranscriptTrackRef>,
    pub chapters_url: Option<String>,
    pub chapters: Vec<MediaChapter>,
    pub shownotes_content: Option<ItemContent>,
    pub shownotes_markdown: Option<String>,
    pub meta: Option<MaterialMeta>,
}

fn normalize_episode_title_key(raw: &str) -> String {
    raw.replace('｜', "|")
        .replace('：', ":")
        .replace('\u{00a0}', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn audio_asset_stem(url_str: &str) -> Option<String> {
    let parsed = Url::parse(url_str).ok()?;
    let last = parsed.path_segments()?.next_back()?;
    let stem = last
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(last)
        .trim()
        .to_ascii_lowercase();
    if stem.len() >= 12 {
        Some(stem)
    } else {
        None
    }
}

pub fn podcast_episode_matches(
    item_enclosure: Option<&str>,
    item_title: &str,
    ep_stream: &str,
    ep_title: &str,
) -> bool {
    if let Some(enc) = item_enclosure {
        if enc == ep_stream {
            return true;
        }
        if let (Ok(u1), Ok(u2)) = (Url::parse(enc), Url::parse(ep_stream)) {
            if u1.host_str() == u2.host_str() && u1.path() == u2.path() {
                return true;
            }
        }
        if let (Some(s1), Some(s2)) = (audio_asset_stem(enc), audio_asset_stem(ep_stream)) {
            if s1 == s2 {
                return true;
            }
        }
    }
    let t1 = normalize_episode_title_key(item_title);
    let t2 = normalize_episode_title_key(ep_title);
    !t1.is_empty() && t1 == t2
}

impl MaterialStore {
    async fn fetch_podcast_chapters(&self, chapters_url: &str) -> Option<Vec<MediaChapter>> {
        #[derive(Deserialize)]
        struct ChaptersDoc {
            #[serde(default)]
            chapters: Vec<ChapterItem>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ChapterItem {
            start_time: Option<f64>,
            title: Option<String>,
        }
        let u = assert_public_http_url(chapters_url).ok()?;
        let page = fetch_page(
            &self.http,
            &u,
            "application/json+chapters,application/json;q=0.9,*/*;q=0.5",
        )
        .await
        .ok()?;
        let doc: ChaptersDoc = serde_json::from_slice(&page.bytes).ok()?;
        let mut out: Vec<MediaChapter> = doc
            .chapters
            .into_iter()
            .filter_map(|c| {
                let start_sec = c.start_time.filter(|s| s.is_finite() && *s >= 0.0)?;
                let title = c.title?.trim().to_string();
                if title.is_empty() {
                    None
                } else {
                    Some(MediaChapter { start_sec, title })
                }
            })
            .collect();
        out.sort_by(|a, b| {
            a.start_sec
                .partial_cmp(&b.start_sec)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }

    pub(super) async fn open_apple_episode(
        &self,
        ep: ApplePodcastEpisode,
        origin: &str,
        override_meta: Option<MaterialMeta>,
    ) -> Result<OpenUrlResult, (String, String)> {
        let parsed_url = Url::parse(&ep.url)
            .map_err(|_| ("URL_INVALID".into(), "Invalid episode URL.".into()))?;
        let id = material_id_of(&parsed_url);
        let mut transcripts = Vec::new();
        let mut chapters_url = None;
        let mut chapters = Vec::new();
        let mut shownotes_content = None;
        let mut page_url = None;

        if let Some(ref feed_url) = ep.feed_url {
            if let Ok(u) = assert_public_http_url(feed_url) {
                if let Ok(feed_page) = fetch_page(&self.http, &u, FEED_ACCEPT).await {
                    if let Ok(parsed) = self
                        .normalizer
                        .parse_feed(&feed_page.bytes, &feed_page.media_type, feed_url, false)
                        .await
                    {
                        if let Some(matched) = parsed.items.into_iter().find(|it| {
                            podcast_episode_matches(
                                it.signals.enclosure_url.as_deref(),
                                &it.title,
                                &ep.stream_url,
                                &ep.title,
                            )
                        }) {
                            transcripts = matched.signals.transcripts.unwrap_or_default();
                            chapters_url = matched.signals.chapters_url;
                            chapters = matched.signals.chapters.unwrap_or_default();
                            shownotes_content = matched.content;
                            if !matched.link.is_empty() {
                                page_url = Some(matched.link);
                            }
                        }
                    }
                }
            }
        }

        let mut base_meta = MaterialMeta {
            kind: Some("podcastEpisode".into()),
            title: Some(ep.title.clone()),
            publication: ep.show_title,
            date: ep.published_at.clone(),
            creators: ep.author.map(|name| {
                vec![Creator {
                    role: "host".into(),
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

        let rec = self
            .materialize_podcast_episode(
                PodcastEpisodeInput {
                    id,
                    url: ep.url,
                    page_url,
                    stream_url: ep.stream_url,
                    title: ep.title,
                    published_at: ep.published_at,
                    duration_sec: ep.duration_sec,
                    lang: None,
                    transcripts,
                    chapters_url,
                    chapters,
                    shownotes_content,
                    shownotes_markdown: ep.description,
                    meta: Some(base_meta),
                },
                origin,
            )
            .await?;
        let saved = self
            .save_stored(rec)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        Ok(OpenUrlResult::success(
            self.decorate(&saved)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?,
            false,
        ))
    }

    pub async fn materialize_podcast_episode(
        &self,
        input: PodcastEpisodeInput,
        origin: &str,
    ) -> Result<StoredRecord, (String, String)> {
        let valid_stream = assert_public_http_url(&input.stream_url)
            .map_err(|e| (e.code, e.message))?
            .to_string();
        let fetched_at = now_iso();

        let mut chapters = input.chapters;
        if chapters.is_empty() {
            if let Some(ref cu) = input.chapters_url {
                if let Some(fetched_ch) = self.fetch_podcast_chapters(cu).await {
                    chapters = fetched_ch;
                }
            }
        }

        let mut notes_reader: Option<ReaderPayload> = None;
        let mut notes_md: Option<String> = None;
        let mut notes_plain: Option<String> = None;

        if let Some(sc) = input.shownotes_content {
            notes_reader = sc.reader;
            notes_md = sc.markdown;
            notes_plain = sc.plain;
            if notes_reader.is_none() || is_single_paragraph_reader(&notes_reader) {
                if let Some(md) = notes_md.clone().or_else(|| notes_plain.clone()) {
                    if let Ok(parts) = self.normalizer.normalize_shownotes(&md, &input.url).await {
                        if parts.reader.is_some() {
                            notes_reader = parts.reader;
                        }
                        if let Some(formatted) = parts.markdown {
                            notes_md = Some(formatted);
                        }
                        if chapters.is_empty() {
                            if let Some(ch) = parts.chapters {
                                chapters = ch;
                            }
                        }
                    }
                }
            }
        } else if let Some(desc) = input.shownotes_markdown.filter(|s| !s.trim().is_empty()) {
            let mut formatted_md = desc.clone();
            if let Ok(parts) = self.normalizer.normalize_shownotes(&desc, &input.url).await {
                notes_reader = parts.reader;
                if let Some(formatted) = parts.markdown {
                    formatted_md = formatted;
                }
                if chapters.is_empty() {
                    if let Some(ch) = parts.chapters {
                        chapters = ch;
                    }
                }
            }
            notes_plain = Some(desc);
            notes_md = Some(formatted_md);
        } else if let Some(ref page_u) = input.page_url {
            if let Ok(u) = assert_public_http_url(page_u) {
                if !is_audio_stream_url(&u) {
                    if let Ok(page) = fetch_page(&self.http, &u, PAGE_ACCEPT).await {
                        if is_html_media(&page.media_type) {
                            if let Ok(norm) = self
                                .normalizer
                                .normalize_html(
                                    &page.bytes,
                                    &page.media_type,
                                    &page.final_url,
                                    origin,
                                    &fetched_at,
                                    input.meta.as_ref(),
                                )
                                .await
                            {
                                notes_reader = norm.reader;
                                notes_md = norm.markdown;
                                notes_plain = norm.plain;
                            }
                        }
                    }
                }
            }
        }

        if notes_plain.as_deref().unwrap_or("").trim().is_empty()
            && notes_md.as_deref().unwrap_or("").trim().is_empty()
        {
            let fallback = "No show notes were provided for this episode.".to_string();
            if let Ok(parts) = self
                .normalizer
                .normalize_markdown(&fallback, &input.url)
                .await
            {
                notes_reader = parts.reader;
            }
            notes_md = Some(fallback.clone());
            notes_plain = Some(fallback);
        }

        let notes_mins = input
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
            anchors: None,
            time_anchors: None,
            artifact_body: None,
            report: None,
        };
        let shownotes_bytes = serde_json::to_string(&shownotes_content)
            .map(|s| s.len() as u64)
            .unwrap_or(0);
        self.write_view_content(&input.id, &shownotes_content, None)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;

        let shownotes_view = MaterialView {
            id: "shownotes".into(),
            label: view_label("shownotes").into(),
            url: input.page_url.clone().unwrap_or_else(|| input.url.clone()),
            media_type: SHOWNOTES_VIEW_MEDIA_TYPE.into(),
            status: "ready".into(),
            fetched_at: Some(fetched_at.clone()),
            byte_length: Some(shownotes_bytes),
            pdf: None,
            error: None,
        };

        let mut normalized_tx = None;
        let mut transcript_source_url = input.url.clone();
        for cand in &input.transcripts {
            let Ok(tu) = assert_public_http_url(&cand.url) else {
                continue;
            };
            let Ok(page) = fetch_page(&self.http, &tu, "*/*").await else {
                continue;
            };
            let raw_text = String::from_utf8_lossy(&page.bytes).to_string();
            let eff_type = if cand.media_type.is_empty() {
                page.media_type.clone()
            } else {
                cand.media_type.clone()
            };
            if let Ok(tx) = self
                .normalizer
                .normalize_transcript(NormalizeTranscriptInput {
                    raw_text: Some(raw_text),
                    media_type: Some(eff_type),
                    cues: None,
                    chapters: if chapters.is_empty() {
                        None
                    } else {
                        Some(chapters.clone())
                    },
                    keyframes: None,
                    title: Some(input.title.clone()),
                })
                .await
            {
                if !tx.time_anchors.is_empty() {
                    transcript_source_url = cand.url.clone();
                    normalized_tx = Some(tx);
                    break;
                }
            }
        }

        let (
            primary_view,
            media_type,
            reader,
            markdown,
            plain,
            time_anchors,
            reading_mins,
            transcript_origin,
            views,
        ) = if let Some(tx) = normalized_tx {
            fs::create_dir_all(self.dir())
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            if let Ok(raw_json) = serde_json::to_string(&tx.cues) {
                let _ = super::store::atomic_write(
                    &self.dir().join(format!("{}.transcript.raw.json", input.id)),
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
                anchors: None,
                time_anchors: Some(tx.time_anchors.clone()),
                artifact_body: None,
                report: None,
            };
            let tx_len = serde_json::to_string(&tx_content)
                .map(|s| s.len() as u64)
                .unwrap_or(0);
            self.write_view_content(&input.id, &tx_content, None)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            let tx_view = MaterialView {
                id: "transcript".into(),
                label: view_label("transcript").into(),
                url: transcript_source_url,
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
                "official".to_string(),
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
                "absent".to_string(),
                vec![shownotes_view],
            )
        };

        let mut item_meta = input.meta.unwrap_or_default();
        if item_meta.kind.is_none() {
            item_meta.kind = Some("podcastEpisode".into());
        }

        let mut rec = StoredRecord {
            id: input.id,
            url: input.url.clone(),
            final_url: input.page_url.unwrap_or(input.url),
            title: input.title,
            byline: byline_of(item_meta.creators.as_deref()),
            published_at: input.published_at,
            fetched_at,
            reading_minutes: reading_mins,
            origin: origin.to_string(),
            media_type,
            quality: ContentNormalizationQuality::default(),
            lineage: None,
            rebuilt_as: None,
            artifact: None,
            extraction: None,
            aliases: None,
            canonical_url: None,
            pdf: None,
            media: Some(MediaInfo {
                kind: "audio".into(),
                provider: "podcast".into(),
                stream_url: valid_stream,
                video_id: None,
                duration_sec: input.duration_sec,
                cached_bytes: None,
                transcript_origin,
                chapters: if chapters.is_empty() {
                    None
                } else {
                    Some(chapters)
                },
            }),
            capture: None,
            arxiv_version: None,
            extracted: None,
            item_meta: Some(item_meta),
            views: Some(views),
            primary_view: Some(primary_view),
            lang: input.lang,
            dir: None,
            reader,
            markdown,
            plain,
            time_anchors,
            problems: Vec::new(),
            artifact_source: None,
        };
        rec.extracted = Some(fallback_extracted_for(&rec));
        Ok(rec)
    }

    pub async fn materialize_podcast_item(
        &self,
        item: &ItemRecord,
        content: Option<ItemContent>,
        meta: Option<MaterialMeta>,
    ) -> OpenUrlResult {
        let Some(ref stream_url) = item.signals.enclosure_url else {
            return OpenUrlResult::failure(
                "EPISODE_NO_STREAM",
                "This podcast item has no enclosure stream URL.",
            );
        };
        let locator = if !item.link.is_empty() {
            &item.link
        } else {
            stream_url.as_str()
        };
        let parsed = Url::parse(locator).ok();
        let known = match &parsed {
            Some(u) => self.find_by_url(u).ok().flatten(),
            None => self.read_stored(&id_for(locator)).ok().flatten(),
        };
        if let Some(existing) = known {
            if existing.media.is_some() {
                return match self.decorate(&existing) {
                    Ok(mat) => OpenUrlResult::success(mat, true),
                    Err(e) => OpenUrlResult::failure("NORMALIZE_FAILED", e.to_string()),
                };
            }
        }
        let id = parsed
            .as_ref()
            .map(material_id_of)
            .unwrap_or_else(|| id_for(locator));
        let page_url = parsed
            .as_ref()
            .filter(|u| !is_audio_stream_url(u))
            .map(|u| u.to_string());

        match self
            .materialize_podcast_episode(
                PodcastEpisodeInput {
                    id,
                    url: locator.to_string(),
                    page_url,
                    stream_url: stream_url.clone(),
                    title: item.title.clone(),
                    published_at: Some(item.published_at.clone()),
                    duration_sec: item.signals.duration_sec,
                    lang: item.signals.lang.clone(),
                    transcripts: item.signals.transcripts.clone().unwrap_or_default(),
                    chapters_url: item.signals.chapters_url.clone(),
                    chapters: item.signals.chapters.clone().unwrap_or_default(),
                    shownotes_content: content,
                    shownotes_markdown: if item.gist.is_empty() {
                        None
                    } else {
                        Some(item.gist.clone())
                    },
                    meta,
                },
                "feed",
            )
            .await
        {
            Ok(rec) => match self.save_stored(rec).and_then(|s| self.decorate(&s)) {
                Ok(mat) => OpenUrlResult::success(mat, false),
                Err(e) => OpenUrlResult::failure("NORMALIZE_FAILED", e.to_string()),
            },
            Err((code, msg)) => OpenUrlResult::failure(code, msg),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn podcast_episode_matching_handles_redirects_and_cjk_titles() {
        assert!(podcast_episode_matches(
            Some(
                "https://dts.podtrac.com/redirect.m4a/media.xyzcdn.net/65a1b2c3d4e5f6071890abcd.m4a?source=rss"
            ),
            "Other Title",
            "https://media.xyzcdn.net/65a1b2c3d4e5f6071890abcd.m4a?token=apple",
            "Episode Title",
        ));
        assert!(podcast_episode_matches(
            Some("https://cdn.example.com/a.mp3"),
            "vol.62 ｜ 播客到底怎么赚钱？  这次把问题问到了苹果副总裁面前",
            "https://cdn.example.com/b.mp3",
            "vol.62 | 播客到底怎么赚钱？ 这次把问题问到了苹果副总裁面前 ",
        ));
        assert!(!podcast_episode_matches(
            Some("https://cdn.example.com/episode1.mp3"),
            "Episode 1",
            "https://other.example.com/episode1.mp3",
            "Episode 2",
        ));
    }
}
