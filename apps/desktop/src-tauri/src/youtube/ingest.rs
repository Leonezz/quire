use super::auth::{cookie_header_for_youtube, fetch_youtube_page_with_cookies};
use super::identity::{
    canonical_youtube_watch_url, classify_youtube_url, format_clock, parse_clock_str,
    valid_youtube_video_id, youtube_channel_feed_url, YoutubeTarget,
};
use crate::http::{assert_public_http_url, fetch_page, FetchError, PAGE_ACCEPT};
use crate::types::{MediaChapter, SourceDetection};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YoutubeCaptionTrack {
    pub base_url: String,
    pub language_code: String,
    pub is_auto: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoryboardLevel {
    pub base_template: String,
    pub level_index: usize,
    pub frame_width: u32,
    pub frame_height: u32,
    pub total_count: u32,
    pub cols: u32,
    pub rows: u32,
    pub interval_ms: u64,
    pub name_pattern: String,
    pub sigh: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoryboardCropRegion {
    pub index: u32,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub time_sec: f64,
    pub caption: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StoryboardSheetBatch {
    pub sheet_url: String,
    pub regions: Vec<StoryboardCropRegion>,
}

#[derive(Debug, Clone)]
pub struct YoutubeWatchMetadata {
    pub video_id: String,
    pub title: String,
    pub author: Option<String>,
    pub channel_id: Option<String>,
    pub duration_sec: Option<u32>,
    pub description: Option<String>,
    pub published_at: Option<String>,
    pub captions: Vec<YoutubeCaptionTrack>,
    pub chapters: Vec<MediaChapter>,
    pub storyboard: Option<StoryboardLevel>,
}

/// Extracts a balanced `{ ... }` JSON object assigned right after `marker` inside HTML/JS.
pub fn extract_json_after(html: &str, marker: &str) -> Option<serde_json::Value> {
    let start_marker = html.find(marker)?;
    let after = &html[start_marker + marker.len()..];
    let brace_offset = after.find('{')?;
    let slice = &after[brace_offset..];

    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut end_byte = None;

    for (idx, ch) in slice.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    end_byte = Some(idx + ch.len_utf8());
                    break;
                }
            }
            _ => {}
        }
    }

    let end = end_byte?;
    serde_json::from_str(&slice[..end]).ok()
}

pub fn extract_chapters_from_description(description: &str) -> Vec<MediaChapter> {
    let line_re = Regex::new(
        r"^\s*(?:[-*•]\s*)?(?:\(|\[)?(\d{1,2}:\d{2}(?::\d{2})?)(?:\)|\])?(?:\s*[-–—:|·]\s*|\s+)(.+?)\s*$",
    )
    .unwrap();
    let mut chapters: Vec<MediaChapter> = Vec::new();
    let mut last_sec = -1.0_f64;

    for line in description.lines() {
        let Some(caps) = line_re.captures(line) else {
            continue;
        };
        let Some(sec) = parse_clock_str(caps.get(1).map(|m| m.as_str()).unwrap_or("")) else {
            continue;
        };
        let title = caps
            .get(2)
            .map(|m| m.as_str().trim().trim_matches(&['-', '–', '—', ':'][..]).trim())
            .unwrap_or("");
        if title.is_empty() || title.len() > 140 || sec < last_sec {
            continue;
        }
        if chapters.iter().any(|c| (c.start_sec - sec).abs() < 0.5) {
            continue;
        }
        last_sec = sec;
        chapters.push(MediaChapter {
            start_sec: sec,
            title: title.to_string(),
        });
    }
    if chapters.len() >= 2 {
        chapters
    } else {
        Vec::new()
    }
}

