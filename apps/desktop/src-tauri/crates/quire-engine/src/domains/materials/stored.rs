use super::identity::stored_arxiv;
use super::model::{
    view_label, ArtifactBody, ArtifactInfo, CaptureInfo, ContentNormalizationQuality, Creator,
    ExtractionInfo, MaterialMeta, MaterialRecord, MaterialSummary, MaterialView,
    MaterialViewContent, MediaInfo, NormalizationProblem, PdfInfo, ReaderPayload, TranscriptAnchor,
    SHOWNOTES_VIEW_MEDIA_TYPE, TRANSCRIPT_VIEW_MEDIA_TYPE,
};
use crate::domains::feeds::{arxiv_id_of_url, parse_arxiv_paper_url, ArxivUrlKind};
use regex::Regex;
use serde::{Deserialize, Serialize};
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
    #[serde(
        default,
        deserialize_with = "read_cached_reader",
        skip_serializing_if = "Option::is_none"
    )]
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

// Only persisted projections are optional. A malformed record, missing source
// field or filesystem error must never be treated as a missing reader.
fn read_cached_reader<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<ReaderPayload>, D::Error> {
    Ok(ReaderPayload::cached_value(serde_json::Value::deserialize(
        d,
    )?))
}

pub(super) fn cached_view(mut value: serde_json::Value) -> serde_json::Result<MaterialViewContent> {
    let reader = value
        .as_object_mut()
        .and_then(|v| v.remove("reader"))
        .and_then(ReaderPayload::cached_value);
    let mut content: MaterialViewContent = serde_json::from_value(value)?;
    content.reader = reader;
    Ok(content)
}

