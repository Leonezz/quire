use super::issue_url::{issue_url_for, slug_for_url, valid_issue_url};
use super::model::{
    FeedbackAppInfo, FeedbackCaptureMeta, FeedbackProgress, FeedbackReaderState,
    FeedbackSelectionSaved, RenderingFeedback, RenderingFeedbackDraft, RenderingFeedbackPackage,
};
use crate::domains::materials::model::{is_material_view_id, MaterialRecord, MaterialViewContent};
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::{random_hex_16, sha256_hex, valid_hex_16};
use crate::infra::time::now_iso;
use crate::ports::{EventPublisher, HostShell};
use flate2::write::GzEncoder;
use flate2::Compression;
use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

pub const RENDERING_PROBLEM_KINDS: &[&str] = &[
    "missing_content",
    "extra_content",
    "wrong_order",
    "code_or_math",
    "tables",
    "images",
    "metadata",
    "layout",
    "other",
];
pub const MAX_FEEDBACK_NOTE: usize = 20_000;
pub const MAX_ZIP_BYTES: usize = 24 * 1024 * 1024;

static STORED_ARCHIVE_EXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(png|jpe?g|gz|zip|pdf)$").unwrap());

/// Narrow read-only port decoupling `FeedbackStore` from concrete `MaterialStore` internals.
pub trait FeedbackMaterialReader: Send + Sync {
    fn get(&self, id: &str) -> EngineResult<Option<MaterialRecord>>;
    fn get_view(&self, id: &str, view: &str) -> EngineResult<Option<MaterialViewContent>>;
    fn bytes(&self, id: &str, view: Option<&str>) -> EngineResult<Option<Vec<u8>>>;
    fn capture_bytes(&self, id: &str) -> EngineResult<Option<Vec<u8>>>;
}

fn validate_kinds(kinds: &[String], require_one: bool) -> EngineResult<Vec<String>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for k in kinds {
        if !RENDERING_PROBLEM_KINDS.contains(&k.as_str()) {
            return Err(EngineError::validation(format!("Unknown problem kind: {k}")));
        }
        if seen.insert(k.clone()) {
            out.push(k.clone());
        }
    }
    if require_one && out.is_empty() {
        return Err(EngineError::validation(
            "Pick at least one thing that went wrong.",
        ));
    }
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CorpusMeta {
    slug: String,
    url: String,
    final_url: String,
    status: u16,
    content_type: String,
    bytes: u64,
    generator: String,
    fetched_at: String,
    framework: String,
    tags: Vec<String>,
}

pub struct FeedbackSubmission {
    pub record: RenderingFeedback,
    pub slug: String,
    pub warnings: Vec<String>,
}

pub struct FeedbackStore {
    root: PathBuf,
    materials: Arc<dyn FeedbackMaterialReader>,
    app_info: FeedbackAppInfo,
    events: Arc<dyn EventPublisher>,
    shell: Arc<dyn HostShell>,
    submitting: tokio::sync::Mutex<()>,
}

impl FeedbackStore {
    pub fn new(
        root: impl Into<PathBuf>,
        materials: Arc<dyn FeedbackMaterialReader>,
        app_info: FeedbackAppInfo,
        events: Arc<dyn EventPublisher>,
        shell: Arc<dyn HostShell>,
    ) -> Self {
        Self {
            root: root.into(),
            materials,
            app_info,
            events,
            shell,
            submitting: tokio::sync::Mutex::new(()),
        }
    }

    pub fn bundle_dir(&self, id: &str) -> EngineResult<PathBuf> {
        if !valid_hex_16(id) {
            return Err(EngineError::validation(format!("Not a feedback id: {id}")));
        }
        Ok(self.root.join(id))
    }

    fn report_path(&self, id: &str) -> EngineResult<PathBuf> {
        Ok(self.bundle_dir(id)?.join("report.json"))
    }

    pub fn create(&self, draft: &RenderingFeedbackDraft) -> EngineResult<RenderingFeedback> {
        let rec = self.build(draft, true, false)?.record;
        self.events.feedback_changed();
        Ok(rec)
    }

    pub fn create_submission(
        &self,
        draft: &RenderingFeedbackDraft,
    ) -> EngineResult<FeedbackSubmission> {
        if draft.prefs.is_none() {
            return Err(EngineError::validation(
                "prefs must be an object of reading settings.",
            ));
        }
        self.build(draft, false, true)
    }

