use super::ingest_web::MaterializeInput;
use super::model::{
    ContentNormalizationQuality, MaterialRecord, MaterialView, MaterialViewContent, OpenUrlResult,
    PdfInfo,
};
use super::store::MaterialStore;
use super::stored::{
    is_html_media, is_pdf, primary_content_of, primary_view_of, upsert_view,
    view_id_for_media_type, views_of, with_primary_view, StoredRecord,
};
use crate::error::{EngineError, EngineResult};
use crate::infra::net::{assert_public_http_url, fetch_page, PAGE_ACCEPT};
use crate::infra::time::now_iso;
use crate::normalizer::ExtractMetaInput;
use base64::Engine;
use std::fs;

impl MaterialStore {
    pub async fn refresh_metadata(&self, id: &str) -> EngineResult<MaterialRecord> {
        let mut record = self.require_stored(id)?;
        let page_bytes = if is_html_media(&record.media_type) {
            self.read_optional(&self.html_path(&record.id))?
        } else {
            None
        };
        let ext = self
            .normalizer
            .extract_meta(ExtractMetaInput {
                html_base64: page_bytes
                    .as_ref()
                    .map(|b| base64::engine::general_purpose::STANDARD.encode(b)),
                url: record.final_url.clone(),
                media_type: record.media_type.clone(),
                origin: record.origin.clone(),
                fetched_at: Some(record.fetched_at.clone()),
                fallback_title: Some(record.title.clone()),
                fallback_byline: record.byline.clone(),
                fallback_published_at: record.published_at.clone(),
                fallback_lang: record.lang.clone(),
                item: record.item_meta.clone(),
            })
            .await?;
        record.extracted = Some(ext.meta);
        if page_bytes.is_some() {
            record.canonical_url = ext.canonical_url;
        }
        let saved = self.save_stored(record)?;
        self.decorate(&saved)
    }

    pub fn set_rebuilt_as(&self, id: &str, artifact_id: &str) -> EngineResult<MaterialRecord> {
        let mut record = self.require_stored(id)?;
        let artifact = self.read_stored(artifact_id)?;
        if artifact.is_none_or(|a| a.origin != "agent") {
            return Err(EngineError::not_found(format!(
                "Artifact {artifact_id} is not in the library."
            )));
        }
        record.rebuilt_as = Some(artifact_id.to_string());
        let saved = self.save_stored(record)?;
        self.decorate(&saved)
    }

    pub fn register_view(&self, id: &str, view: MaterialView) -> EngineResult<MaterialRecord> {
        let mut record = self.require_stored(id)?;
        if view.id == primary_view_of(&record) || view.status == "ready" {
            return Err(EngineError::validation(format!(
                "View {} of {id} cannot be registered: it is the primary view or claims to be stored.",
                view.id
            )));
        }
        record.views = Some(upsert_view(&views_of(&record), view));
        let saved = self.save_stored(record)?;
        self.decorate(&saved)
    }