fn text_of_yt_value(val: &serde_json::Value) -> Option<String> {
    if let Some(s) = val.get("simpleText").and_then(|v| v.as_str()) {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(runs) = val.get("runs").and_then(|v| v.as_array()) {
        let joined: String = runs
            .iter()
            .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
            .collect();
        let trimmed = joined.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn collect_macro_markers(node: &serde_json::Value, out: &mut Vec<MediaChapter>) {
    match node {
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_macro_markers(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            if let Some(renderer) = map.get("macroMarkersListItemRenderer") {
                let title = renderer.get("title").and_then(text_of_yt_value);
                let start_sec = renderer
                    .pointer("/onTap/watchEndpoint/startTimeSeconds")
                    .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok()))
                    .or_else(|| {
                        let clock = renderer.get("timeDescription").and_then(text_of_yt_value)?;
                        parse_clock_str(&clock)
                    });
                if let (Some(title), Some(sec)) = (title, start_sec) {
                    if sec >= 0.0 && !out.iter().any(|c| (c.start_sec - sec).abs() < 0.5) {
                        out.push(MediaChapter { start_sec: sec, title });
                    }
                }
            }
            for val in map.values() {
                collect_macro_markers(val, out);
            }
        }
        _ => {}
    }
}

pub fn parse_storyboard_spec(spec: &str, duration_sec: Option<u32>) -> Option<StoryboardLevel> {
    let parts: Vec<&str> = spec.split('|').collect();
    if parts.len() < 2 {
        return None;
    }
    let base_template = parts[0].trim();
    if !base_template.starts_with("https://") && !base_template.starts_with("http://") {
        return None;
    }

    let mut best: Option<StoryboardLevel> = None;
    for (idx, raw_level) in parts[1..].iter().enumerate() {
        let fields: Vec<&str> = raw_level.split('#').collect();
        if fields.len() < 8 {
            continue;
        }
        let Ok(frame_width) = fields[0].parse::<u32>() else {
            continue;
        };
        let Ok(frame_height) = fields[1].parse::<u32>() else {
            continue;
        };
        let Ok(total_count) = fields[2].parse::<u32>() else {
            continue;
        };
        let Ok(cols) = fields[3].parse::<u32>() else {
            continue;
        };
        let Ok(rows) = fields[4].parse::<u32>() else {
            continue;
        };
        let raw_interval = fields[5].parse::<u64>().unwrap_or(0);
        if frame_width == 0 || frame_height == 0 || total_count == 0 || cols == 0 || rows == 0 {
            continue;
        }
        let interval_ms = if raw_interval > 0 {
            raw_interval
        } else if let Some(dur) = duration_sec.filter(|&d| d > 0) {
            ((dur as u64) * 1000 / (total_count as u64)).max(1000)
        } else {
            5000
        };
        let candidate = StoryboardLevel {
            base_template: base_template.to_string(),
            level_index: idx,
            frame_width,
            frame_height,
            total_count,
            cols,
            rows,
            interval_ms,
            name_pattern: fields[6].to_string(),
            sigh: fields[7].to_string(),
        };
        let replace = match &best {
            None => true,
            Some(prev) => {
                candidate.frame_width * candidate.frame_height
                    >= prev.frame_width * prev.frame_height
            }
        };
        if replace {
            best = Some(candidate);
        }
    }
    best
}

impl StoryboardLevel {
    pub fn sheet_url(&self, sheet_idx: u32) -> String {
        let sheet_name = self.name_pattern.replace("$M", &sheet_idx.to_string());
        let mut u = self
            .base_template
            .replace("$L", &self.level_index.to_string())
            .replace("$N", &sheet_name);
        if !self.sigh.is_empty() {
            let sep = if u.contains('?') { '&' } else { '?' };
            let encoded_sigh: String =
                url::form_urlencoded::byte_serialize(self.sigh.as_bytes()).collect();
            u.push(sep);
            u.push_str("sigh=");
            u.push_str(&encoded_sigh);
        }
        u
    }
}

pub fn plan_storyboard_crops(
    level: &StoryboardLevel,
    chapters: &[MediaChapter],
    duration_sec: Option<u32>,
) -> Vec<StoryboardSheetBatch> {
    let per_sheet = level.cols * level.rows;
    if per_sheet == 0 || level.total_count == 0 || level.interval_ms == 0 {
        return Vec::new();
    }
    let max_sec = duration_sec.map(|d| d as f64).unwrap_or_else(|| {
        ((level.total_count as u64 * level.interval_ms) as f64) / 1000.0
    });

    let targets: Vec<(f64, String)> = if !chapters.is_empty() {
        chapters
            .iter()
            .take(14)
            .map(|ch| {
                (
                    ch.start_sec,
                    format!("{} · {}", format_clock(ch.start_sec), ch.title),
                )
            })
            .collect()
    } else if max_sec >= 180.0 {
        let step = (max_sec / 6.0).clamp(180.0, 480.0);
        let mut pts = Vec::new();
        let mut t = 15.0;
        while t < max_sec - 10.0 && pts.len() < 8 {
            pts.push((t, format_clock(t)));
            t += step;
        }
        pts
    } else {
        Vec::new()
    };

    let mut seen_frames = std::collections::HashSet::new();
    let mut by_sheet: BTreeMap<u32, (String, Vec<StoryboardCropRegion>)> = BTreeMap::new();
    let mut next_index = 1u32;

    for (time_sec, caption) in targets {
        // Sample 2s after chapter start to avoid black transition fades on slides
        let sample_sec = (time_sec + 2.0).min((max_sec - 1.0).max(0.0));
        let frame_idx = (((sample_sec * 1000.0) / (level.interval_ms as f64)).floor() as u32)
            .min(level.total_count.saturating_sub(1));
        if !seen_frames.insert(frame_idx) {
            continue;
        }
        let sheet_idx = frame_idx / per_sheet;
        let in_sheet = frame_idx % per_sheet;
        let row = in_sheet / level.cols;
        let col = in_sheet % level.cols;
        let region = StoryboardCropRegion {
            index: next_index,
            x: col * level.frame_width,
            y: row * level.frame_height,
            width: level.frame_width,
            height: level.frame_height,
            time_sec,
            caption,
        };
        next_index += 1;
        by_sheet
            .entry(sheet_idx)
            .or_insert_with(|| (level.sheet_url(sheet_idx), Vec::new()))
            .1
            .push(region);
    }

    by_sheet
        .into_values()
        .map(|(sheet_url, regions)| StoryboardSheetBatch { sheet_url, regions })
        .collect()
}

fn clean_youtube_title(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_suffix(" - YouTube")
        .unwrap_or(trimmed)
        .trim();
    if stripped.eq_ignore_ascii_case("- youtube") || stripped.eq_ignore_ascii_case("youtube") {
        String::new()
    } else {
        stripped.to_string()
    }
}

fn decode_basic_xml_entities(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}

#[derive(Default)]
struct InitialVideoInfo {
    title: Option<String>,
    author: Option<String>,
    channel_id: Option<String>,
    description: Option<String>,
    published_at: Option<String>,
}

fn collect_initial_video_info(node: &serde_json::Value, out: &mut InitialVideoInfo) {
    match node {
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_initial_video_info(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            if let Some(primary) = map.get("videoPrimaryInfoRenderer") {
                if out.title.is_none() {
                    out.title = primary.get("title").and_then(text_of_yt_value);
                }
                if out.published_at.is_none() {
                    out.published_at = primary.get("dateText").and_then(text_of_yt_value);
                }
            }
            if let Some(secondary) = map.get("videoSecondaryInfoRenderer") {
                if out.author.is_none() {
                    out.author = secondary
                        .pointer("/owner/videoOwnerRenderer/title")
                        .and_then(text_of_yt_value);
                }
                if out.channel_id.is_none() {
                    out.channel_id = secondary
                        .pointer("/owner/videoOwnerRenderer/navigationEndpoint/browseEndpoint/browseId")
                        .and_then(|v| v.as_str())
                        .filter(|s| s.starts_with("UC"))
                        .map(String::from);
                }
                if out.description.is_none() {
                    out.description = secondary
                        .pointer("/attributedDescription/content")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or_else(|| secondary.get("description").and_then(text_of_yt_value));
                }
            }
            for val in map.values() {
                collect_initial_video_info(val, out);
            }
        }
        _ => {}
    }
}

pub fn parse_youtube_atom_entry_for_video(
    xml: &str,
    video_id: &str,
) -> Option<(Option<String>, Option<String>, Option<String>, Option<String>)> {
    let entry_re = Regex::new(r"(?s)<entry\b[^>]*>(.*?)</entry>").unwrap();
    let vid_re = Regex::new(r"<yt:videoId>\s*([^<\s]+)\s*</yt:videoId>").unwrap();
    let title_re = Regex::new(r"(?s)<title[^>]*>(.*?)</title>").unwrap();
    let author_re = Regex::new(r"(?s)<author>\s*<name[^>]*>(.*?)</name>").unwrap();
    let pub_re = Regex::new(r"<published>\s*([^<\s]+)\s*</published>").unwrap();
    let desc_re = Regex::new(r"(?s)<media:description[^>]*>(.*?)</media:description>").unwrap();

    for caps in entry_re.captures_iter(xml) {
        let block = caps.get(1)?.as_str();
        let Some(found_vid) = vid_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str())
        else {
            continue;
        };
        if found_vid != video_id {
            continue;
        }
        let title = title_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| decode_basic_xml_entities(m.as_str().trim()))
            .filter(|s| !s.is_empty());
        let author = author_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| decode_basic_xml_entities(m.as_str().trim()))
            .filter(|s| !s.is_empty());
        let published = pub_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().to_string())
            .filter(|s| !s.is_empty());
        let description = desc_re
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| decode_basic_xml_entities(m.as_str().trim()))
            .filter(|s| !s.is_empty());
        return Some((title, author, published, description));
    }
    None
}