fn read_revision_content<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<MaterialViewContent>, D::Error> {
    let snapshot = Option::<serde_json::Value>::deserialize(d)?;
    // The author's source is independent of this derived snapshot. A missing
    // or unusable snapshot is regenerated only by an explicit restore.
    Ok(snapshot
        .and_then(|value| cached_view(value).ok())
        .filter(|view| view.reader.is_some() || view.artifact_body.is_some() || view.pdf.is_some()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRevision {
    pub version: u32,
    pub updated_at: String,
    pub title: String,
    pub source: String,
    #[serde(
        default,
        deserialize_with = "read_revision_content",
        skip_serializing_if = "Option::is_none"
    )]
    pub content: Option<MaterialViewContent>,
}

pub fn artifact_info_of(record: &StoredRecord) -> Option<ArtifactInfo> {
    if record.origin != "agent" {
        return None;
    }
    record.artifact.clone()
}

pub fn artifact_source_of(record: &StoredRecord) -> Option<String> {
    record.artifact_source.clone()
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
    record
        .primary_view
        .clone()
        .unwrap_or_else(|| view_id_for_media_type(&record.media_type).into())
}

fn stored_views(record: &StoredRecord) -> Vec<MaterialView> {
    if let Some(views) = record.views.as_ref().filter(|views| !views.is_empty()) {
        return views.clone();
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

// A PDF is a companion only when the producer has explicitly identified it.
// CSRC's official downloads are restricted to the NIST publications host.
fn companion_pdf_url(record: &StoredRecord) -> Option<String> {
    let source = Url::parse(&record.final_url).ok()?;
    if !matches!(source.scheme(), "http" | "https") {
        return None;
    }
    let is_csrc = source.host_str() == Some("csrc.nist.gov");
    record.reader.as_ref()?.pdfs().iter().find_map(|link| {
        let url = crate::infra::net::assert_public_http_url(link).ok()?;
        if is_csrc
            && !(source.path().starts_with("/pubs/")
                && url.scheme() == "https"
                && url.host_str() == Some("nvlpubs.nist.gov")
                && url.port().is_none()
                && url.path().starts_with("/nistpubs/")
                && url.path().to_ascii_lowercase().ends_with(".pdf"))
        {
            return None;
        }
        Some(url.to_string())
    })
}

fn views_with_companion(record: &StoredRecord) -> Vec<MaterialView> {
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

pub(super) fn pin_arxiv_view(record: &StoredRecord, view: &mut MaterialView) {
    let Some(target) = Url::parse(&view.url)
        .ok()
        .and_then(|url| parse_arxiv_paper_url(&url))
    else {
        return;
    };
    let Some(paper) = stored_arxiv(record).filter(|paper| paper.version.is_some()) else {
        return;
    };
    if target.id == paper.id && target.version != paper.version {
        view.url = match target.kind {
            ArxivUrlKind::Pdf => paper.pdf_url(),
            ArxivUrlKind::Html if target.prefer_ar5iv => paper.ar5iv_html_url(),
            ArxivUrlKind::Html => paper.html_url(),
            ArxivUrlKind::Abs => paper.abs_url(),
        };
    }
}

pub fn views_of(record: &StoredRecord) -> Vec<MaterialView> {
    let mut views = views_with_companion(record);
    // An unversioned companion can point at a newer revision by the time the
    // user opens it. Pin pending requests, including those saved by old clients.
    for view in views.iter_mut().filter(|view| view.status != "ready") {
        pin_arxiv_view(record, view);
    }
    views
}

pub fn with_primary_view(mut record: StoredRecord) -> StoredRecord {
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
    for carried in stored_views(previous) {
        if carried.id != primary
            && carried.id != prev_primary
            && (carried.status != "available" || !views.iter().any(|view| view.id == carried.id))
        {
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
    let origin = record.origin.clone();
    let title = meta.title.clone().unwrap_or_else(|| record.title.clone());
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
        arxiv_version: record.arxiv_version.or_else(|| {
            let id = meta.arxiv_id.as_ref()?;
            stored_arxiv(record)
                .filter(|paper| paper.id == *id)?
                .version
        }),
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
    Some(reader?.images().iter().take(limit).cloned().collect())
}

pub fn image_urls_of_record(record: &MaterialRecord) -> Vec<String> {
    reader_image_urls(record.reader.as_ref(), 80).unwrap_or_default()
}

pub(super) fn has_empty_body(record: &StoredRecord) -> bool {
    record.pdf.is_none()
        && !is_artifact_media_type(&record.media_type)
        && !record.reader.as_ref().is_some_and(ReaderPayload::has_body)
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
    fn pending_arxiv_views_follow_the_captured_revision_in_both_directions() {
        for (source, companion, pinned) in [
            (
                "https://arxiv.org/html/1706.03762",
                "https://arxiv.org/pdf/1706.03762",
                "https://arxiv.org/pdf/1706.03762v7",
            ),
            (
                "https://arxiv.org/pdf/1706.03762",
                "https://ar5iv.labs.arxiv.org/html/1706.03762",
                "https://ar5iv.labs.arxiv.org/html/1706.03762v7",
            ),
        ] {
            let mut record = paper_record(source);
            record.arxiv_version = Some(7);
            if source.contains("/pdf/") {
                record.media_type = "application/pdf".into();
            }
            let mut views = stored_views(&record);
            let mut other = stored_views(&paper_record(companion)).remove(0);
            if companion.contains("/pdf/") {
                other.id = "pdf".into();
                other.media_type = "application/pdf".into();
            }
            other.status = "available".into();
            views.push(other);
            record.views = Some(views);
            assert_eq!(views_of(&record)[1].url, pinned);
            record.views.as_mut().unwrap()[1].status = "ready".into();
            assert_eq!(views_of(&record)[1].url, companion);
        }
    }

    #[test]
    fn only_an_explicit_pdf_companion_offers_a_download() {
        let page = "https://csrc.nist.gov/pubs/fips/203/final";
        let pdf = "https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.203.pdf";
        for (kind, url, expected) in [
            ("pdf", pdf, true),
            ("supplement", pdf, false),
            ("pdf", "https://example.org/nistpubs/file.pdf", false),
            ("pdf", "https://nvlpubs.nist.gov/nistpubs/file.html", false),
            (
                "pdf",
                "https://nvlpubs.nist.gov:9000/nistpubs/file.pdf",
                false,
            ),
        ] {
            let mut record = paper_record(page);
            let mut doc = ReaderPayload::test_document("An article about FIPS 203");
            doc["meta"]["companions"] = serde_json::json!([
                {"kind":kind, "dest":{"kind":"url","url":url}, "name":"Publication"}
            ]);
            record.reader = Some(ReaderPayload::test_from_doc(doc));
            let mut saved = with_primary_view(record);
            let mut views = views_of(&saved);
            assert_eq!(views.len(), if expected { 2 } else { 1 });
            if expected {
                assert_eq!(views[1].url, pdf);
                assert_eq!(views[1].status, "available");
                assert_eq!(effective_of(&saved, None).ready_views, ["web"]);
                for status in ["failed", "ready"] {
                    views[1].status = status.into();
                    views[1].url = "https://example.org/stored.pdf".into();
                    saved.views = Some(views.clone());
                    assert_eq!(views_of(&saved), views);
                }
            }
        }
    }

    #[test]
    fn no_pdf_or_title_is_inferred_from_body_text_or_address() {
        let mut record = paper_record("https://arxiv.org/html/2401.01234v2");
        let mut doc = ReaderPayload::test_document("Paper");
        doc["body"][0]["func"] = "heading".into();
        doc["body"][0]["level"] = 1.into();
        doc["meta"]["titleNode"] = "paragraph".into();
        record.reader = Some(ReaderPayload::test_from_doc(doc));
        let read = effective_of(&record, None);
        assert_eq!(read.views.len(), 1);
        assert_eq!(read.reader, record.reader);
    }

    #[test]
    fn a_projection_cannot_create_a_readable_view() {
        let mut record = paper_record("https://example.org/article");
        record.plain = Some("Index text".into());
        record.markdown = Some("Agent text".into());
        assert!(has_empty_body(&record));
        let mut doc = ReaderPayload::test_document("Body");
        doc["body"] = serde_json::json!([]);
        record.reader = Some(ReaderPayload::test_from_doc(doc));
        assert!(has_empty_body(&record));
        record.reader = Some(ReaderPayload::test_text("Body"));
        assert!(!has_empty_body(&record));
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
