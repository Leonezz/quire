use super::identity::{
    fetched_arxiv, material_id_of, request_keys_of, with_aliases, with_names_of,
};
use super::ingest_podcast::PodcastEpisodeInput;
use super::model::{
    view_label, CaptureInfo, ContentNormalizationQuality, CorpusFailure, CorpusImportResult,
    MaterialMeta, MaterialRecord, MaterialView, MediaInfo, NormalizationProblem, OpenUrlResult,
    PdfInfo, ReaderPayload,
};
use super::store::MaterialStore;
use super::stored::{
    apply_overrides, fallback_extracted_for, has_empty_body, is_arxiv_abs_stub, is_fallback_copy,
    is_feed_copy, is_html_media, is_pdf, is_unreadable_page, media_type_for_name, merge_views,
    StoredRecord,
};
use crate::domains::feeds::model::ItemContent;
use crate::domains::feeds::{
    arxiv_id_of_url, arxiv_rendering_version, is_audio_stream_url, parse_arxiv_paper_url,
    parse_rfc_url, parse_scholarly_url, resolve_apple_podcast_episode, ArxivPaperTarget,
    ArxivUrlKind, RfcTarget, RfcUrlKind, ScholarlyTarget,
};
use crate::domains::youtube::parse_youtube_video_id;
use crate::error::EngineResult;
use crate::infra::ids::{id_for, sha256_hex};
use crate::infra::net::{assert_public_http_url, fetch_page, github_raw_markdown_url, PAGE_ACCEPT};
use crate::infra::text::reading_minutes;
use crate::infra::time::now_iso;
use crate::normalizer::{ExtractMetaInput, MarkdownSource, PdfInspection};
use base64::Engine;
use flate2::read::GzDecoder;
use regex::Regex;
use serde::Deserialize;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::LazyLock;
use url::Url;

static HTML_AUDIO_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<audio\b[^>]*\bsrc\s*=\s*["'](https?://[^"']+)["']"#).unwrap()
});
static HTML_AUDIO_SOURCE_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)<source\b[^>]*?(?:\bsrc\s*=\s*["'](https?://[^"']+)["'][^>]*?\btype\s*=\s*["']audio/|\btype\s*=\s*["']audio/[^"']*["'][^>]*?\bsrc\s*=\s*["'](https?://[^"']+)["'])"#,
    )
    .unwrap()
});
static HTML_JSON_AUDIO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""audio_url"\s*:\s*"(https?:[^"]+)""#).unwrap());
pub struct FeedMaterialInput {
    pub existing_id: Option<String>,
    pub is_email: bool,
    pub url: String,
    pub title: String,
    pub byline: Option<String>,
    pub published_at: Option<String>,
    pub lang: Option<String>,
    pub meta: Option<MaterialMeta>,
    pub content: ItemContent,
    pub capture_html: Option<Vec<u8>>,
    pub extraction: Option<super::model::ExtractionInfo>,
}

fn detect_html_audio_stream(bytes: &[u8]) -> Option<String> {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(512 * 1024)]);
    if let Some(m) = HTML_AUDIO_TAG_RE.captures(&head).and_then(|c| c.get(1)) {
        if let Ok(u) = assert_public_http_url(m.as_str()) {
            return Some(u.to_string());
        }
    }
    if let Some(caps) = HTML_AUDIO_SOURCE_TAG_RE.captures(&head) {
        if let Some(m) = caps.get(1).or_else(|| caps.get(2)) {
            if let Ok(u) = assert_public_http_url(m.as_str()) {
                return Some(u.to_string());
            }
        }
    }
    if let Some(m) = HTML_JSON_AUDIO_RE.captures(&head).and_then(|c| c.get(1)) {
        let unescaped = m.as_str().replace("\\/", "/").replace("\\u0026", "&");
        if let Ok(u) = assert_public_http_url(&unescaped) {
            return Some(u.to_string());
        }
    }
    None
}

impl MaterialStore {
    // A missing cache is not permission to replace a local original with a
    // network response. Only a fresh import without a recoverable local source
    // can repopulate such a record by URL.
    fn reuse_stored_page(&self, record: &StoredRecord) -> Result<bool, (String, String)> {
        if !has_empty_body(record) {
            return Ok(!is_fallback_copy(record) && !is_arxiv_abs_stub(record));
        }
        if matches!(record.origin.as_str(), "agent" | "email" | "file")
            || record.artifact_source.is_some()
            || record.media.is_some()
            || record.rebuilt_as.is_some()
        {
            return Ok(true);
        }
        self.html_path(&record.id)
            .try_exists()
            .map_err(|e| ("MATERIAL_READ_FAILED".into(), e.to_string()))
    }

    pub async fn open_url(
        &self,
        raw: &str,
        origin: &str,
        item: Option<MaterialMeta>,
    ) -> OpenUrlResult {
        match self.open_url_inner(raw, origin, item).await {
            Ok(res) => res,
            Err((code, msg)) => OpenUrlResult::failure(code, msg),
        }
    }