pub fn parse_youtube_watch_html(html: &str, fallback_video_id: &str) -> YoutubeWatchMetadata {
    let player = extract_json_after(html, "ytInitialPlayerResponse =")
        .or_else(|| extract_json_after(html, "ytInitialPlayerResponse="));
    let initial_data = extract_json_after(html, "ytInitialData =")
        .or_else(|| extract_json_after(html, "ytInitialData="));

    let details = player.as_ref().and_then(|p| p.get("videoDetails"));
    let micro = player
        .as_ref()
        .and_then(|p| p.pointer("/microformat/playerMicroformatRenderer"));
    let mut init_info = InitialVideoInfo::default();
    if let Some(ref data) = initial_data {
        collect_initial_video_info(data, &mut init_info);
    }

    let video_id = details
        .and_then(|d| d.get("videoId"))
        .and_then(|v| v.as_str())
        .filter(|s| valid_youtube_video_id(s))
        .unwrap_or(fallback_video_id)
        .to_string();

    let html_title_re = Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap();
    let fallback_title = html_title_re
        .captures(html)
        .and_then(|c| c.get(1))
        .map(|m| clean_youtube_title(&decode_basic_xml_entities(m.as_str())))
        .filter(|s| !s.is_empty());

    let title = details
        .and_then(|d| d.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(init_info.title)
        .or(fallback_title)
        .unwrap_or_else(|| format!("YouTube video {video_id}"));

    let author = details
        .and_then(|d| d.get("author"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(init_info.author);

    let channel_id = details
        .and_then(|d| d.get("channelId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.starts_with("UC"))
        .map(String::from)
        .or(init_info.channel_id);

    let duration_sec = details
        .and_then(|d| d.get("lengthSeconds"))
        .and_then(|v| {
            v.as_str()
                .and_then(|s| s.parse::<u32>().ok())
                .or_else(|| v.as_u64().map(|n| n as u32))
        })
        .filter(|&d| d > 0);

    let description = details
        .and_then(|d| d.get("shortDescription"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(init_info.description);

    let published_at = micro
        .and_then(|m| m.get("publishDate").or_else(|| m.get("uploadDate")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(init_info.published_at);

    let mut captions: Vec<YoutubeCaptionTrack> = player
        .as_ref()
        .and_then(|p| p.pointer("/captions/playerCaptionsTracklistRenderer/captionTracks"))
        .and_then(|v| v.as_array())
        .map(|tracks| {
            tracks
                .iter()
                .filter_map(|t| {
                    let base_url = t.get("baseUrl")?.as_str()?.trim().to_string();
                    if base_url.is_empty() {
                        return None;
                    }
                    let language_code = t
                        .get("languageCode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("en")
                        .to_string();
                    let is_auto = t.get("kind").and_then(|v| v.as_str()) == Some("asr");
                    Some(YoutubeCaptionTrack {
                        base_url,
                        language_code,
                        is_auto,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    captions.sort_by_key(|track| {
        let lang = track.language_code.to_ascii_lowercase();
        let lang_rank = if lang.starts_with("en") || lang.starts_with("zh") {
            0
        } else {
            1
        };
        (if track.is_auto { 1 } else { 0 }, lang_rank)
    });

    let mut chapters = Vec::new();
    if let Some(ref data) = initial_data {
        collect_macro_markers(data, &mut chapters);
        chapters.sort_by(|a, b| {
            a.start_sec
                .partial_cmp(&b.start_sec)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    if chapters.len() < 2 {
        if let Some(ref desc) = description {
            let from_desc = extract_chapters_from_description(desc);
            if from_desc.len() >= 2 {
                chapters = from_desc;
            }
        }
    }

    let storyboard = player
        .as_ref()
        .and_then(|p| p.pointer("/storyboards/playerStoryboardSpecRenderer/spec"))
        .and_then(|v| v.as_str())
        .and_then(|spec| parse_storyboard_spec(spec, duration_sec));

    YoutubeWatchMetadata {
        video_id,
        title,
        author,
        channel_id,
        duration_sec,
        description,
        published_at,
        captions,
        chapters,
        storyboard,
    }
}

pub fn extract_channel_id_from_html(html: &str) -> Option<(String, Option<String>)> {
    let rss_re = Regex::new(
        r#"https://www\.youtube\.com/feeds/videos\.xml\?channel_id=(UC[A-Za-z0-9_-]{16,})"#,
    )
    .unwrap();
    let ext_re =
        Regex::new(r#""(?:externalId|channelId|browseId)"\s*:\s*"(UC[A-Za-z0-9_-]{16,})""#)
            .unwrap();
    let cid = rss_re
        .captures(html)
        .and_then(|c| c.get(1))
        .or_else(|| ext_re.captures(html).and_then(|c| c.get(1)))
        .map(|m| m.as_str().to_string())?;

    let og_title_re =
        Regex::new(r#"(?i)<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']"#).unwrap();
    let title_re = Regex::new(r"(?is)<title[^>]*>([^<]{1,200})</title>").unwrap();
    let title = og_title_re
        .captures(html)
        .and_then(|c| c.get(1))
        .or_else(|| title_re.captures(html).and_then(|c| c.get(1)))
        .map(|m| clean_youtube_title(&m.as_str().replace("&amp;", "&").replace("&#39;", "'")))
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("YouTube"));

    Some((cid, title))
}

#[derive(Deserialize)]
struct YoutubeOembedResponse {
    title: Option<String>,
    author_name: Option<String>,
    author_url: Option<String>,
}

/// Fetches YouTube watch metadata, automatically enriching from YouTube's public oEmbed API
/// and public Atom syndication feed (`feeds/videos.xml`) whenever the watch HTML omits
/// `videoDetails` (for example on unauthenticated datacenter/proxy exit IPs).
pub async fn fetch_youtube_watch_metadata(
    client: &reqwest::Client,
    video_id: &str,
) -> Result<YoutubeWatchMetadata, FetchError> {
    fetch_youtube_watch_metadata_with_cookies(client, video_id, None).await
}

pub async fn fetch_youtube_watch_metadata_with_cookies(
    client: &reqwest::Client,
    video_id: &str,
    youtube_cookies_json: Option<&str>,
) -> Result<YoutubeWatchMetadata, FetchError> {
    let cookie_hdr = youtube_cookies_json.and_then(cookie_header_for_youtube);
    let watch_url = canonical_youtube_watch_url(video_id);
    let parsed_watch = assert_public_http_url(&watch_url)?;
    let mut meta =
        match fetch_youtube_page_with_cookies(client, &parsed_watch, PAGE_ACCEPT, cookie_hdr.as_deref()).await {
            Ok(page) => {
                let html = String::from_utf8_lossy(&page.bytes);
                parse_youtube_watch_html(&html, video_id)
            }
            Err(_) => YoutubeWatchMetadata {
                video_id: video_id.to_string(),
                title: format!("YouTube video {video_id}"),
                author: None,
                channel_id: None,
                duration_sec: None,
                description: None,
                published_at: None,
                captions: Vec::new(),
                chapters: Vec::new(),
                storyboard: None,
            },
        };

    let placeholder_title = format!("YouTube video {video_id}");
    let mut author_url: Option<String> = None;

    if meta.title == placeholder_title || meta.author.is_none() || meta.channel_id.is_none() {
        let encoded_watch: String =
            url::form_urlencoded::byte_serialize(watch_url.as_bytes()).collect();
        if let Ok(oembed_u) = assert_public_http_url(&format!(
            "https://www.youtube.com/oembed?url={encoded_watch}&format=json"
        )) {
            if let Ok(oe_page) = fetch_page(client, &oembed_u, "application/json").await {
                if let Ok(oe) = serde_json::from_slice::<YoutubeOembedResponse>(&oe_page.bytes) {
                    if meta.title == placeholder_title {
                        if let Some(t) = oe.title.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                            meta.title = t;
                        }
                    }
                    if meta.author.is_none() {
                        meta.author = oe
                            .author_name
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                    }
                    author_url = oe
                        .author_url
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                }
            }
        }
    }

    if meta.channel_id.is_none() {
        if let Some(ref au) = author_url {
            if let Ok(parsed_au) = assert_public_http_url(au) {
                if let Some(YoutubeTarget::ChannelId { channel_id, .. }) =
                    classify_youtube_url(&parsed_au)
                {
                    meta.channel_id = Some(channel_id);
                } else if let Ok(ch_page) = fetch_youtube_page_with_cookies(
                    client,
                    &parsed_au,
                    PAGE_ACCEPT,
                    cookie_hdr.as_deref(),
                )
                .await
                {
                    let ch_html = String::from_utf8_lossy(&ch_page.bytes);
                    if let Some((cid, _)) = extract_channel_id_from_html(&ch_html) {
                        meta.channel_id = Some(cid);
                    }
                }
            }
        }
    }

    if (meta.description.is_none() || meta.published_at.is_none()) && meta.channel_id.is_some() {
        let feed_url = youtube_channel_feed_url(meta.channel_id.as_deref().unwrap_or(""));
        if let Ok(parsed_feed) = assert_public_http_url(&feed_url) {
            if let Ok(feed_page) =
                fetch_page(client, &parsed_feed, "application/atom+xml,text/xml,*/*").await
            {
                let xml = String::from_utf8_lossy(&feed_page.bytes);
                if let Some((f_title, f_author, f_pub, f_desc)) =
                    parse_youtube_atom_entry_for_video(&xml, video_id)
                {
                    if meta.title == placeholder_title {
                        if let Some(t) = f_title {
                            meta.title = t;
                        }
                    }
                    if meta.author.is_none() {
                        meta.author = f_author;
                    }
                    if meta.published_at.is_none() {
                        meta.published_at = f_pub;
                    }
                    if meta.description.is_none() {
                        if let Some(desc) = f_desc {
                            if meta.chapters.len() < 2 {
                                let ch = extract_chapters_from_description(&desc);
                                if ch.len() >= 2 {
                                    meta.chapters = ch;
                                }
                            }
                            meta.description = Some(desc);
                        }
                    }
                }
            }
        }
    }

    Ok(meta)
}

pub async fn detect_youtube_target(
    client: &reqwest::Client,
    target: YoutubeTarget,
) -> Result<SourceDetection, FetchError> {
    detect_youtube_target_with_cookies(client, target, None).await
}

pub async fn detect_youtube_target_with_cookies(
    client: &reqwest::Client,
    target: YoutubeTarget,
    youtube_cookies_json: Option<&str>,
) -> Result<SourceDetection, FetchError> {
    let cookie_hdr = youtube_cookies_json.and_then(cookie_header_for_youtube);
    match target {
        YoutubeTarget::DirectFeed {
            feed_url,
            channel_id,
        } => {
            let u = assert_public_http_url(&feed_url)?;
            let title = if let Ok(page) =
                fetch_page(client, &u, "application/atom+xml,text/xml,*/*").await
            {
                let head = String::from_utf8_lossy(&page.bytes[..page.bytes.len().min(32 * 1024)]);
                Regex::new(r"(?s)<feed\b[^>]*>.*?<title[^>]*>([^<]{1,200})</title>")
                    .unwrap()
                    .captures(&head)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            Ok(SourceDetection::Youtube {
                url: feed_url,
                channel_id,
                title,
            })
        }
        YoutubeTarget::ChannelId {
            channel_id,
            feed_url,
        } => {
            let u = assert_public_http_url(&feed_url)?;
            let title = if let Ok(page) =
                fetch_page(client, &u, "application/atom+xml,text/xml,*/*").await
            {
                let head = String::from_utf8_lossy(&page.bytes[..page.bytes.len().min(32 * 1024)]);
                Regex::new(r"(?s)<feed\b[^>]*>.*?<title[^>]*>([^<]{1,200})</title>")
                    .unwrap()
                    .captures(&head)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            Ok(SourceDetection::Youtube {
                url: feed_url,
                channel_id: Some(channel_id),
                title,
            })
        }
        YoutubeTarget::Playlist { feed_url, .. } => {
            let u = assert_public_http_url(&feed_url)?;
            let title = if let Ok(page) =
                fetch_page(client, &u, "application/atom+xml,text/xml,*/*").await
            {
                let head = String::from_utf8_lossy(&page.bytes[..page.bytes.len().min(32 * 1024)]);
                Regex::new(r"(?s)<feed\b[^>]*>.*?<title[^>]*>([^<]{1,200})</title>")
                    .unwrap()
                    .captures(&head)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            };
            Ok(SourceDetection::Youtube {
                url: feed_url,
                channel_id: None,
                title,
            })
        }
        YoutubeTarget::ChannelPage { page_url } => {
            let u = assert_public_http_url(&page_url)?;
            let page =
                fetch_youtube_page_with_cookies(client, &u, PAGE_ACCEPT, cookie_hdr.as_deref())
                    .await?;
            let html = String::from_utf8_lossy(&page.bytes);
            let Some((cid, title)) = extract_channel_id_from_html(&html) else {
                return Err(FetchError::new(
                    "YOUTUBE_CHANNEL_NOT_FOUND",
                    "Could not resolve a YouTube channel feed from that URL.",
                ));
            };
            Ok(SourceDetection::Youtube {
                url: youtube_channel_feed_url(&cid),
                channel_id: Some(cid),
                title,
            })
        }
        YoutubeTarget::Video {
            video_id,
            watch_url,
        } => {
            let placeholder = format!("YouTube video {video_id}");
            let (title, duration_sec, feed, feed_title) =
                match fetch_youtube_watch_metadata_with_cookies(
                    client,
                    &video_id,
                    youtube_cookies_json,
                )
                .await
                {
                    Ok(meta) => {
                        let feed = meta.channel_id.as_deref().map(youtube_channel_feed_url);
                        let clean_title = if meta.title == placeholder {
                            None
                        } else {
                            Some(meta.title)
                        };
                        (clean_title, meta.duration_sec, feed, meta.author)
                    }
                    Err(_) => (None, None, None, None),
                };
            Ok(SourceDetection::Episode {
                url: watch_url,
                media_kind: "video".into(),
                title,
                duration_sec,
                feed,
                feed_title,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_player_response_captions_chapters_and_storyboard_crops() {
        let html = r#"<!doctype html><html><head><title>Intro to Large Language Models - YouTube</title></head><body>
        <script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"zjkBMFhNj_g","title":"Intro to Large Language Models","lengthSeconds":"3600","channelId":"UCXUPKJO5MZQN11PqgIvyuvQ","author":"Andrej Karpathy","shortDescription":"00:00 Intro to {LLMs}\n05:00 Pretraining Stage\n15:30 Fine-tuning & RLHF"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=zjkBMFhNj_g&kind=asr","languageCode":"en","kind":"asr"},{"baseUrl":"https://www.youtube.com/api/timedtext?v=zjkBMFhNj_g&lang=en","languageCode":"en"}]}},"storyboards":{"playerStoryboardSpecRenderer":{"spec":"https://i.ytimg.com/sb/zjkBMFhNj_g/storyboard3_L$L/$N.jpg?sqp=1|160#90#100#5#5#10000#M$M#rs$AOn1|320#180#100#3#3#10000#M$M#rs$AOn2"}}};</script>
        </body></html>"#;

        let meta = parse_youtube_watch_html(html, "zjkBMFhNj_g");
        assert_eq!(meta.title, "Intro to Large Language Models");
        assert_eq!(meta.author.as_deref(), Some("Andrej Karpathy"));
        assert_eq!(meta.channel_id.as_deref(), Some("UCXUPKJO5MZQN11PqgIvyuvQ"));
        assert_eq!(meta.duration_sec, Some(3600));
        assert_eq!(meta.captions.len(), 2);
        assert!(!meta.captions[0].is_auto);
        assert!(meta.captions[1].is_auto);
        assert_eq!(meta.chapters.len(), 3);
        assert_eq!(meta.chapters[1].start_sec, 300.0);
        assert_eq!(meta.chapters[1].title, "Pretraining Stage");

        let sb = meta.storyboard.expect("storyboard");
        assert_eq!(sb.frame_width, 320);
        assert_eq!(sb.frame_height, 180);
        assert_eq!(sb.cols, 3);
        assert_eq!(sb.rows, 3);

        let batches = plan_storyboard_crops(&sb, &meta.chapters, meta.duration_sec);
        assert!(!batches.is_empty());
        let all_regions: Vec<_> = batches.iter().flat_map(|b| b.regions.iter()).collect();
        assert_eq!(all_regions.len(), 3);
        assert_eq!((all_regions[1].x, all_regions[1].y), (0, 180));
        assert!(batches
            .iter()
            .any(|b| b.sheet_url.contains("storyboard3_L1/M3.jpg") && b.sheet_url.contains("sigh=")));
    }

    #[test]
    fn rejects_dash_youtube_placeholder_and_parses_atom_entry_fallback() {
        let login_gated_html = r#"<!doctype html><html><head><title> - YouTube</title></head><body>
        <script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you’re not a bot"}};</script>
        </body></html>"#;
        let meta = parse_youtube_watch_html(login_gated_html, "zjkBMFhNj_g");
        assert_eq!(meta.title, "YouTube video zjkBMFhNj_g");
        assert_ne!(meta.title, "- YouTube");

        let atom_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <yt:videoId>zjkBMFhNj_g</yt:videoId>
            <title>[1hr Talk] Intro to Large Language Models</title>
            <author><name>Andrej Karpathy</name></author>
            <published>2023-11-23T02:27:48+00:00</published>
            <media:group>
              <media:description>00:00 Intro &amp; Motivation
05:10 LLM Inference</media:description>
            </media:group>
          </entry>
        </feed>"#;
        let parsed =
            parse_youtube_atom_entry_for_video(atom_xml, "zjkBMFhNj_g").expect("matched entry");
        assert_eq!(
            parsed.0.as_deref(),
            Some("[1hr Talk] Intro to Large Language Models")
        );
        assert_eq!(parsed.1.as_deref(), Some("Andrej Karpathy"));
        assert_eq!(parsed.2.as_deref(), Some("2023-11-23T02:27:48+00:00"));
        assert_eq!(
            parsed.3.as_deref(),
            Some("00:00 Intro & Motivation\n05:10 LLM Inference")
        );
    }
}