    fn build(
        &self,
        draft: &RenderingFeedbackDraft,
        require_kind: bool,
        include_extras: bool,
    ) -> EngineResult<FeedbackSubmission> {
        if !valid_hex_16(&draft.material_id) {
            return Err(EngineError::validation(format!(
                "Not a material id: {}",
                draft.material_id
            )));
        }
        if !is_material_view_id(&draft.view) {
            return Err(EngineError::validation(format!("Not a view: {}", draft.view)));
        }
        if draft.note.chars().count() > MAX_FEEDBACK_NOTE {
            return Err(EngineError::validation(format!(
                "The note must be at most {MAX_FEEDBACK_NOTE} characters."
            )));
        }
        let kinds = validate_kinds(&draft.kinds, require_kind)?;

        let material: MaterialRecord = self.materials.get(&draft.material_id)?.ok_or_else(|| {
            EngineError::not_found(format!(
                "Material {} is not in the library.",
                draft.material_id
            ))
        })?;
        let content: MaterialViewContent = self
            .materials
            .get_view(&draft.material_id, &draft.view)?
            .ok_or_else(|| {
                EngineError::not_found(format!(
                    "The {} view of {:?} is not stored, so there is nothing to report on; open it first.",
                    draft.view, material.title
                ))
            })?;

        let is_pdf_view = draft.view == "pdf" || draft.view == "text";
        let original: Option<(bool, Vec<u8>)> = if draft.include_capture {
            if is_pdf_view {
                let bytes = self.materials.bytes(&material.id, Some("pdf"))?.ok_or_else(|| {
                    EngineError::not_found(format!(
                        "The PDF of {:?} is not stored; fetch the PDF view first, or report it without the original.",
                        material.title
                    ))
                })?;
                Some((true, bytes))
            } else {
                if material.capture.is_none() {
                    return Err(EngineError::validation(format!(
                        "{:?} has no saved original page (captures are off in Settings, or it was opened from a file or a feed); report it without the page.",
                        material.title
                    )));
                }
                let bytes = self.materials.capture_bytes(&material.id)?.ok_or_else(|| {
                    EngineError::not_found(format!(
                        "The saved page of {:?} is listed but its file is missing; reopen the page or report it without the page.",
                        material.title
                    ))
                })?;
                Some((false, bytes))
            }
        } else {
            None
        };

        let created_at = now_iso();
        let id =
            sha256_hex(format!("{}\n{created_at}\n{}", material.id, random_hex_16()).as_bytes())
                [..16]
                .to_string();
        let bundle_dir = self.bundle_dir(&id)?;

        let capture_meta = match &original {
            Some((true, bytes)) => FeedbackCaptureMeta {
                included: true,
                byte_length: Some(bytes.len() as u64),
                media_type: Some("application/pdf".into()),
            },
            Some((false, _)) => FeedbackCaptureMeta {
                included: true,
                byte_length: material.capture.as_ref().map(|c| c.byte_length),
                media_type: material.capture.as_ref().map(|c| c.media_type.clone()),
            },
            None => FeedbackCaptureMeta {
                included: false,
                byte_length: material.capture.as_ref().map(|c| c.byte_length),
                media_type: material.capture.as_ref().map(|c| c.media_type.clone()),
            },
        };

        let record = RenderingFeedback {
            id: id.clone(),
            created_at,
            material_id: material.id.clone(),
            url: material.url.clone(),
            title: material.title.clone(),
            view: draft.view.clone(),
            kinds: kinds.clone(),
            note: draft.note.clone(),
            app: self.app_info.clone(),
            quality: content.quality.clone(),
            problems: content.problems.clone(),
            report: if draft.view == "text" {
                content.report.clone()
            } else {
                None
            },
            capture: capture_meta,
            bundle_dir: bundle_dir.to_string_lossy().to_string(),
            issue_url: None,
            package: None,
            selection: if include_extras {
                draft.selection.as_ref().map(|s| FeedbackSelectionSaved {
                    quote: s.quote.clone(),
                    prefix: s.prefix.clone(),
                    suffix: s.suffix.clone(),
                })
            } else {
                None
            },
            reader_state: if include_extras {
                Some(FeedbackReaderState {
                    scroll_fraction: draft
                        .viewport
                        .as_ref()
                        .map(|v| v.scroll_fraction)
                        .unwrap_or(0.0),
                    prefs: draft.prefs.clone().unwrap_or_default(),
                })
            } else {
                None
            },
        };

        let slug = slug_for_url(&material.final_url, &record.id);
        let meta = CorpusMeta {
            slug: slug.clone(),
            url: material.url.clone(),
            final_url: material.final_url.clone(),
            status: 200,
            content_type: if original.as_ref().is_some_and(|(pdf, _)| *pdf) {
                "application/pdf".into()
            } else {
                material
                    .capture
                    .as_ref()
                    .map(|c| c.media_type.clone())
                    .unwrap_or_else(|| material.media_type.clone())
            },
            bytes: if let Some((true, ref b)) = original {
                b.len() as u64
            } else {
                material
                    .capture
                    .as_ref()
                    .map(|c| c.byte_length)
                    .or_else(|| material.pdf.as_ref().map(|p| p.byte_length))
                    .unwrap_or(0)
            },
            generator: String::new(),
            fetched_at: material.fetched_at.clone(),
            framework: "unknown".into(),
            tags: kinds,
        };

        let mut warnings = Vec::new();
        let staging = self.root.join(format!(".{id}.partial"));
        fs::create_dir_all(&staging)?;

        let write_res: EngineResult<()> = (|| {
            fs::write(staging.join("meta.json"), serde_json::to_string_pretty(&meta)?)?;
            let extracted = content
                .markdown
                .as_deref()
                .or(content.plain.as_deref())
                .unwrap_or("");
            fs::write(staging.join("extracted.md"), extracted)?;

            if let Some((is_pdf, ref bytes)) = original {
                if is_pdf {
                    fs::write(staging.join("original.pdf"), bytes)?;
                } else {
                    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
                    encoder.write_all(bytes)?;
                    let gz = encoder.finish()?;
                    fs::write(staging.join("page.html.gz"), gz)?;
                }
            }

            if include_extras {
                if let Some(ref reader) = content.reader {
                    let text = match serde_json::from_str::<serde_json::Value>(&reader.payload) {
                        Ok(doc) => serde_json::to_string_pretty(&serde_json::json!({
                            "schema": reader.schema,
                            "document": doc,
                        }))
                        .unwrap(),
                        Err(e) => {
                            warnings.push(format!(
                                "The reader document is not valid JSON ({e}); it is kept as text in reader-document.json."
                            ));
                            serde_json::to_string_pretty(&serde_json::json!({
                                "schema": reader.schema,
                                "payload": reader.payload,
                            }))
                            .unwrap()
                        }
                    };
                    fs::write(staging.join("reader-document.json"), text)?;
                }
            }

            fs::write(
                staging.join("report.json"),
                serde_json::to_string_pretty(&record)?,
            )?;
            fs::rename(&staging, &bundle_dir)?;
            Ok(())
        })();

        if let Err(e) = write_res {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }

        Ok(FeedbackSubmission {
            record,
            slug,
            warnings,
        })
    }