    pub(super) fn read_view_content(
        &self,
        id: &str,
        view: &str,
    ) -> EngineResult<Option<MaterialViewContent>> {
        let Some(bytes) = self.read_optional(&self.view_content_path(id, view))? else {
            return Ok(None);
        };
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    pub(super) fn write_view_content(
        &self,
        id: &str,
        content: &MaterialViewContent,
        pdf_bytes: Option<&[u8]>,
    ) -> EngineResult<()> {
        fs::create_dir_all(self.dir())?;
        if let Some(pdf) = pdf_bytes {
            super::store::atomic_write(&self.view_pdf_path(id, &content.view), pdf)?;
        }
        let json = serde_json::to_string(content)?;
        super::store::atomic_write(&self.view_content_path(id, &content.view), json.as_bytes())?;
        Ok(())
    }

    pub fn get_view(&self, id: &str, view: &str) -> EngineResult<Option<MaterialViewContent>> {
        let Some(record) = self.read_stored(id)? else {
            return Ok(None);
        };
        if view != primary_view_of(&record) {
            return self.read_view_content(id, view);
        }
        if view == "text" || view == "transcript" {
            if let Some(c) = self.read_view_content(id, view)? {
                return Ok(Some(c));
            }
        }
        Ok(Some(primary_content_of(&record)))
    }

    pub async fn fetch_view(&self, id: &str, view_id: &str) -> OpenUrlResult {
        let record = match self.read_stored(id) {
            Ok(Some(r)) => r,
            Ok(None) => {
                return OpenUrlResult::failure(
                    "MATERIAL_NOT_FOUND",
                    format!("Material {id} is not in the library."),
                )
            }
            Err(e) => return OpenUrlResult::failure("NORMALIZE_FAILED", e.to_string()),
        };
        let views = views_of(&record);
        let Some(view) = views.iter().find(|v| v.id == view_id).cloned() else {
            return OpenUrlResult::failure(
                "VIEW_UNKNOWN",
                format!("This material has no {view_id} view."),
            );
        };
        if view.status == "ready" {
            return OpenUrlResult::failure(
                "VIEW_ALREADY_STORED",
                format!("The {} view is stored already.", view.label),
            );
        }

        let outcome: Result<(MaterialViewContent, u64), (String, String)> = if view_id == "text" {
            self.build_text_view_for(&record).await
        } else {
            self.fetch_remote_view(&record, &view).await
        };

        match outcome {
            Ok((content, byte_len)) => {
                let ready = MaterialView {
                    media_type: content.media_type.clone(),
                    status: "ready".into(),
                    fetched_at: Some(now_iso()),
                    byte_length: Some(byte_len),
                    pdf: content.pdf.clone(),
                    error: None,
                    ..view
                };
                let mut next = record;
                next.views = Some(upsert_view(&views, ready));
                match self.save_stored(next).and_then(|s| self.decorate(&s)) {
                    Ok(mat) => OpenUrlResult::success(mat, false),
                    Err(e) => OpenUrlResult::failure("NORMALIZE_FAILED", e.to_string()),
                }
            }
            Err((code, msg)) => {
                let failed = MaterialView {
                    status: "failed".into(),
                    fetched_at: None,
                    byte_length: None,
                    pdf: None,
                    error: Some(msg.clone()),
                    ..view
                };
                let mut next = record;
                next.views = Some(upsert_view(&views, failed));
                let _ = self.save_stored(next);
                OpenUrlResult::failure(code, msg)
            }
        }
    }

    async fn fetch_remote_view(
        &self,
        record: &StoredRecord,
        view: &MaterialView,
    ) -> Result<(MaterialViewContent, u64), (String, String)> {
        let url = assert_public_http_url(&view.url).map_err(|e| (e.code, e.message))?;
        let page = fetch_page(&self.http, &url, PAGE_ACCEPT)
            .await
            .map_err(|e| (e.code, e.message))?;
        let pdf = is_pdf(&page.bytes, &page.media_type);
        let eff_media = if pdf {
            "application/pdf"
        } else {
            page.media_type.as_str()
        };
        if view_id_for_media_type(eff_media) != view.id {
            return Err((
                "VIEW_TYPE_MISMATCH".into(),
                format!("The {} view answered {}.", view.id, page.media_type),
            ));
        }
        let byte_len = page.bytes.len() as u64;
        if pdf {
            let inspection = self
                .normalizer
                .inspect_pdf(&page.bytes)
                .await
                .map_err(|e| ("PDF_INVALID".into(), e.to_string()))?;
            let content = MaterialViewContent {
                view: view.id.clone(),
                media_type: "application/pdf".into(),
                pdf: Some(PdfInfo {
                    pages: inspection.pages,
                    byte_length: byte_len,
                    text_layer: inspection.text_layer,
                }),
                reader: None,
                markdown: None,
                plain: inspection.sample_text,
                reading_minutes: ((inspection.pages as f64) * 2.5).round().max(1.0) as u32,
                quality: ContentNormalizationQuality {
                    completeness: "declared_full".into(),
                    conformance: "conformant".into(),
                    identity_confidence: if record.origin == "file" {
                        "derived".into()
                    } else {
                        "strong".into()
                    },
                    safety: "safe".into(),
                    warnings: Vec::new(),
                },
                problems: Vec::new(),
                anchors: None,
                time_anchors: None,
                artifact_body: None,
                report: None,
            };
            self.write_view_content(&record.id, &content, Some(&page.bytes))
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            return Ok((content, byte_len));
        }

        let temp = self
            .materialize_bytes(MaterializeInput {
                bytes: &page.bytes,
                media_type: &page.media_type,
                final_url: &page.final_url,
                requested_url: &page.final_url,
                origin: &record.origin,
                id: &record.id,
                item_meta: None,
            })
            .await?;
        let mut content = primary_content_of(&temp);
        content.view = view.id.clone();
        self.write_view_content(&record.id, &content, None)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        Ok((content, byte_len))
    }

    async fn build_text_view_for(
        &self,
        record: &StoredRecord,
    ) -> Result<(MaterialViewContent, u64), (String, String)> {
        let views = views_of(record);
        let pdf_ready = views.iter().any(|v| v.id == "pdf" && v.status == "ready");
        if !pdf_ready {
            return Err((
                "PDF_NOT_STORED".into(),
                "The PDF is not stored yet; fetch the PDF view before building the text view."
                    .into(),
            ));
        }
        let pdf_bytes = self
            .bytes(&record.id, Some("pdf"))
            .map_err(|e| ("PDF_NOT_STORED".into(), e.to_string()))?
            .ok_or_else(|| {
                (
                    "PDF_NOT_STORED".into(),
                    "The PDF view is listed as stored but its file is missing.".into(),
                )
            })?;
        let cur = self.settings.get();
        let (judge, api_key) = if cur.reflow_judge == "jev" {
            let key = self
                .settings
                .secret("typesafeApiKey")
                .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
            ("jev".to_string(), Some(key))
        } else {
            ("rules".to_string(), None)
        };
        let _ = self.figures.remove(&record.id);
        let built = self
            .normalizer
            .build_text_view(&pdf_bytes, &record.id, &record.title, &judge, api_key)
            .await
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        for fig in &built.figures {
            if let Ok(png) = base64::engine::general_purpose::STANDARD.decode(&fig.png_base64) {
                let _ = self.figures.write(&record.id, fig.index, &png);
            }
        }
        let json = serde_json::to_string(&built.content)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        let byte_len = json.len() as u64;
        self.write_view_content(&record.id, &built.content, None)
            .map_err(|e| ("NORMALIZE_FAILED".into(), e.to_string()))?;
        Ok((built.content, byte_len))
    }

    pub fn set_primary_view(&self, id: &str, view: &str) -> EngineResult<MaterialRecord> {
        let record = with_primary_view(self.require_stored(id)?);
        let current_primary = primary_view_of(&record);
        if view == current_primary {
            return self.decorate(&record);
        }
        let views = views_of(&record);
        if !views.iter().any(|v| v.id == view && v.status == "ready") {
            return Err(EngineError::validation(format!(
                "The {view} view of {id} is not stored; fetch it first."
            )));
        }
        let incoming = self.read_view_content(id, view)?.ok_or_else(|| {
            EngineError::not_found(format!(
                "The {view} view of {id} is listed as stored but its file is missing."
            ))
        })?;
        let outgoing = if current_primary == "text" || current_primary == "transcript" {
            self.read_view_content(id, &current_primary)?
                .unwrap_or_else(|| primary_content_of(&record))
        } else {
            primary_content_of(&record)
        };

        self.write_view_content(id, &outgoing, None)?;
        if outgoing.pdf.is_some() {
            fs::rename(self.pdf_path(id), self.view_pdf_path(id, &outgoing.view))?;
        }
        if incoming.pdf.is_some() {
            fs::rename(self.view_pdf_path(id, &incoming.view), self.pdf_path(id))?;
        }
        if incoming.view != "text" && incoming.view != "transcript" {
            let _ = fs::remove_file(self.view_content_path(id, &incoming.view));
        }

        let mut next = record;
        next.media_type = incoming.media_type;
        next.reading_minutes = incoming.reading_minutes;
        next.quality = incoming.quality;
        next.problems = incoming.problems;
        next.primary_view = Some(incoming.view);
        next.pdf = incoming.pdf;
        next.reader = incoming.reader;
        next.markdown = incoming.markdown;
        next.plain = incoming.plain;
        next.time_anchors = incoming.time_anchors;

        let saved = self.save_stored(next)?;
        self.decorate(&saved)
    }
}
