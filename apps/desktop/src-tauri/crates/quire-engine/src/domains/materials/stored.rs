use super::model::{
    view_label, ArtifactBody, ArtifactInfo, CaptureInfo, ContentNormalizationQuality, Creator,
    ExtractionInfo, MaterialMeta, MaterialRecord, MaterialSummary, MaterialView,
    MaterialViewContent, MediaInfo, NormalizationProblem, PdfInfo, ReaderPayload, TranscriptAnchor,
    SHOWNOTES_VIEW_MEDIA_TYPE, TRANSCRIPT_VIEW_MEDIA_TYPE,
};
use crate::domains::feeds::{
    arxiv_id_of_url, parse_arxiv_paper_url, parse_rfc_url, parse_scholarly_url, ArxivUrlKind,
};
use crate::normalizer::TranscriptKeyframeDto;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::LazyLock;
use url::Url;

static BYLINE_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*by\s+").unwrap());
static BYLINE_SPLIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r",|\band\b|&|·").unwrap());

pub fn artifact_media_type(artifact_type: &str) -> Option<&'static str> {
    match artifact_type {
        "html" => Some("application/vnd.quire.artifact+html"),
        "svg" => Some("application/vnd.quire.artifact+svg"),
        "react" => Some("application/vnd.quire.artifact+react"),
        "mermaid" => Some("application/vnd.quire.artifact+mermaid"),
        _ => None,
    }
}

pub fn is_artifact_media_type(media_type: &str) -> bool {
    matches!(
        media_type,
        "application/vnd.quire.artifact+html"
            | "application/vnd.quire.artifact+svg"
            | "application/vnd.quire.artifact+react"
            | "application/vnd.quire.artifact+mermaid"
    )
}

pub fn view_id_for_media_type(media_type: &str) -> &'static str {
    if media_type == "application/pdf" {
        "pdf"
    } else if media_type == TRANSCRIPT_VIEW_MEDIA_TYPE {
        "transcript"
    } else if media_type == SHOWNOTES_VIEW_MEDIA_TYPE {
        "shownotes"
    } else if matches!(media_type, "text/markdown" | "text/x-markdown" | "text/plain") {
        "markdown"
    } else if is_artifact_media_type(media_type) {
        "artifact"
    } else {
        "web"
    }
}

/// Plain text of reader-v2 phrasing when it holds only text-like nodes (no link, image or break);
/// `None` as soon as anything else appears.
fn plain_phrasing_text(nodes: &[serde_json::Value], out: &mut String) -> Option<()> {
    for node in nodes {
        match node.get("type").and_then(|t| t.as_str())? {
            "text" | "inlineCode" => out.push_str(node.get("value").and_then(|v| v.as_str())?),
            "emphasis" | "strong" | "delete" => {
                plain_phrasing_text(node.get("children")?.as_array()?, out)?
            }
            _ => return None,
        }
    }
    Some(())
}