    async fn open_url_inner(
        &self,
        raw: &str,
        origin: &str,
        item: Option<MaterialMeta>,
    ) -> Result<OpenUrlResult, (String, String)> {
        let url = assert_public_http_url(raw).map_err(|e| (e.code, e.message))?;
        let known = self
            .find_by_url(&url)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        if let Some(ref k) = known {
            if self.reuse_stored_page(k)? {
                return self
                    .existing_result(k.clone(), item.as_ref(), &[raw.to_string()])
                    .await
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()));
            }
        }
        if let Some(arxiv) = parse_arxiv_paper_url(&url) {
            return Ok(self.open_arxiv_paper(arxiv, raw, origin, item).await);
        }
        if let Some(rfc) = parse_rfc_url(&url) {
            return Ok(self.open_rfc_paper(rfc, raw, origin, item).await);
        }
        if let Some(scholarly) = parse_scholarly_url(&url) {
            return Ok(self.open_scholarly_paper(scholarly, raw, origin, item).await);
        }
        self.open_url_direct(raw, origin, item, &[]).await
    }

    pub async fn open_rfc_paper(
        &self,
        target: RfcTarget,
        requested_url: &str,
        origin: &str,
        item: Option<MaterialMeta>,
    ) -> OpenUrlResult {
        let mut meta = item.unwrap_or_default();
        if meta.kind.is_none() {
            meta.kind = Some("report".into());
        }
        if meta.doi.is_none() {
            meta.doi = Some(target.doi());
        }
        if meta.series.is_none() {
            meta.series = Some(format!("RFC {}", target.number));
        }
        if meta.publisher.is_none() {
            meta.publisher = Some("RFC Editor".into());
        }

        let html_url = target.html_url();
        let pdf_url = target.pdf_url();
        let aliases = vec![
            requested_url.to_string(),
            target.info_url(),
            target.datatracker_url(),
            target.doi_url(),
        ];

        let attach_view = |mat: MaterialRecord, view: MaterialView| -> OpenUrlResult {
            if mat.ready_views.contains(&view.id) {
                return OpenUrlResult::success(mat, false);
            }
            match self.register_view(&mat.id, view) {
                Ok(updated) => OpenUrlResult::success(updated, false),
                Err(msg) => OpenUrlResult::failure("NORMALIZE_FAILED", msg.to_string()),
            }
        };

        if target.kind == RfcUrlKind::Pdf {
            let fetch_url = pdf_url.as_deref().unwrap_or(requested_url);
            let pdf = match self
                .open_url_direct(fetch_url, origin, Some(meta), &aliases)
                .await
            {
                Ok(res) => res,
                Err((code, message)) => return OpenUrlResult::failure(code, message),
            };
            return match pdf {
                OpenUrlResult::Ok { material, .. } => attach_view(
                    *material,
                    MaterialView {
                        id: "web".into(),
                        label: view_label("web").into(),
                        url: html_url,
                        media_type: "text/html".into(),
                        status: "available".into(),
                        fetched_at: None,
                        byte_length: None,
                        pdf: None,
                        error: None,
                    },
                ),
                err => err,
            };
        }

        let html = self
            .open_url_direct(&html_url, origin, Some(meta.clone()), &aliases)
            .await;
        let (html_code, html_msg) = match html {
            Ok(OpenUrlResult::Ok { material, .. }) => {
                if let Some(pdf_url) = pdf_url {
                    return attach_view(
                        *material,
                        MaterialView {
                            id: "pdf".into(),
                            label: view_label("pdf").into(),
                            url: pdf_url,
                            media_type: "application/pdf".into(),
                            status: "available".into(),
                            fetched_at: None,
                            byte_length: None,
                            pdf: None,
                            error: None,
                        },
                    );
                }
                return OpenUrlResult::success(*material, false);
            }
            Ok(OpenUrlResult::Err { code, message, .. }) => (code, message),
            Err((code, message)) => (code, message),
        };

        if let Some(pdf_url) = pdf_url {
            let pdf = self
                .open_url_direct(&pdf_url, origin, Some(meta), &aliases)
                .await;
            return match pdf {
                Ok(OpenUrlResult::Ok { material, .. }) => {
                    let no_html = html_code == "HTTP_404" || html_code == "HTTP_410";
                    attach_view(
                        *material,
                        MaterialView {
                            id: "web".into(),
                            label: view_label("web").into(),
                            url: html_url,
                            media_type: "text/html".into(),
                            status: if no_html {
                                "available".into()
                            } else {
                                "failed".into()
                            },
                            fetched_at: None,
                            byte_length: None,
                            pdf: None,
                            error: if no_html { None } else { Some(html_msg) },
                        },
                    )
                }
                Ok(OpenUrlResult::Err { code, message, .. }) | Err((code, message)) => {
                    OpenUrlResult::failure(
                        code,
                        format!("Could not open RFC {} ({message})", target.number),
                    )
                }
            };
        }

        OpenUrlResult::failure(html_code, html_msg)
    }

    pub async fn open_scholarly_paper(
        &self,
        target: ScholarlyTarget,
        requested_url: &str,
        origin: &str,
        item: Option<MaterialMeta>,
    ) -> OpenUrlResult {
        let mut meta = item.unwrap_or_default();
        if meta.kind.is_none() {
            meta.kind = Some(target.default_kind().into());
        }
        match &target {
            ScholarlyTarget::IacrEprint { year, num, .. } => {
                if meta.series.is_none() {
                    meta.series = Some(format!("IACR ePrint {year}/{num}"));
                }
                if meta.publication.is_none() {
                    meta.publication = Some("IACR Cryptology ePrint Archive".into());
                }
            }
            ScholarlyTarget::AclAnthology { id, .. } => {
                if meta.doi.is_none() {
                    meta.doi = Some(format!("10.18653/v1/{}", id.to_ascii_lowercase()));
                }
            }
            ScholarlyTarget::XmppXep { number, .. } => {
                meta.series.get_or_insert_with(|| format!("XEP-{number}"));
                meta.publisher
                    .get_or_insert_with(|| "XMPP Standards Foundation".into());
            }
        }

        let html_url = target.html_url();
        let pdf_url = target.pdf_url();
        let aliases = vec![requested_url.to_string(), html_url.clone(), pdf_url.clone()];

        let attach_view = |mat: MaterialRecord, view: MaterialView| -> OpenUrlResult {
            if mat.ready_views.contains(&view.id) {
                return OpenUrlResult::success(mat, false);
            }
            match self.register_view(&mat.id, view) {
                Ok(updated) => OpenUrlResult::success(updated, false),
                Err(msg) => OpenUrlResult::failure("NORMALIZE_FAILED", msg.to_string()),
            }
        };

        let make_view = |id: &str, url: String, media_type: &str| MaterialView {
            id: id.into(),
            label: view_label(id).into(),
            url,
            media_type: media_type.into(),
            status: "available".into(),
            fetched_at: None,
            byte_length: None,
            pdf: None,
            error: None,
        };

        if target.is_pdf() {
            let pdf = self
                .open_url_direct(&pdf_url, origin, Some(meta.clone()), &aliases)
                .await;
            if let Ok(OpenUrlResult::Ok { material, .. }) = pdf {
                return attach_view(*material, make_view("web", html_url, "text/html"));
            }
            // IACR ePrint PDFs may return 403 to non-browser clients; fall back to HTML + available PDF view.
            match self
                .open_url_direct(&html_url, origin, Some(meta), &aliases)
                .await
            {
                Ok(OpenUrlResult::Ok { material, .. }) => {
                    return attach_view(*material, make_view("pdf", pdf_url, "application/pdf"));
                }
                Ok(err) => return err,
                Err((code, message)) => return OpenUrlResult::failure(code, message),
            }
        }

        match self
            .open_url_direct(&html_url, origin, Some(meta), &aliases)
            .await
        {
            Ok(OpenUrlResult::Ok { material, .. }) => {
                attach_view(*material, make_view("pdf", pdf_url, "application/pdf"))
            }
            Ok(err) => err,
            Err((code, message)) => OpenUrlResult::failure(code, message),
        }
    }

    pub async fn open_arxiv_paper(
        &self,
        target: ArxivPaperTarget,
        requested_url: &str,
        origin: &str,
        item: Option<MaterialMeta>,
    ) -> OpenUrlResult {
        let mut meta = item.unwrap_or_default();
        if meta.kind.is_none() {
            meta.kind = Some("preprint".into());
        }
        if meta.arxiv_id.is_none() {
            meta.arxiv_id = Some(target.id.clone());
        }
        if meta.publication.is_none() {
            meta.publication = Some("arXiv".into());
        }
        let html_url = target.html_url();
        let ar5iv_url = target.ar5iv_html_url();
        let pdf_url = target.pdf_url();
        let aliases = vec![
            requested_url.to_string(),
            target.abs_url(),
            html_url.clone(),
            ar5iv_url.clone(),
        ];

        let attach_view = |mat: MaterialRecord, view: MaterialView| -> OpenUrlResult {
            if mat.ready_views.contains(&view.id) {
                return OpenUrlResult::success(mat, false);
            }
            match self.register_view(&mat.id, view) {
                Ok(updated) => OpenUrlResult::success(updated, false),
                Err(msg) => OpenUrlResult::failure("NORMALIZE_FAILED", msg.to_string()),
            }
        };

        if target.kind == ArxivUrlKind::Pdf {
            let pdf = match self
                .open_url_direct(&pdf_url, origin, Some(meta), &aliases)
                .await
            {
                Ok(res) => res,
                Err((code, message)) => return OpenUrlResult::failure(code, message),
            };
            return match pdf {
                OpenUrlResult::Ok { material, .. } => attach_view(
                    *material,
                    MaterialView {
                        id: "web".into(),
                        label: view_label("web").into(),
                        url: if target.prefer_ar5iv { ar5iv_url } else { html_url },
                        media_type: "text/html".into(),
                        status: "available".into(),
                        fetched_at: None,
                        byte_length: None,
                        pdf: None,
                        error: None,
                    },
                ),
                err => err,
            };
        }

        let primary_html = if target.prefer_ar5iv {
            &ar5iv_url
        } else {
            &html_url
        };
        let html = self
            .open_url_direct(primary_html, origin, Some(meta.clone()), &aliases)
            .await;
        let (mut html_code, mut html_msg) = match html {
            Ok(OpenUrlResult::Ok { material, .. }) => {
                return attach_view(
                    *material,
                    MaterialView {
                        id: "pdf".into(),
                        label: view_label("pdf").into(),
                        url: pdf_url,
                        media_type: "application/pdf".into(),
                        status: "available".into(),
                        fetched_at: None,
                        byte_length: None,
                        pdf: None,
                        error: None,
                    },
                );
            }
            Ok(OpenUrlResult::Err { code, message, .. }) => (code, message),
            Err((code, message)) => (code, message),
        };

        // Older arXiv papers may lack arxiv.org/html/<id> yet have an ar5iv mirror.
        if !target.prefer_ar5iv && (html_code == "HTTP_404" || html_code == "HTTP_410") {
            match self
                .open_url_direct(&ar5iv_url, origin, Some(meta.clone()), &aliases)
                .await
            {
                Ok(OpenUrlResult::Ok { material, .. }) => {
                    return attach_view(
                        *material,
                        MaterialView {
                            id: "pdf".into(),
                            label: view_label("pdf").into(),
                            url: pdf_url,
                            media_type: "application/pdf".into(),
                            status: "available".into(),
                            fetched_at: None,
                            byte_length: None,
                            pdf: None,
                            error: None,
                        },
                    );
                }
                Ok(OpenUrlResult::Err { code, message, .. }) => {
                    html_code = code;
                    html_msg = message;
                }
                Err((code, message)) => {
                    html_code = code;
                    html_msg = message;
                }
            }
        }

        let pdf = self
            .open_url_direct(&pdf_url, origin, Some(meta), &aliases)
            .await;
        match pdf {
            Ok(OpenUrlResult::Ok { material, .. }) => {
                let no_html = html_code == "HTTP_404" || html_code == "HTTP_410";
                attach_view(
                    *material,
                    MaterialView {
                        id: "web".into(),
                        label: view_label("web").into(),
                        url: html_url,
                        media_type: "text/html".into(),
                        status: if no_html {
                            "available".into()
                        } else {
                            "failed".into()
                        },
                        fetched_at: None,
                        byte_length: None,
                        pdf: None,
                        error: if no_html { None } else { Some(html_msg) },
                    },
                )
            }
            Ok(OpenUrlResult::Err { code, message, .. }) | Err((code, message)) => {
                OpenUrlResult::failure(
                    code,
                    format!(
                        "Neither the HTML rendering ({html_msg}) nor the PDF ({message}) of {} could be read.",
                        target.id
                    ),
                )
            }
        }
    }

    async fn open_url_direct(
        &self,
        raw: &str,
        origin: &str,
        item: Option<MaterialMeta>,
        extra_aliases: &[String],
    ) -> Result<OpenUrlResult, (String, String)> {
        let url = assert_public_http_url(raw).map_err(|e| (e.code, e.message))?;
        let known = self
            .find_by_url(&url)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        if let Some(ref k) = known {
            if self.reuse_stored_page(k)? {
                let mut aliases = Vec::with_capacity(1 + extra_aliases.len());
                aliases.push(raw.to_string());
                aliases.extend(extra_aliases.iter().cloned());
                return self
                    .existing_result(k.clone(), item.as_ref(), &aliases)
                    .await
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()));
            }
        }
        if let Some(apple_ep) = resolve_apple_podcast_episode(&self.http, url.as_str())
            .await
            .map_err(|e| (e.code, e.message))?
        {
            return self.open_apple_episode(apple_ep, origin, item).await;
        }
        if let Some(video_id) = parse_youtube_video_id(url.as_str()) {
            return self
                .open_youtube_video(&video_id, raw, origin, None, item)
                .await;
        }
        if is_audio_stream_url(&url) {
            let id = material_id_of(&url);
            let title = url
                .path_segments()
                .and_then(|mut s| s.next_back())
                .map(String::from)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Audio episode".into());
            let rec = self
                .materialize_podcast_episode(
                    PodcastEpisodeInput {
                        id,
                        url: url.to_string(),
                        page_url: None,
                        stream_url: url.to_string(),
                        title,
                        published_at: None,
                        duration_sec: None,
                        lang: None,
                        transcripts: Vec::new(),
                        chapters_url: None,
                        chapters: Vec::new(),
                        shownotes_content: None,
                        shownotes_markdown: None,
                        meta: item,
                    },
                    origin,
                )
                .await?;
            let saved = self
                .save_stored(rec)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            return Ok(OpenUrlResult::success(
                self.decorate(&saved)
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?,
                false,
            ));
        }
        let raw_markdown_url = github_raw_markdown_url(&url);
        let mut page = fetch_page(
            &self.http,
            raw_markdown_url.as_ref().unwrap_or(&url),
            PAGE_ACCEPT,
        )
        .await
        .map_err(|e| (e.code, e.message))?;
        if raw_markdown_url.is_some() {
            // raw.githubusercontent.com serves text/plain; force text/markdown so it goes through the AST pipeline.
            page.media_type = "text/markdown".into();
        }
        let final_url = Url::parse(&page.final_url)
            .map_err(|_| ("URL_INVALID".into(), "Invalid final URL.".into()))?;

        // Resolve a floating paper URL before deduplication. A DOI or canonical
        // link can be shared by every revision, so it must not override a pin.
        let inspection = if is_pdf(&page.bytes, &page.media_type)
            && parse_arxiv_paper_url(&final_url).is_some()
        {
            Some(
                self.normalizer
                    .inspect_pdf(&page.bytes)
                    .await
                    .map_err(|e| ("PDF_INVALID".into(), e.to_string()))?,
            )
        } else {
            None
        };
        let paper = fetched_arxiv(
            &url,
            &final_url,
            inspection.as_ref().map_or(page.bytes.as_slice(), |pdf| {
                pdf.sample_text.as_deref().unwrap_or_default().as_bytes()
            }),
        )?;
        let mut page_keys = match &paper {
            Some(paper) => vec![paper.identity_key()],
            None => request_keys_of(&final_url),
        };
        if paper.is_none()
            && raw_markdown_url.is_none()
            && !is_pdf(&page.bytes, &page.media_type)
            && is_html_media(&page.media_type)
        {
            let head_slice = &page.bytes[..page.bytes.len().min(256 * 1024)];
            if let Ok(ext) = self
                .normalizer
                .extract_meta(ExtractMetaInput {
                    html_base64: Some(base64::engine::general_purpose::STANDARD.encode(head_slice)),
                    url: page.final_url.clone(),
                    media_type: page.media_type.clone(),
                    origin: origin.to_string(),
                    fetched_at: None,
                    fallback_title: None,
                    fallback_byline: None,
                    fallback_published_at: None,
                    fallback_lang: None,
                    item: item.clone(),
                })
                .await
            {
                if let Some(can) = &ext.canonical_url {
                    page_keys.push(format!("url:{can}"));
                }
                if let Some(doi) = &ext.meta.doi {
                    page_keys.push(format!("doi:{doi}"));
                }
                if let Some(arxiv) = &ext.meta.arxiv_id {
                    page_keys.push(format!("arxiv:{arxiv}"));
                }
            }
        }

        let previous = if paper.is_some() {
            self.lookup_keys(&page_keys)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?
        } else {
            self.read_by_url(&final_url)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?
                .or(self
                    .lookup_keys(&page_keys)
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?)
                .or(known)
        };

        if let Some(ref prev) = previous {
            if self.reuse_stored_page(prev)? {
                let mut aliases = Vec::with_capacity(2 + extra_aliases.len());
                aliases.push(raw.to_string());
                aliases.push(page.final_url.clone());
                aliases.extend(extra_aliases.iter().cloned());
                return self
                    .existing_result(prev.clone(), item.as_ref(), &aliases)
                    .await
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()));
            }
        }

        let id = previous.as_ref().map(|p| p.id.clone()).unwrap_or_else(|| {
            if let Some(paper) = &paper {
                id_for(&paper.identity_key())
            } else if raw_markdown_url.is_some() {
                material_id_of(&url)
            } else {
                material_id_of(&final_url)
            }
        });
        let item_meta = match (
            previous.as_ref().and_then(|p| p.item_meta.as_ref()),
            item.as_ref(),
        ) {
            (Some(prev_m), Some(new_m)) => Some(apply_overrides(prev_m, Some(new_m))),
            (Some(prev_m), None) => Some(prev_m.clone()),
            (None, Some(new_m)) => Some(new_m.clone()),
            (None, None) => None,
        };

        let mut record = self
            .materialize_bytes(
                MaterializeInput {
                    bytes: &page.bytes,
                    media_type: &page.media_type,
                    final_url: &page.final_url,
                    requested_url: raw,
                    origin,
                    id: &id,
                    item_meta,
                },
                true,
                inspection,
            )
            .await?;
        record.arxiv_version = paper.and_then(|paper| paper.version);

        if let Some(prev) = previous {
            if is_feed_copy(&prev) && is_unreadable_page(&record) {
                let _ = fs::remove_file(self.html_path(&id));
                return self
                    .existing_result(prev, item.as_ref(), &[raw.to_string(), page.final_url])
                    .await
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()));
            }
            let mut merged = with_names_of(&prev, merge_views(&prev, record));
            merged.lineage = prev.lineage.clone();
            merged.rebuilt_as = prev.rebuilt_as.clone();
            if !extra_aliases.is_empty() {
                merged = with_aliases(merged, extra_aliases);
            }
            let saved = self
                .save_stored(merged)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            return Ok(OpenUrlResult::success(
                self.decorate(&saved)
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?,
                false,
            ));
        }

        let record = if extra_aliases.is_empty() {
            record
        } else {
            with_aliases(record, extra_aliases)
        };
        let saved = self
            .save_stored(record)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        Ok(OpenUrlResult::success(
            self.decorate(&saved)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?,
            false,
        ))
    }

    pub async fn open_file(&self, name: &str, media_type: &str, bytes: &[u8]) -> OpenUrlResult {
        let hash = sha256_hex(bytes);
        let id = hash[..16].to_string();
        let previous = match self.read_stored(&id) {
            // A user re-imported these same bytes. Rebuild an unavailable
            // projection at the original id, preserving notes and other views.
            Ok(Some(known)) if known.origin == "file" && has_empty_body(&known) => Some(known),
            Ok(Some(known)) => match self.decorate(&known) {
                Ok(mat) => return OpenUrlResult::success(mat, true),
                Err(e) => return OpenUrlResult::failure("NORMALIZE_FAILED", e.to_string()),
            },
            Err(e) => return OpenUrlResult::failure("NORMALIZE_FAILED", e.to_string()),
            Ok(None) => None,
        };
        let safe_name: String = name
            .chars()
            .map(|c| if c == '/' || c == '\\' { '_' } else { c })
            .take(200)
            .collect();
        let clean_name = if safe_name.is_empty() {
            "file"
        } else {
            safe_name.as_str()
        };
        let resolved_media = if media_type.is_empty() {
            media_type_for_name(clean_name)
        } else {
            media_type
        };
        // This is a path segment. Keep literal pluses escaped and use %20 for spaces.
        let encoded = url::form_urlencoded::byte_serialize(clean_name.as_bytes())
            .collect::<String>()
            .replace('+', "%20");
        let locator = format!("https://file.local/{encoded}");
        let file_url = format!("file:///{encoded}");
        match self
            .materialize_any(MaterializeInput {
                bytes,
                media_type: resolved_media,
                final_url: &locator,
                requested_url: &file_url,
                origin: "file",
                id: &id,
                item_meta: None,
            })
            .await
        {
            Ok(mut rec) => {
                if let Some(prev) = previous {
                    rec.rebuilt_as = prev.rebuilt_as.clone();
                    rec.lineage = prev.lineage.clone();
                    rec = with_names_of(&prev, merge_views(&prev, rec));
                }
                match self.save_stored(rec).and_then(|s| self.decorate(&s)) {
                    Ok(mat) => OpenUrlResult::success(mat, false),
                    Err(e) => OpenUrlResult::failure("NORMALIZE_FAILED", e.to_string()),
                }
            }
            Err((code, msg)) => OpenUrlResult::failure(code, msg),
        }
    }

    pub(crate) async fn materialize_any(
        &self,
        input: MaterializeInput<'_>,
    ) -> Result<StoredRecord, (String, String)> {
        let bytes = input.bytes;
        let mut record = self.materialize_bytes(input, true, None).await?;
        if let Some(arxiv_id) = record.extracted.as_ref().and_then(|e| e.arxiv_id.clone()) {
            if let Ok(u) = Url::parse(&record.final_url) {
                if arxiv_id_of_url(&u).as_deref() == Some(arxiv_id.as_str()) {
                    let text = if record.media_type == "application/pdf" {
                        record.plain.clone().unwrap_or_default()
                    } else {
                        String::from_utf8_lossy(bytes).to_string()
                    };
                    record.arxiv_version = arxiv_rendering_version(
                        &arxiv_id,
                        &[record.final_url.as_str(), record.url.as_str()],
                        &text,
                    );
                }
            }
        }
        Ok(record)
    }

    pub(super) async fn materialize_bytes(
        &self,
        input: MaterializeInput<'_>,
        write_capture: bool,
        pdf_inspection: Option<PdfInspection>,
    ) -> Result<StoredRecord, (String, String)> {
        let MaterializeInput {
            bytes,
            media_type,
            final_url,
            requested_url,
            origin,
            id,
            item_meta,
        } = input;
        let fetched_at = now_iso();
        if is_pdf(bytes, media_type) {
            let inspection = match pdf_inspection {
                Some(inspection) => inspection,
                None => self
                    .normalizer
                    .inspect_pdf(bytes)
                    .await
                    .map_err(|e| ("PDF_INVALID".into(), e.to_string()))?,
            };
            fs::create_dir_all(self.dir())
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            super::store::atomic_write(&self.pdf_path(id), bytes)
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            let parsed_url = Url::parse(final_url).ok();
            let file_name = parsed_url
                .as_ref()
                .and_then(|u| u.path_segments()?.next_back())
                .map(|s| {
                    s.trim_end_matches(".pdf")
                        .trim_end_matches(".PDF")
                        .to_string()
                })
                .filter(|s| !s.is_empty());
            let host = parsed_url
                .as_ref()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| "PDF".into());
            let title = inspection.title.clone().or(file_name).unwrap_or(host);
            let reading_mins = ((inspection.pages as f64) * 2.5).round().max(1.0) as u32;
            let mut rec = StoredRecord {
                id: id.to_string(),
                url: requested_url.to_string(),
                final_url: final_url.to_string(),
                title,
                byline: inspection.author.clone(),
                published_at: None,
                fetched_at,
                reading_minutes: reading_mins,
                origin: origin.to_string(),
                media_type: "application/pdf".into(),
                quality: ContentNormalizationQuality {
                    completeness: "declared_full".into(),
                    conformance: "conformant".into(),
                    identity_confidence: if origin == "file" {
                        "derived".into()
                    } else {
                        "strong".into()
                    },
                    safety: "safe".into(),
                    warnings: Vec::new(),
                },
                lineage: None,
                rebuilt_as: None,
                artifact: None,
                extraction: None,
                aliases: None,
                canonical_url: None,
                pdf: Some(PdfInfo {
                    pages: inspection.pages,
                    byte_length: bytes.len() as u64,
                    text_layer: inspection.text_layer,
                }),
                media: None,
                capture: None,
                arxiv_version: None,
                extracted: None,
                item_meta,
                views: None,
                primary_view: None,
                lang: None,
                dir: None,
                reader: None,
                markdown: None,
                plain: inspection.sample_text,
                time_anchors: None,
                problems: Vec::new(),
                artifact_source: None,
            };
            rec.extracted = Some(fallback_extracted_for(&rec));
            return Ok(rec);
        }

        if is_html_media(media_type) {
            let content_identity = format!("sha256:{}", sha256_hex(bytes));
            let host_key = Url::parse(final_url)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_default();
            let recipe_store = self.meta.recipes();
            let learned_rows = recipe_store
                .list_for_scope("host", &host_key)
                .unwrap_or_default();
            let learned_values: Vec<serde_json::Value> =
                learned_rows.iter().map(|r| r.recipe.clone()).collect();
            let mut normalized = self
                .normalizer
                .normalize_html_with_recipes(
                    id,
                    bytes,
                    media_type,
                    final_url,
                    origin,
                    &fetched_at,
                    item_meta.as_ref(),
                    &learned_values,
                )
                .await
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;

            ReaderPayload::require_body(normalized.reader.as_ref())
                .map_err(|e| e.into_coded_pair("NORMALIZE_FAILED"))?;
            if let Some(ref mut ext) = normalized.extraction {
                if ext.origin == "learned_recipe" {
                    if let Some(ref hit_id) = ext.key {
                        if !self.preview {
                            let _ = recipe_store.record_hit(hit_id);
                        }
                        if let Some(matched) = learned_rows.iter().find(|r| &r.id == hit_id) {
                            ext.provisional = matched.is_provisional();
                        }
                    }
                } else if !self.preview
                    && ext.origin == "generic_fallback"
                    && !learned_rows.is_empty()
                {
                    let _ = recipe_store.record_miss_all("host", &host_key);
                }
            }
            let capture = if write_capture && self.settings.get().keep_capture {
                fs::create_dir_all(self.dir())
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
                super::store::atomic_write(&self.html_path(id), bytes)
                    .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
                Some(CaptureInfo {
                    byte_length: bytes.len() as u64,
                    media_type: media_type.to_string(),
                    sha256: Some(content_identity),
                    fetched_at: Some(fetched_at.clone()),
                })
            } else {
                None
            };
            let html_media = detect_html_audio_stream(bytes).map(|stream_url| {
                let word_count = normalized
                    .plain
                    .as_deref()
                    .unwrap_or("")
                    .split_whitespace()
                    .count();
                MediaInfo {
                    kind: "audio".into(),
                    provider: "web".into(),
                    stream_url,
                    video_id: None,
                    duration_sec: None,
                    cached_bytes: None,
                    transcript_origin: if word_count >= 250 {
                        "official".into()
                    } else {
                        "absent".into()
                    },
                    chapters: None,
                }
            });
            return Ok(StoredRecord {
                id: id.to_string(),
                url: requested_url.to_string(),
                final_url: final_url.to_string(),
                title: normalized.title,
                byline: normalized.byline,
                published_at: normalized.published_at,
                fetched_at,
                reading_minutes: normalized.reading_minutes,
                origin: origin.to_string(),
                media_type: media_type.to_string(),
                quality: normalized.quality,
                lineage: None,
                rebuilt_as: None,
                artifact: None,
                extraction: normalized.extraction,
                aliases: None,
                canonical_url: normalized.canonical_url,
                pdf: None,
                media: html_media,
                capture,
                arxiv_version: None,
                extracted: Some(normalized.extracted),
                item_meta,
                views: None,
                primary_view: None,
                lang: normalized.lang,
                dir: normalized.dir,
                reader: normalized.reader,
                markdown: normalized.markdown,
                plain: normalized.plain,
                time_anchors: None,
                problems: normalized.problems,
                artifact_source: None,
            });
        }

        if matches!(
            media_type,
            "text/markdown" | "text/plain" | "text/x-markdown"
        ) {
            let content = String::from_utf8_lossy(bytes).to_string();
            // The document's leading `# H1` is its title (metadata), never a second heading in the body.
            let md_parts = self
                .normalizer
                .normalize_markdown(id, &content, final_url, MarkdownSource::Document)
                .await
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            ReaderPayload::require_body(md_parts.reader.as_ref())
                .map_err(|e| e.into_coded_pair("NORMALIZE_FAILED"))?;
            let title = md_parts
                .title
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    Url::parse(final_url)
                        .ok()
                        .and_then(|u| u.path_segments()?.next_back().map(String::from))
                        .unwrap_or_else(|| final_url.to_string())
                });
            let mut rec = StoredRecord {
                id: id.to_string(),
                url: requested_url.to_string(),
                final_url: final_url.to_string(),
                title,
                byline: None,
                published_at: None,
                fetched_at,
                reading_minutes: md_parts.reading_minutes,
                origin: origin.to_string(),
                media_type: media_type.to_string(),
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
                extracted: None,
                item_meta,
                views: None,
                primary_view: None,
                lang: None,
                dir: None,
                reader: md_parts.reader,
                markdown: Some(content),
                plain: None,
                time_anchors: None,
                problems: Vec::new(),
                artifact_source: None,
            };
            rec.extracted = Some(fallback_extracted_for(&rec));
            return Ok(rec);
        }

        Err((
            "UNSUPPORTED_TYPE".into(),
            format!(
                "This is {media_type}; only pages, PDFs, Markdown and plain text can be read in M0."
            ),
        ))
    }

    pub fn save_from_feed(&self, input: FeedMaterialInput) -> EngineResult<MaterialRecord> {
        if !input.is_email && input.url.trim().is_empty() {
            return Err(crate::error::EngineError::validation(
                "A feed material requires an article URL or a stable source item locator.",
            ));
        }
        let link = Url::parse(&input.url).ok();
        let known = if let Some(ref eid) = input.existing_id {
            self.read_stored(eid)?
        } else {
            match &link {
                Some(u) => self.find_by_url(u)?,
                None => self.read_stored(&id_for(&input.url))?,
            }
        };
        if let Some(ref k) = known {
            // An inbox item sharing a URL cannot supersede an author's own
            // artifact, a native PDF or a material with a media timeline.
            if k.origin == "agent"
                || k.artifact_source.is_some()
                || k.pdf.is_some()
                || k.media.is_some()
            {
                return self.decorate(k);
            }
            if !is_unreadable_page(k) {
                let named = with_aliases(k.clone(), &[input.url]);
                let saved = self.save_stored(named)?;
                return self.decorate(&saved);
            }
        }
        ReaderPayload::require_body(input.content.reader.as_ref())?;
        let id = input
            .existing_id
            .clone()
            .or_else(|| known.as_ref().map(|k| k.id.clone()))
            .unwrap_or_else(|| {
                link.as_ref()
                    .map(material_id_of)
                    .unwrap_or_else(|| id_for(&input.url))
            });
        let item_meta = match (
            known.as_ref().and_then(|k| k.item_meta.as_ref()),
            input.meta.as_ref(),
        ) {
            (Some(a), Some(b)) => Some(apply_overrides(a, Some(b))),
            (Some(a), None) => Some(a.clone()),
            (None, Some(b)) => Some(b.clone()),
            (None, None) => None,
        };
        let plain_ref = input
            .content
            .plain
            .as_deref()
            .or(input.content.markdown.as_deref())
            .unwrap_or("");
        let original = if known.is_some() {
            self.capture_bytes(&id)?
        } else {
            None
        };
        let capture = if let Some(ref bytes) = original {
            // A feed fallback can replace a failed derived reader, never the
            // archived source. Reattach an orphaned capture if one exists.
            Some(
                known
                    .as_ref()
                    .and_then(|r| r.capture.clone())
                    .unwrap_or_else(|| CaptureInfo {
                        byte_length: bytes.len() as u64,
                        media_type: "text/html".into(),
                        sha256: Some(format!("sha256:{}", sha256_hex(bytes))),
                        fetched_at: known.as_ref().map(|r| r.fetched_at.clone()),
                    }),
            )
        } else if let Some(ref html_bytes) = input.capture_html {
            if self.settings.get().keep_capture && !html_bytes.is_empty() {
                fs::create_dir_all(self.dir())?;
                super::store::atomic_write(&self.html_path(&id), html_bytes)?;
                Some(CaptureInfo {
                    byte_length: html_bytes.len() as u64,
                    media_type: "text/html".into(),
                    sha256: Some(format!("sha256:{}", sha256_hex(html_bytes))),
                    fetched_at: Some(now_iso()),
                })
            } else {
                None
            }
        } else {
            None
        };
        let mut rec = StoredRecord {
            id: id.clone(),
            url: input.url.clone(),
            final_url: input.url,
            title: input.title,
            byline: input.byline,
            published_at: input.published_at,
            fetched_at: now_iso(),
            reading_minutes: reading_minutes(plain_ref),
            origin: if input.is_email {
                "email".into()
            } else {
                "feed".into()
            },
            media_type: "text/html".into(),
            quality: ContentNormalizationQuality {
                completeness: "declared_full".into(),
                conformance: "conformant".into(),
                identity_confidence: "medium".into(),
                safety: "safe".into(),
                warnings: Vec::new(),
            },
            lineage: None,
            rebuilt_as: None,
            artifact: None,
            extraction: input.extraction,
            aliases: None,
            canonical_url: None,
            pdf: None,
            media: None,
            capture,
            arxiv_version: None,
            extracted: None,
            item_meta,
            views: None,
            primary_view: None,
            lang: input.lang,
            dir: None,
            reader: input.content.reader,
            markdown: input.content.markdown,
            plain: input.content.plain,
            time_anchors: None,
            // A linkless feed entry carries its original body. No web
            // request failed and there is no remote page to retry.
            problems: if input.is_email
                || link
                    .as_ref()
                    .is_some_and(|url| url.scheme() == "quire-feed")
            {
                Vec::new()
            } else {
                vec![NormalizationProblem {
                    code: "FEED_CONTENT_FALLBACK".into(),
                    recover_by: "reopen".into(),
                    scope: "capture".into(),
                    severity: "warning".into(),
                    detail: None,
                    path: None,
                }]
            },
            artifact_source: None,
        };
        rec.extracted = Some(fallback_extracted_for(&rec));
        if let Some(prev) = known {
            rec.rebuilt_as = prev.rebuilt_as.clone();
            rec.lineage = prev.lineage.clone();
            rec.canonical_url = prev.canonical_url.clone();
            let merged = with_names_of(&prev, merge_views(&prev, rec));
            let saved = self.save_stored(merged)?;
            return self.decorate(&saved);
        }
        let saved = self.save_stored(rec)?;
        self.decorate(&saved)
    }

    pub async fn import_snapshots(&self, corpus_dir: &Path) -> EngineResult<CorpusImportResult> {
        let mut result = CorpusImportResult {
            imported: 0,
            skipped: 0,
            failed: Vec::new(),
        };
        let entries = fs::read_dir(corpus_dir).map_err(|e| {
            crate::error::EngineError::msg(format!(
                "Corpus directory not readable: {} ({e})",
                corpus_dir.display()
            ))
        })?;
        let mut slugs: Vec<String> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        slugs.sort();

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct SnapMeta {
            url: String,
            final_url: String,
            fetched_at: String,
        }

        for slug in slugs {
            let step: Result<bool, String> = async {
                let meta_raw = fs::read_to_string(corpus_dir.join(&slug).join("meta.json"))
                    .map_err(|e| e.to_string())?;
                let meta: SnapMeta = serde_json::from_str(&meta_raw).map_err(|e| e.to_string())?;
                let final_u = Url::parse(&meta.final_url).map_err(|e| e.to_string())?;
                if self
                    .find_by_url(&final_u)
                    .map_err(|e| e.to_string())?
                    .is_some()
                {
                    return Ok(false);
                }
                let gz_bytes = fs::read(corpus_dir.join(&slug).join("page.html.gz"))
                    .map_err(|e| e.to_string())?;
                let mut decoder = GzDecoder::new(&gz_bytes[..]);
                let mut html_bytes = Vec::new();
                decoder
                    .read_to_end(&mut html_bytes)
                    .map_err(|e| e.to_string())?;
                let id = material_id_of(&final_u);
                let mut rec = self
                    .materialize_any(MaterializeInput {
                        bytes: &html_bytes,
                        media_type: "text/html",
                        final_url: &meta.final_url,
                        requested_url: &meta.url,
                        origin: "web",
                        id: &id,
                        item_meta: None,
                    })
                    .await
                    .map_err(|(_, m)| m)?;
                rec.fetched_at = meta.fetched_at.clone();
                if let Some(ref mut cap) = rec.capture {
                    cap.fetched_at = Some(meta.fetched_at);
                }
                self.save_stored(rec).map_err(|e| e.to_string())?;
                Ok(true)
            }
            .await;

            match step {
                Ok(true) => result.imported += 1,
                Ok(false) => result.skipped += 1,
                Err(message) => result.failed.push(CorpusFailure { slug, message }),
            }
        }
        Ok(result)
    }
}

pub(crate) struct MaterializeInput<'a> {
    pub bytes: &'a [u8],
    pub media_type: &'a str,
    pub final_url: &'a str,
    pub requested_url: &'a str,
    pub origin: &'a str,
    pub id: &'a str,
    pub item_meta: Option<MaterialMeta>,
}