    pub fn save(&self, record: &RenderingFeedback) -> EngineResult<RenderingFeedback> {
        let current = self
            .get(&record.id)?
            .ok_or_else(|| EngineError::not_found(format!("Feedback {} does not exist.", record.id)))?;
        if current.bundle_dir != record.bundle_dir {
            return Err(EngineError::validation(format!(
                "Feedback {} lives in {}, not {}.",
                record.id, current.bundle_dir, record.bundle_dir
            )));
        }
        fs::write(
            self.report_path(&record.id)?,
            serde_json::to_string_pretty(record)?,
        )?;
        Ok(record.clone())
    }

    pub fn list(&self) -> EngineResult<Vec<RenderingFeedback>> {
        fs::create_dir_all(&self.root)?;
        let mut records = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if !valid_hex_16(&name) {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(entry.path().join("report.json")) {
                if let Ok(rec) = serde_json::from_str::<RenderingFeedback>(&raw) {
                    records.push(rec);
                }
            }
        }
        records.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
        Ok(records)
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<RenderingFeedback>> {
        let path = self.report_path(id)?;
        match fs::read_to_string(path) {
            Ok(raw) => Ok(Some(serde_json::from_str(&raw)?)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn delete(&self, id: &str) -> EngineResult<()> {
        if self.get(id)?.is_none() {
            return Err(EngineError::not_found(format!("Feedback {id} does not exist.")));
        }
        fs::remove_dir_all(self.bundle_dir(id)?)?;
        self.events.feedback_changed();
        Ok(())
    }

    pub fn set_issue_url(&self, id: &str, issue_url: &str) -> EngineResult<RenderingFeedback> {
        let mut rec = self
            .get(id)?
            .ok_or_else(|| EngineError::not_found(format!("Feedback {id} does not exist.")))?;
        rec.issue_url = Some(valid_issue_url(issue_url)?);
        let saved = self.save(&rec)?;
        self.events.feedback_changed();
        Ok(saved)
    }

    pub fn copy_screenshot(&self, id: &str) -> EngineResult<()> {
        let rec = self
            .get(id)?
            .ok_or_else(|| EngineError::not_found(format!("Feedback {id} does not exist.")))?;
        let comp = rec
            .package
            .as_ref()
            .and_then(|p| p.composite.as_ref())
            .ok_or_else(|| {
                EngineError::validation("This report has no side-by-side screenshot to copy.")
            })?;
        self.shell
            .copy_png_to_clipboard(&Path::new(&rec.bundle_dir).join(comp))
    }

    pub fn open_issue(&self, id: &str, owner: &str, repo: &str) -> EngineResult<()> {
        let rec = self
            .get(id)?
            .ok_or_else(|| EngineError::not_found(format!("Feedback {id} does not exist.")))?;
        self.shell.open_external_url(&issue_url_for(&rec, owner, repo))
    }

    pub fn reveal(&self, id: &str) -> EngineResult<()> {
        if self.get(id)?.is_none() {
            return Err(EngineError::not_found(format!("Feedback {id} does not exist.")));
        }
        self.shell.reveal_in_folder(&self.bundle_dir(id)?)
    }

    pub async fn submit(
        &self,
        draft: &RenderingFeedbackDraft,
        owner: &str,
        repo: &str,
    ) -> EngineResult<RenderingFeedback> {
        let Ok(_guard) = self.submitting.try_lock() else {
            return Err(EngineError::conflict(
                "A report is already being made; wait for it to finish.",
            ));
        };
        let result: EngineResult<RenderingFeedback> = async {
            let submission = self.create_submission(draft)?;
            let mut record = submission.record;
            let mut warnings = submission.warnings;
            let dir = PathBuf::from(&record.bundle_dir);

            self.events.feedback_progress(&FeedbackProgress {
                id: record.id.clone(),
                step: "packaging".into(),
                message: "Packaging the report…".into(),
            });

            let entries = collect_bundle_entries(&dir, "")?;
            let zip_bytes = zip_entries(&entries)?;
            let zip_name = format!("quire-report-{}-{}.zip", submission.slug, record.id);
            let zip_path = dir.join(&zip_name);
            if zip_bytes.len() > MAX_ZIP_BYTES {
                warnings.push(format!(
                    "Packaging: the zip is {:.1} MB, over the 24 MB that fits GitHub's attachment limit.",
                    zip_bytes.len() as f64 / (1024.0 * 1024.0)
                ));
            }
            fs::write(&zip_path, &zip_bytes)?;

            self.events.feedback_progress(&FeedbackProgress {
                id: record.id.clone(),
                step: "opening".into(),
                message: "Opening the issue…".into(),
            });

            let mut pack = RenderingFeedbackPackage {
                zip_path: zip_path.to_string_lossy().to_string(),
                zip_bytes: zip_bytes.len() as u64,
                screenshots: Vec::new(),
                composite: None,
                issue_opened: false,
                revealed: false,
                copied_to_clipboard: false,
                warnings: warnings.clone(),
            };
            record.package = Some(pack.clone());

            let url = issue_url_for(&record, owner, repo);
            match self.shell.open_external_url(&url) {
                Ok(()) => pack.issue_opened = true,
                Err(e) => warnings.push(format!("Issue page: {e}")),
            }
            match self.shell.reveal_in_folder(&zip_path) {
                Ok(()) => pack.revealed = true,
                Err(e) => warnings.push(format!("Finder: {e}")),
            }
            pack.warnings = warnings;
            record.package = Some(pack);
            self.save(&record)
        }
        .await;

        self.events.feedback_changed();
        result
    }
}

fn collect_bundle_entries(dir: &Path, prefix: &str) -> EngineResult<Vec<(String, Vec<u8>)>> {
    let target = if prefix.is_empty() {
        dir.to_path_buf()
    } else {
        dir.join(prefix)
    };
    let mut names: Vec<_> = fs::read_dir(&target)?.filter_map(|e| e.ok()).collect();
    names.sort_by_key(|e| e.file_name());
    let mut out = Vec::new();
    for entry in names {
        let fname = entry.file_name().to_string_lossy().to_string();
        let rel = if prefix.is_empty() {
            fname.clone()
        } else {
            format!("{prefix}/{fname}")
        };
        let ft = entry.file_type()?;
        if ft.is_dir() {
            out.extend(collect_bundle_entries(dir, &rel)?);
        } else if ft.is_file() && !fname.ends_with(".zip") {
            let bytes = fs::read(entry.path())?;
            out.push((rel, bytes));
        }
    }
    Ok(out)
}

fn zip_entries(entries: &[(String, Vec<u8>)]) -> EngineResult<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        for (path, bytes) in entries {
            let method = if STORED_ARCHIVE_EXT_RE.is_match(path) {
                CompressionMethod::Stored
            } else {
                CompressionMethod::Deflated
            };
            let opts = SimpleFileOptions::default().compression_method(method);
            writer
                .start_file(path, opts)
                .map_err(|e| EngineError::msg(e.to_string()))?;
            writer.write_all(bytes)?;
        }
        writer
            .finish()
            .map_err(|e| EngineError::msg(e.to_string()))?;
    }
    Ok(cursor.into_inner())
}