fn squeeze_ws(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Markdown documents stored before the title became metadata still begin their reader document with
/// the `# H1` the title was read from. Lift that heading out on read so every Markdown record meets the
/// same invariant (the body never repeats the title). Exact: only a plain-text H1 equal to the stored
/// title, never one that a local link targets.
pub fn lift_legacy_markdown_title(record: &mut StoredRecord) {
    if view_id_for_media_type(&record.media_type) != "markdown"
        || record.origin == "agent"
        || record.artifact.is_some()
    {
        return;
    }
    let title = squeeze_ws(&record.title);
    if title.is_empty() {
        return;
    }
    let Some(reader) = record.reader.as_mut() else {
        return;
    };
    if reader.schema != "reader.document.v2" {
        return;
    }
    let Ok(mut doc) = serde_json::from_str::<serde_json::Value>(&reader.payload) else {
        return;
    };
    let Some(children) = doc.get_mut("children").and_then(|c| c.as_array_mut()) else {
        return;
    };
    let Some(first) = children.first() else {
        return;
    };
    let is_h1 = first.get("type").and_then(|t| t.as_str()) == Some("heading")
        && first.get("depth").and_then(|d| d.as_u64()) == Some(1);
    if !is_h1 {
        return;
    }
    let mut text = String::new();
    let plain = first
        .get("children")
        .and_then(|c| c.as_array())
        .and_then(|c| plain_phrasing_text(c, &mut text));
    if plain.is_none() || squeeze_ws(&text) != title {
        return;
    }
    if let Some(anchor) = first.get("anchor").and_then(|a| a.as_str()) {
        if reader.payload.contains(&format!("\"targetAnchor\":\"{anchor}\"")) {
            return;
        }
    }
    children.remove(0);
    if let Ok(payload) = serde_json::to_string(&doc) {
        reader.payload = payload;
    }
}

pub fn is_html_media(media_type: &str) -> bool {
    media_type == "text/html" || media_type == "application/xhtml+xml"
}

pub fn looks_like_pdf(bytes: &[u8]) -> bool {
    bytes.len() > 4 && &bytes[0..4] == b"%PDF"
}

pub fn is_pdf(bytes: &[u8], media_type: &str) -> bool {
    media_type == "application/pdf"
        || (media_type == "application/octet-stream" && looks_like_pdf(bytes))
}

pub fn media_type_for_name(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" => "text/markdown",
        "txt" => "text/plain",
        "html" | "htm" | "xhtml" => "text/html",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRecord {
    pub id: String,
    pub url: String,
    pub final_url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byline: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    pub fetched_at: String,
    pub reading_minutes: u32,
    pub origin: String,
    pub media_type: String,
    #[serde(default)]
    pub quality: ContentNormalizationQuality,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lineage: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rebuilt_as: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<ArtifactInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extraction: Option<ExtractionInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf: Option<PdfInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<MediaInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture: Option<CaptureInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arxiv_version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extracted: Option<MaterialMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_meta: Option<MaterialMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub views: Option<Vec<MaterialView>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_view: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reader: Option<ReaderPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_anchors: Option<Vec<TranscriptAnchor>>,
    #[serde(default)]
    pub problems: Vec<NormalizationProblem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRevision {
    pub version: u32,
    pub updated_at: String,
    pub title: String,
    pub source: String,
}

pub fn artifact_info_of(record: &StoredRecord) -> Option<ArtifactInfo> {
    if record.origin != "agent" {
        return None;
    }
    Some(record.artifact.clone().unwrap_or_else(|| ArtifactInfo {
        artifact_type: "markdown".into(),
        language: None,
        version: 1,
        updated_at: record.fetched_at.clone(),
    }))
}

pub fn artifact_source_of(record: &StoredRecord) -> Option<String> {
    record
        .artifact_source
        .clone()
        .or_else(|| record.markdown.clone())
}

pub fn byline_of(creators: Option<&[Creator]>) -> Option<String> {
    let list = creators?;
    if list.is_empty() {
        return None;
    }
    let authors: Vec<&str> = list
        .iter()
        .filter(|c| c.role == "author")
        .map(|c| c.name.as_str())
        .collect();
    if !authors.is_empty() {
        return Some(authors.join(", "));
    }
    let editors: Vec<String> = list
        .iter()
        .filter(|c| c.role == "editor")
        .map(|c| format!("{} (ed.)", c.name))
        .collect();
    if !editors.is_empty() {
        return Some(editors.join(", "));
    }
    Some(
        list.iter()
            .map(|c| c.name.as_str())
            .collect::<Vec<_>>()
            .join(", "),
    )
}

pub fn published_at_of(date: Option<&str>) -> Option<String> {
    let d = date?;
    if d.len() >= 11 && d.as_bytes()[10] == b'T' {
        return Some(d.to_string());
    }
    if d.len() == 10 && d.as_bytes()[4] == b'-' && d.as_bytes()[7] == b'-' {
        return Some(format!("{d}T00:00:00.000Z"));
    }
    None
}

fn creators_from_byline(byline: Option<&str>) -> Option<Vec<Creator>> {
    let raw = byline?.trim();
    if raw.is_empty() {
        return None;
    }
    let stripped = BYLINE_PREFIX_RE.replace(raw, "");
    let list: Vec<Creator> = BYLINE_SPLIT_RE
        .split(&stripped)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .take(50)
        .map(|name| Creator {
            role: "author".into(),
            name: name.to_string(),
            given: None,
            family: None,
        })
        .collect();
    if list.is_empty() {
        None
    } else {
        Some(list)
    }
}

pub fn fallback_extracted_for(record: &StoredRecord) -> MaterialMeta {
    let arxiv_from_url = Url::parse(&record.final_url)
        .ok()
        .and_then(|u| arxiv_id_of_url(&u));
    let mut meta = record.item_meta.clone().unwrap_or_default();
    if meta.title.is_none() && !record.title.is_empty() {
        meta.title = Some(record.title.clone());
    }
    if meta.creators.is_none() {
        meta.creators = creators_from_byline(record.byline.as_deref());
    }
    if meta.date.is_none() {
        meta.date = record.published_at.clone();
    }
    if meta.language.is_none() {
        meta.language = record.lang.clone();
    }
    if meta.arxiv_id.is_none() {
        meta.arxiv_id = arxiv_from_url;
    }
    let kind = if record.origin == "agent" {
        "note"
    } else if meta.arxiv_id.is_some() {
        "preprint"
    } else if let Some(k) = meta.kind.as_deref() {
        k
    } else if record.origin == "email" {
        "newsletter"
    } else if record.origin == "feed" {
        "blogPost"
    } else if record.media_type == "application/pdf" {
        "document"
    } else {
        "webpage"
    };
    meta.kind = Some(kind.into());
    meta.url = Some(record.final_url.clone());
    meta.accessed = Some(record.fetched_at.clone());
    meta
}

pub fn is_bare_url_host(candidate: &str, urls: &[&str]) -> bool {
    let trimmed = candidate.trim().trim_start_matches("www.").to_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    urls.iter().any(|u| {
        Url::parse(u)
            .ok()
            .and_then(|parsed| parsed.host_str().map(|h| h.trim_start_matches("www.").to_lowercase()))
            .is_some_and(|h| h == trimmed)
    })
}

fn effective_origin_of(record: &StoredRecord) -> String {
    if record.origin == "feed"
        && (record.url.starts_with("quire-mail://")
            || record.final_url.starts_with("quire-mail://")
            || record
                .item_meta
                .as_ref()
                .and_then(|m| m.kind.as_deref())
                == Some("newsletter"))
    {
        return "email".into();
    }
    record.origin.clone()
}

pub fn extracted_of(record: &StoredRecord) -> MaterialMeta {
    let mut ext = record
        .extracted
        .clone()
        .unwrap_or_else(|| fallback_extracted_for(record));
    if record.origin == "file" {
        // The normalizer's base URL for relative paths is not an external source.
        if ext
            .url
            .as_deref()
            .is_some_and(|url| url.starts_with("https://file.local/"))
        {
            ext.url = None;
        }
        // Decode only a filename fallback, never an authored title or override.
        if let Some(name) = record.url.strip_prefix("file:///") {
            let fallback = if record.media_type == "application/pdf" {
                name.trim_end_matches(".pdf").trim_end_matches(".PDF")
            } else {
                name
            };
            if ext.title.as_deref() == Some(fallback) || ext.title.as_deref() == Some("file.local")
            {
                // Older files used + for a space and %2B for a literal plus.
                if let Some((decoded, _)) = url::form_urlencoded::parse(fallback.as_bytes()).next()
                {
                    ext.title = Some(decoded.into_owned());
                }
            }
        }
    }
    if let Some(ref current_title) = ext.title {
        if is_bare_url_host(current_title, &[&record.final_url, &record.url]) {
            if let Some(item_title) = record
                .item_meta
                .as_ref()
                .and_then(|m| m.title.as_deref())
                .map(str::trim)
                .filter(|t| !t.is_empty() && !is_bare_url_host(t, &[&record.final_url, &record.url]))
            {
                ext.title = Some(item_title.to_string());
            }
        }
    }
    ext
}

pub fn apply_overrides(
    extracted: &MaterialMeta,
    overrides: Option<&MaterialMeta>,
) -> MaterialMeta {
    let Some(ov) = overrides else {
        return extracted.clone();
    };
    let mut base = serde_json::to_value(extracted).unwrap_or_else(|_| serde_json::json!({}));
    let ov_val = serde_json::to_value(ov).unwrap_or_else(|_| serde_json::json!({}));
    if let (Some(base_map), Some(ov_map)) = (base.as_object_mut(), ov_val.as_object()) {
        for (k, v) in ov_map {
            let empty = v.is_null()
                || v.as_str().is_some_and(str::is_empty)
                || v.as_array().is_some_and(Vec::is_empty);
            if !empty {
                base_map.insert(k.clone(), v.clone());
            }
        }
    }
    serde_json::from_value(base).unwrap_or_else(|_| extracted.clone())
}

pub fn primary_view_of(record: &StoredRecord) -> String {
    if let Some(ref pv) = record.primary_view {
        if pv != "text" {
            return pv.clone();
        }
        if record.pdf.is_some()
            || record
                .views
                .as_ref()
                .is_some_and(|vs| vs.iter().any(|v| v.id == "pdf"))
        {
            return "pdf".into();
        }
    }
    view_id_for_media_type(&record.media_type).to_string()
}

fn stored_views(record: &StoredRecord) -> Vec<MaterialView> {
    if let Some(v) = &record.views {
        let filtered: Vec<MaterialView> = v
            .iter()
            .filter(|view| view.id != "text")
            .cloned()
            .collect();
        if !filtered.is_empty() {
            return filtered;
        }
    }
    let id = view_id_for_media_type(&record.media_type);
    let byte_length = record
        .pdf
        .as_ref()
        .map(|p| p.byte_length)
        .or_else(|| record.capture.as_ref().map(|c| c.byte_length));
    vec![MaterialView {
        id: id.into(),
        label: view_label(id).into(),
        url: record.final_url.clone(),
        media_type: record.media_type.clone(),
        status: "ready".into(),
        fetched_at: Some(record.fetched_at.clone()),
        byte_length,
        pdf: record.pdf.clone(),
        error: None,
    }]
}

// CSRC gives the actual edition's download URL in a labelled field. Do not pick
// an arbitrary PDF from the bibliography or try to construct one from the DOI.
fn nist_pdf_url(reader: &ReaderPayload) -> Option<String> {
    if reader.schema != "reader.document.v2" {
        return None;
    }
    let root: serde_json::Value = serde_json::from_str(&reader.payload).ok()?;
    root["children"].as_array()?.iter().find_map(|list| {
        if list["type"] != "descriptionList" {
            return None;
        }
        list["children"].as_array()?.windows(2).find_map(|pair| {
            let (term, details) = (&pair[0], &pair[1]);
            if term["type"] != "descriptionTerm"
                || term["children"][0]["value"] != "PDF"
                || details["type"] != "descriptionDetails"
            {
                return None;
            }
            let link = &details["children"][0]["children"][0];
            if link["type"] != "link" {
                return None;
            }
            let url = crate::infra::net::assert_public_http_url(link["url"].as_str()?).ok()?;
            (url.scheme() == "https"
                && url.host_str() == Some("nvlpubs.nist.gov")
                && url.port().is_none()
                && url.path().starts_with("/nistpubs/")
                && url.path().to_ascii_lowercase().ends_with(".pdf"))
            .then(|| url.to_string())
        })
    })
}

fn companion_pdf_url(record: &StoredRecord) -> Option<String> {
    let url = Url::parse(&record.final_url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if url.host_str() == Some("csrc.nist.gov") && url.path().starts_with("/pubs/") {
        return nist_pdf_url(record.reader.as_ref()?);
    }
    if let Some(mut paper) = parse_arxiv_paper_url(&url) {
        paper.version = paper.version.or(record.arxiv_version);
        return Some(paper.pdf_url());
    }
    if let Some(paper) = parse_scholarly_url(&url) {
        return Some(paper.pdf_url());
    }
    parse_rfc_url(&url)?.pdf_url()
}

/// Older captures may only have the web view. Offer the same companion when
/// displaying and fetching the record, without changing its identity or writing
/// anything on read. A stored view (including a failed attempt) always wins.
pub fn views_of(record: &StoredRecord) -> Vec<MaterialView> {
    let mut views = stored_views(record);
    if !matches!(record.origin.as_str(), "web" | "feed")
        || !is_html_media(&record.media_type)
        || views.iter().any(|v| v.id == "pdf")
        || primary_view_of(record) != "web"
    {
        return views;
    }
    if let Some(url) = companion_pdf_url(record) {
        views.push(MaterialView {
            id: "pdf".into(),
            label: view_label("pdf").into(),
            url,
            media_type: "application/pdf".into(),
            status: "available".into(),
            fetched_at: None,
            byte_length: None,
            pdf: None,
            error: None,
        });
    }
    views
}

pub fn with_primary_view(mut record: StoredRecord) -> StoredRecord {
    let has_valid_views = record
        .views
        .as_ref()
        .is_some_and(|v| !v.is_empty() && v.iter().all(|view| view.id != "text"));
    let has_valid_primary = record
        .primary_view
        .as_deref()
        .is_some_and(|pv| pv != "text");
    if has_valid_views && has_valid_primary {
        return record;
    }
    let views = views_of(&record);
    let primary = primary_view_of(&record);
    record.views = Some(views);
    record.primary_view = Some(primary);
    record
}

pub fn upsert_view(views: &[MaterialView], view: MaterialView) -> Vec<MaterialView> {
    if views.iter().any(|v| v.id == view.id) {
        return views
            .iter()
            .map(|v| {
                if v.id == view.id {
                    view.clone()
                } else {
                    v.clone()
                }
            })
            .collect();
    }
    let mut out = views.to_vec();
    out.push(view);
    out
}

pub fn merge_views(previous: &StoredRecord, mut next: StoredRecord) -> StoredRecord {
    let primary = primary_view_of(&next);
    let prev_primary = primary_view_of(previous);
    let mut views = views_of(&next);
    // Inferred links belong to the capture that produced them. A newer
    // revision can have a different download URL, especially on arXiv.
    for carried in stored_views(previous) {
        if carried.id != primary && carried.id != prev_primary {
            views = upsert_view(&views, carried);
        }
    }
    next.views = Some(views);
    next.primary_view = Some(primary);
    next
}

pub fn primary_content_of(record: &StoredRecord) -> MaterialViewContent {
    let artifact_body = artifact_info_of(record).and_then(|info| {
        if matches!(
            info.artifact_type.as_str(),
            "html" | "svg" | "react" | "mermaid"
        ) {
            record.artifact_source.as_ref().map(|source| ArtifactBody {
                artifact_type: info.artifact_type,
                source: source.clone(),
                version: info.version,
            })
        } else {
            None
        }
    });
    MaterialViewContent {
        view: primary_view_of(record),
        media_type: record.media_type.clone(),
        pdf: record.pdf.clone(),
        reader: record.reader.clone(),
        markdown: record.markdown.clone(),
        plain: record.plain.clone(),
        reading_minutes: record.reading_minutes,
        quality: record.quality.clone(),
        problems: record.problems.clone(),
        time_anchors: record.time_anchors.clone(),
        artifact_body,
    }
}

pub fn effective_of(record: &StoredRecord, overrides: Option<MaterialMeta>) -> MaterialRecord {
    let extracted = extracted_of(record);
    let has_overrides = overrides
        .as_ref()
        .and_then(|ov| serde_json::to_value(ov).ok())
        .and_then(|v| v.as_object().map(|m| !m.is_empty()))
        .unwrap_or(false);
    let meta = apply_overrides(&extracted, overrides.as_ref());
    let byline = byline_of(meta.creators.as_deref());
    let published_at = published_at_of(meta.date.as_deref());
    let views = views_of(record);
    let ready_views: Vec<String> = views
        .iter()
        .filter(|v| v.status == "ready")
        .map(|v| v.id.clone())
        .collect();
    let artifact = artifact_info_of(record);
    let origin = effective_origin_of(record);
    let raw_title = meta.title.clone().unwrap_or_else(|| record.title.clone());
    let title = if overrides.as_ref().and_then(|o| o.title.as_ref()).is_none()
        && is_bare_url_host(&raw_title, &[&record.final_url, &record.url])
    {
        record
            .item_meta
            .as_ref()
            .and_then(|m| m.title.as_deref())
            .map(str::trim)
            .filter(|t| !t.is_empty() && !is_bare_url_host(t, &[&record.final_url, &record.url]))
            .map(String::from)
            .unwrap_or(raw_title)
    } else {
        raw_title
    };
    MaterialRecord {
        id: record.id.clone(),
        url: record.url.clone(),
        final_url: record.final_url.clone(),
        title,
        byline,
        published_at,
        fetched_at: record.fetched_at.clone(),
        reading_minutes: record.reading_minutes,
        origin,
        media_type: record.media_type.clone(),
        quality: record.quality.clone(),
        lineage: record.lineage.clone(),
        tags: meta.tags.clone().unwrap_or_default(),
        kind: meta.kind.clone().unwrap_or_else(|| "webpage".into()),
        ready_views,
        publication: meta.publication.clone(),
        rebuilt_as: record.rebuilt_as.clone(),
        artifact,
        extraction: record.extraction.clone(),
        aliases: record.aliases.clone(),
        canonical_url: record.canonical_url.clone(),
        pdf: record.pdf.clone(),
        media: record.media.clone(),
        capture: record.capture.clone(),
        arxiv_version: record.arxiv_version,
        extracted,
        overrides: if has_overrides { overrides } else { None },
        meta,
        views,
        primary_view: primary_view_of(record),
        lang: record.lang.clone(),
        dir: record.dir.clone(),
        reader: record.reader.clone(),
        markdown: record.markdown.clone(),
        plain: record.plain.clone(),
        time_anchors: record.time_anchors.clone(),
        problems: record.problems.clone(),
        artifact_source: record.artifact_source.clone(),
    }
}

pub fn summary_of(record: &MaterialRecord) -> MaterialSummary {
    MaterialSummary {
        id: record.id.clone(),
        url: record.url.clone(),
        title: record.title.clone(),
        byline: record.byline.clone(),
        published_at: record.published_at.clone(),
        fetched_at: record.fetched_at.clone(),
        reading_minutes: record.reading_minutes,
        origin: record.origin.clone(),
        media_type: record.media_type.clone(),
        quality: record.quality.clone(),
        lineage: record.lineage.clone(),
        tags: record.tags.clone(),
        kind: record.kind.clone(),
        ready_views: record.ready_views.clone(),
        publication: record.meta.publication.clone(),
        rebuilt_as: record.rebuilt_as.clone(),
        artifact: record.artifact.clone(),
        extraction: record.extraction.clone(),
    }
}

pub fn search_fields_of(record: &MaterialRecord) -> String {
    let creators = record
        .meta
        .creators
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|c| c.name.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let tags = record.tags.join(" ");
    [
        Some(record.title.as_str()),
        if creators.is_empty() {
            None
        } else {
            Some(creators.as_str())
        },
        record.meta.publication.as_deref(),
        record.meta.r#abstract.as_deref(),
        record.meta.doi.as_deref(),
        record.meta.arxiv_id.as_deref(),
        if tags.is_empty() {
            None
        } else {
            Some(tags.as_str())
        },
    ]
    .into_iter()
    .flatten()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join("\n")
}

pub fn reader_image_urls(reader: Option<&ReaderPayload>, limit: usize) -> Option<Vec<String>> {
    let r = reader?;
    let root: serde_json::Value = serde_json::from_str(&r.payload).ok()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    fn visit(
        node: &serde_json::Value,
        limit: usize,
        seen: &mut HashSet<String>,
        out: &mut Vec<String>,
    ) {
        if out.len() >= limit {
            return;
        }
        match node {
            serde_json::Value::Array(arr) => {
                for item in arr {
                    visit(item, limit, seen, out);
                }
            }
            serde_json::Value::Object(map) => {
                if map.get("type").and_then(|v| v.as_str()) == Some("image") {
                    if let Some(url) = map.get("url").and_then(|v| v.as_str()) {
                        if (url.starts_with("http://")
                            || url.starts_with("https://")
                            || url.starts_with("data:"))
                            && seen.insert(url.to_string())
                        {
                            out.push(url.to_string());
                        }
                    }
                }
                for val in map.values() {
                    visit(val, limit, seen, out);
                }
            }
            _ => {}
        }
    }
    visit(&root, limit, &mut seen, &mut out);
    Some(out)
}

pub fn image_urls_of_record(record: &MaterialRecord) -> Vec<String> {
    reader_image_urls(record.reader.as_ref(), 80).unwrap_or_default()
}

pub(super) fn has_empty_body(record: &StoredRecord) -> bool {
    record.reader.is_none()
        && record.markdown.as_deref().unwrap_or("").trim().is_empty()
        && record.plain.as_deref().unwrap_or("").trim().is_empty()
}

pub(super) fn is_unreadable_page(record: &StoredRecord) -> bool {
    record.quality.safety == "degraded_plaintext" || has_empty_body(record)
}

pub(super) fn is_feed_copy(record: &StoredRecord) -> bool {
    record
        .problems
        .iter()
        .any(|p| p.code == "FEED_CONTENT_FALLBACK")
}

pub(super) fn is_fallback_copy(record: &StoredRecord) -> bool {
    is_unreadable_page(record) || is_feed_copy(record)
}

pub(super) fn is_arxiv_abs_stub(record: &StoredRecord) -> bool {
    is_html_media(&record.media_type)
        && Url::parse(&record.final_url)
            .ok()
            .and_then(|u| parse_arxiv_paper_url(&u))
            .is_some_and(|target| target.kind == ArxivUrlKind::Abs)
}

fn parse_caption_clock_sec(caption: &str) -> Option<f64> {
    let token = caption.split_whitespace().next()?;
    let parts: Vec<&str> = token.split(':').collect();
    match parts.as_slice() {
        [m, s] => Some((m.parse::<u32>().ok()? * 60 + s.parse::<u32>().ok()?) as f64),
        [h, m, s] => Some(
            (h.parse::<u32>().ok()? * 3600
                + m.parse::<u32>().ok()? * 60
                + s.parse::<u32>().ok()?) as f64,
        ),
        _ => None,
    }
}

fn collect_keyframes_from_node(node: &serde_json::Value, out: &mut Vec<TranscriptKeyframeDto>) {
    match node {
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_keyframes_from_node(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            if map.get("type").and_then(|t| t.as_str()) == Some("figure") {
                if let Some(img) = map
                    .get("media")
                    .and_then(|m| m.as_array())
                    .and_then(|a| a.first())
                {
                    let url = img.get("url").and_then(|u| u.as_str()).unwrap_or("");
                    if url.starts_with("quire-figure://") {
                        let caption: String = map
                            .get("caption")
                            .and_then(|c| c.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|n| n.get("value").and_then(|v| v.as_str()))
                                    .collect()
                            })
                            .unwrap_or_default();
                        if let Some(time_sec) = parse_caption_clock_sec(&caption) {
                            out.push(TranscriptKeyframeDto {
                                time_sec,
                                url: url.to_string(),
                                caption: if caption.trim().is_empty() {
                                    None
                                } else {
                                    Some(caption)
                                },
                                width: img.get("width").and_then(|w| w.as_u64()).map(|n| n as u32),
                                height: img.get("height").and_then(|h| h.as_u64()).map(|n| n as u32),
                            });
                        }
                    }
                }
            }
            for v in map.values() {
                collect_keyframes_from_node(v, out);
            }
        }
        _ => {}
    }
}

pub(super) fn extract_keyframes_from_reader(
    reader: Option<&ReaderPayload>,
) -> Vec<TranscriptKeyframeDto> {
    let Some(rp) = reader else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&rp.payload) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    collect_keyframes_from_node(&val, &mut out);
    out
}

pub(super) fn is_single_paragraph_reader(reader: &Option<ReaderPayload>) -> bool {
    let Some(ref rp) = reader else {
        return true;
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&rp.payload) else {
        return true;
    };
    let Some(children) = val.get("children").and_then(|c| c.as_array()) else {
        return true;
    };
    if children.is_empty() {
        return true;
    }
    let has_rich = children.iter().any(|c| {
        matches!(
            c.get("type").and_then(|t| t.as_str()),
            Some("heading" | "list" | "blockquote" | "table")
        )
    });
    !has_rich && children.len() <= 1
}

pub(super) fn is_legacy_collapsed_shownotes(record: &StoredRecord) -> bool {
    let is_absent_tx = record
        .media
        .as_ref()
        .is_some_and(|m| m.transcript_origin == "absent");
    if !is_absent_tx || primary_view_of(record) != "shownotes" {
        return false;
    }
    let t = record.title.trim();
    if t.eq_ignore_ascii_case("- youtube")
        || t.eq_ignore_ascii_case("youtube")
        || t.starts_with("YouTube video ")
    {
        return true;
    }
    if record.media.as_ref().is_some_and(|m| m.provider == "youtube")
        && record.byline.is_none()
        && record.plain.as_deref() == Some("No video description was provided.")
    {
        return true;
    }
    let text_len = record
        .markdown
        .as_deref()
        .or(record.plain.as_deref())
        .map_or(0, |s| s.chars().count());
    text_len >= 80 && is_single_paragraph_reader(&record.reader)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paper_record(url: &str) -> StoredRecord {
        serde_json::from_value(serde_json::json!({
            "id": "0123456789abcdef", "origin": "web", "mediaType": "text/html",
            "url": url, "finalUrl": url, "title": "Paper", "readingMinutes": 1,
            "fetchedAt": "2026-12-12T00:00:00Z"
        }))
        .unwrap()
    }

    #[test]
    fn offers_missing_paper_pdfs_without_creating_or_promoting_a_copy() {
        for (web, pdf) in [
            (
                "https://aclanthology.org/N19-1423/",
                "https://aclanthology.org/N19-1423.pdf",
            ),
            (
                "https://arxiv.org/html/2401.01234v2",
                "https://arxiv.org/pdf/2401.01234v2",
            ),
            (
                "https://ar5iv.labs.arxiv.org/html/2401.01234",
                "https://arxiv.org/pdf/2401.01234v3",
            ),
            (
                "https://eprint.iacr.org/2020/128",
                "https://eprint.iacr.org/2020/128.pdf",
            ),
            (
                "https://www.rfc-editor.org/rfc/rfc9562.html",
                "https://www.rfc-editor.org/rfc/rfc9562.pdf",
            ),
        ] {
            let mut record = paper_record(web);
            record.arxiv_version = Some(3);
            let keys = super::super::identity::identity_keys_of(&record);
            record.views = Some(stored_views(&record));
            record.primary_view = Some("web".into());
            let material = effective_of(&record, None);
            assert_eq!(material.views.len(), 2);
            assert_eq!(material.views[1].url, pdf);
            assert_eq!(material.views[1].status, "available");
            assert_eq!(material.ready_views, ["web"]);
            assert_eq!(material.primary_view, "web");
            assert_eq!(material.id, record.id);
            let mut views = material.views;
            for status in ["failed", "ready"] {
                views[1].status = status.into();
                views[1].url = "https://example.org/stored.pdf".into();
                record.views = Some(views.clone());
                assert_eq!(views_of(&record), views);
            }
            assert_eq!(super::super::identity::identity_keys_of(&record), keys);
        }
        for url in [
            "https://www.rfc-editor.org/rfc/rfc4122.html",
            "https://aclanthology.org/venues/naacl/",
        ] {
            assert_eq!(views_of(&paper_record(url)).len(), 1);
        }
    }

    #[test]
    fn an_inferred_link_does_not_replace_a_newer_revision_on_refresh() {
        let previous = paper_record("https://arxiv.org/html/2401.01234v1");
        let next = paper_record("https://arxiv.org/html/2401.01234v2");
        let refreshed = merge_views(&previous, next);
        assert_eq!(
            views_of(&refreshed)[1].url,
            "https://arxiv.org/pdf/2401.01234v2"
        );
    }

    #[test]
    fn csrc_uses_only_the_official_download_in_the_pdf_field() {
        let page = "https://csrc.nist.gov/pubs/fips/203/final";
        let pdf = "https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.203.pdf";
        for (source, term, url, expected) in [
            (page, "PDF", pdf, true),
            (page, "References", pdf, false),
            ("https://example.org/pubs/203", "PDF", pdf, false),
            (page, "PDF", "https://example.org/nistpubs/file.pdf", false),
            (
                page,
                "PDF",
                "https://nvlpubs.nist.gov/nistpubs/file.html",
                false,
            ),
        ] {
            let mut record = paper_record(source);
            record.reader = Some(ReaderPayload {
                schema: "reader.document.v2".into(),
                payload: serde_json::json!({"type":"root", "children":[
                    {"type":"descriptionList","variant":"metadata","children":[
                        {"type":"descriptionTerm","children":[{"type":"text","value":term}]},
                        {"type":"descriptionDetails","children":[{"type":"paragraph","children":[
                            {"type":"link","url":url}
                        ]}]}
                    ]}
                ]})
                .to_string(),
            });
            let saved = with_primary_view(record);
            let views = views_of(&saved);
            assert_eq!(views.len(), if expected { 2 } else { 1 });
            if expected {
                assert_eq!(views[1].url, pdf);
                assert_eq!(views[1].status, "available");
            }
        }
    }

    fn markdown_record(title: &str, origin: &str, children: serde_json::Value) -> StoredRecord {
        let payload = serde_json::json!({ "type": "root", "losses": [], "children": children });
        serde_json::from_value(serde_json::json!({
            "id": "0123456789abcdef", "origin": origin, "mediaType": "text/markdown",
            "url": "https://github.com/ruanyf/weekly/blob/master/docs/issue-350.md",
            "finalUrl": "https://raw.githubusercontent.com/ruanyf/weekly/master/docs/issue-350.md",
            "title": title, "readingMinutes": 1, "fetchedAt": "2026-12-12T00:00:00Z",
            "reader": { "schema": "reader.document.v2", "payload": payload.to_string() }
        }))
        .unwrap()
    }

    fn first_child_type(rec: &StoredRecord) -> Option<String> {
        let doc: serde_json::Value =
            serde_json::from_str(&rec.reader.as_ref().unwrap().payload).unwrap();
        doc["children"][0]["type"].as_str().map(String::from)
    }

    #[test]
    fn lifts_the_legacy_markdown_title_heading_out_of_the_reader_document() {
        let title = "科技爱好者周刊（第 350 期）：Java 三十周年";
        let heading = serde_json::json!({ "type": "heading", "depth": 1, "children": [{ "type": "text", "value": title }] });
        let para = serde_json::json!({ "type": "paragraph", "children": [{ "type": "text", "value": "Body" }] });

        let mut rec = markdown_record(title, "feed", serde_json::json!([heading, para]));
        lift_legacy_markdown_title(&mut rec);
        assert_eq!(first_child_type(&rec).as_deref(), Some("paragraph"));

        // Idempotent on a record that already meets the invariant.
        lift_legacy_markdown_title(&mut rec);
        assert_eq!(first_child_type(&rec).as_deref(), Some("paragraph"));

        // A different heading, a linked heading, a targeted anchor or an agent note are kept.
        let mut other = markdown_record("Edited", "web", serde_json::json!([heading, para]));
        lift_legacy_markdown_title(&mut other);
        assert_eq!(first_child_type(&other).as_deref(), Some("heading"));

        let linked = serde_json::json!({ "type": "heading", "depth": 1, "children": [{ "type": "link", "url": "https://x.example/", "title": null, "children": [{ "type": "text", "value": title }] }] });
        let mut rec = markdown_record(title, "web", serde_json::json!([linked, para]));
        lift_legacy_markdown_title(&mut rec);
        assert_eq!(first_child_type(&rec).as_deref(), Some("heading"));

        let anchored = serde_json::json!({ "type": "heading", "depth": 1, "anchor": "top", "children": [{ "type": "text", "value": title }] });
        let back = serde_json::json!({ "type": "paragraph", "children": [{ "type": "link", "url": "https://x.example/#top", "title": null, "targetAnchor": "top", "children": [{ "type": "text", "value": "Top" }] }] });
        let mut rec = markdown_record(title, "file", serde_json::json!([anchored, back]));
        lift_legacy_markdown_title(&mut rec);
        assert_eq!(first_child_type(&rec).as_deref(), Some("heading"));

        let mut note = markdown_record(title, "agent", serde_json::json!([heading, para]));
        lift_legacy_markdown_title(&mut note);
        assert_eq!(first_child_type(&note).as_deref(), Some("heading"));
    }

    #[test]
    fn local_imports_hide_internal_urls_and_decode_only_filename_titles() {
        for name in [
            "C%2B%2B+%E7%AC%94%E8%AE%B0.md",
            "C%2B%2B%20%E7%AC%94%E8%AE%B0.md",
        ] {
            let mut rec: StoredRecord = serde_json::from_value(serde_json::json!({
                "id": "0123456789abcdef", "origin": "file", "mediaType": "text/markdown",
                "url": format!("file:///{name}"), "finalUrl": format!("https://file.local/{name}"),
                "title": name, "readingMinutes": 1, "fetchedAt": "2026-12-12T00:00:00Z"
            }))
            .unwrap();
            let local = effective_of(&rec, None);
            assert_eq!(local.title, "C++ 笔记.md");
            assert_eq!(local.meta.url, None);
            rec.title = "A + B".into();
            assert_eq!(effective_of(&rec, None).title, "A + B");
        }
    }

    #[test]
    fn promotes_legacy_newsletter_origin_to_email_and_recovers_hostname_clobbered_title() {
        let rec = StoredRecord {
            id: "7a9e27f64eb3af40".into(),
            url: "https://javascriptweekly.com/issues/814".into(),
            final_url: "https://javascriptweekly.com/issues/814".into(),
            title: "javascriptweekly.com".into(),
            byline: None,
            published_at: Some("2026-12-08T19:41:07Z".into()),
            fetched_at: "2026-12-09T13:11:12.373Z".into(),
            reading_minutes: 5,
            origin: "feed".into(),
            media_type: "text/html".into(),
            quality: ContentNormalizationQuality::default(),
            lineage: None,
            rebuilt_as: None,
            artifact: None,
            extraction: None,
            aliases: None,
            canonical_url: None,
            pdf: None,
            media: None,
            capture: None,
            arxiv_version: None,
            extracted: Some(MaterialMeta {
                kind: Some("newsletter".into()),
                title: Some("javascriptweekly.com".into()),
                publication: Some("JavaScript Weekly".into()),
                ..Default::default()
            }),
            item_meta: Some(MaterialMeta {
                kind: Some("newsletter".into()),
                title: Some("Why ESLint isn't being rewritten in Rust".into()),
                publication: Some("JavaScript Weekly".into()),
                ..Default::default()
            }),
            views: None,
            primary_view: None,
            lang: Some("en".into()),
            dir: None,
            reader: None,
            markdown: Some("Body".into()),
            plain: Some("Body".into()),
            time_anchors: None,
            problems: Vec::new(),
            artifact_source: None,
        };

        let effective = effective_of(&rec, None);
        assert_eq!(effective.origin, "email");
        assert_eq!(effective.title, "Why ESLint isn't being rewritten in Rust");
        assert_eq!(
            effective.meta.title.as_deref(),
            Some("Why ESLint isn't being rewritten in Rust")
        );
    }

    #[test]
    fn flags_arxiv_abs_html_records_as_stubs_for_upgrade() {
        let mut rec: StoredRecord = serde_json::from_value(serde_json::json!({
            "id": "1111111111111111", "origin": "web", "mediaType": "text/html",
            "url": "https://arxiv.org/abs/2612.25141", "finalUrl": "https://arxiv.org/abs/2612.25141",
            "title": "Computer Science > CV", "readingMinutes": 1, "fetchedAt": "2026-12-16T00:00:00Z"
        }))
        .unwrap();
        assert!(is_arxiv_abs_stub(&rec));

        rec.final_url = "https://arxiv.org/html/2612.25141".into();
        assert!(!is_arxiv_abs_stub(&rec));

        rec.final_url = "https://arxiv.org/abs/2612.25141".into();
        rec.media_type = "application/pdf".into();
        assert!(!is_arxiv_abs_stub(&rec));
    }
}
