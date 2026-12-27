use super::bibtex::bibtex_of;
use super::figures::FigureStore;
use super::identity::{
    identity_keys_of, remove_wrong_arxiv_aliases, request_keys_of, stored_ids_of, with_aliases,
    IdentityIndex,
};
use super::meta_store::MetaStore;
use super::model::{
    MaterialMeta, MaterialRecord, MaterialViewContent, OpenUrlResult, MATERIAL_VIEW_IDS,
};
use super::stored::{
    apply_overrides, artifact_info_of, effective_of, fallback_extracted_for, is_html_media,
    primary_view_of, reader_image_urls, with_primary_view, StoredRecord,
};
use crate::domains::feedback::FeedbackMaterialReader;
use crate::domains::media::{cached_media_info, remove_cached_media_files};
use crate::domains::settings::SettingsStore;
use crate::domains::youtube::parse_youtube_video_id;
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::valid_hex_16;
use crate::normalizer::{ExtractMetaInput, Normalizer};
use crate::ports::{EventPublisher, NoopYoutubeCookies, YoutubeCookieProvider};
use base64::Engine;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use url::Url;

/// Keep the prior record intact if serialization, writing or flushing fails.
pub(super) fn atomic_write(path: &Path, bytes: &[u8]) -> EngineResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| EngineError::validation("Missing parent directory"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

pub(super) fn record_id(name: &str) -> Option<&str> {
    name.strip_suffix(".json").filter(|id| valid_hex_16(id))
}

pub struct MaterialStore {
    pub(super) root: PathBuf,
    /// A linked article uses the same extractors in an isolated, short-lived directory.
    pub(super) preview: bool,
    pub(super) http: reqwest::Client,
    pub(super) meta: MetaStore,
    pub(super) normalizer: Arc<dyn Normalizer>,
    pub(super) settings: Arc<SettingsStore>,
    pub(super) youtube_cookies: Arc<dyn YoutubeCookieProvider>,
    pub(super) figures: FigureStore,
    pub(super) identities: Mutex<IdentityIndex>,
    pub(super) index_lock: Mutex<()>,
    pub(super) index_worker: Mutex<()>,
}

impl MaterialStore {
    pub fn new(
        root: impl Into<PathBuf>,
        http: reqwest::Client,
        meta: MetaStore,
        normalizer: Arc<dyn Normalizer>,
        settings: Arc<SettingsStore>,
    ) -> Self {
        let root_path = root.into();
        let figures = FigureStore::new(&root_path);
        Self {
            root: root_path,
            preview: false,
            http,
            meta,
            normalizer,
            settings,
            youtube_cookies: Arc::new(NoopYoutubeCookies),
            figures,
            identities: Mutex::new(IdentityIndex::default()),
            index_lock: Mutex::new(()),
            index_worker: Mutex::new(()),
        }
    }

    pub fn with_youtube_cookies(mut self, provider: Arc<dyn YoutubeCookieProvider>) -> Self {
        self.youtube_cookies = provider;
        self
    }

    pub fn normalizer(&self) -> &dyn Normalizer {
        self.normalizer.as_ref()
    }

    pub fn dir(&self) -> PathBuf {
        self.root.join("materials")
    }

    pub(super) fn pdf_path(&self, id: &str) -> PathBuf {
        self.dir().join(format!("{id}.pdf"))
    }

    pub(super) fn html_path(&self, id: &str) -> PathBuf {
        self.dir().join(format!("{id}.html"))
    }

    pub(super) fn view_content_path(&self, id: &str, view: &str) -> PathBuf {
        self.dir().join(format!("{id}.{view}.json"))
    }

    pub(super) fn view_pdf_path(&self, id: &str, view: &str) -> PathBuf {
        self.dir().join(format!("{id}.{view}.pdf"))
    }

    pub(super) fn revision_path(&self, id: &str, version: u32) -> PathBuf {
        self.dir().join(format!("{id}.rev{version}.json"))
    }

    pub(super) fn prev_snapshot_path(&self, id: &str) -> PathBuf {
        self.dir().join(format!("{id}.prev.json"))
    }

    pub(super) fn read_optional(&self, path: &Path) -> EngineResult<Option<Vec<u8>>> {
        match fs::read(path) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(EngineError::Io(e)),
        }
    }

    pub fn has(&self, id: &str) -> bool {
        valid_hex_16(id) && self.dir().join(format!("{id}.json")).is_file()
    }

    pub fn read_stored(&self, id: &str) -> EngineResult<Option<StoredRecord>> {
        if !valid_hex_16(id) {
            return Ok(None);
        }
        let Some(bytes) = self.read_optional(&self.dir().join(format!("{id}.json")))? else {
            return Ok(None);
        };
        let mut record: StoredRecord = serde_json::from_slice(&bytes)?;
        if record.id != id {
            return Err(EngineError::validation(format!(
                "Mismatched material id in {id}.json"
            )));
        }
        // Previous versions could attach a different revision as an alias.
        // Ignore it in memory without rewriting the user's original on read.
        remove_wrong_arxiv_aliases(&mut record);
        Ok(Some(record))
    }

    pub(super) fn require_stored(&self, id: &str) -> EngineResult<StoredRecord> {
        self.read_stored(id)?
            .ok_or_else(|| EngineError::not_found(format!("Material {id} is not in the library.")))
    }

    pub(crate) fn save_stored(&self, record: StoredRecord) -> EngineResult<StoredRecord> {
        if record.pdf.is_none() && !super::stored::is_artifact_media_type(&record.media_type) {
            super::model::ReaderPayload::require_body(record.reader.as_ref())?;
        }
        let stored = with_primary_view(record);
        fs::create_dir_all(self.dir())?;
        let json = serde_json::to_string(&stored)?;
        atomic_write(
            &self.dir().join(format!("{}.json", stored.id)),
            json.as_bytes(),
        )?;
        if let Ok(mut idx) = self.identities.lock() {
            idx.add(&stored);
        }
        Ok(stored)
    }

    pub(super) fn decorate(&self, record: &StoredRecord) -> EngineResult<MaterialRecord> {
        let overrides = self.meta.get(&record.id)?;
        let mut mat = effective_of(record, overrides);
        for view in &mut mat.views {
            match self.can_retry_view(record, view) {
                Ok(true) => {
                    // Keep this an in-memory hint until an explicit fetch
                    // succeeds. Opening the record must never rewrite its files.
                    view.status = "available".into();
                    mat.ready_views.retain(|id| id != &view.id);
                }
                Ok(false) => {}
                Err(error) => {
                    // A failed secondary read must not prevent the primary
                    // view from opening. get_view still returns the I/O error.
                    tracing::warn!(%error, view = %view.id, "Could not check companion view");
                }
            }
        }
        if let Some(ref mut media) = mat.media {
            media.cached_bytes = cached_media_info(&self.root, &record.id).map(|(_, _, len)| len);
        }
        Ok(mat)
    }

    pub fn get(&self, id: &str) -> EngineResult<Option<MaterialRecord>> {
        match self.read_stored(id)? {
            Some(s) => self.decorate(&s).map(Some),
            None => Ok(None),
        }
    }

    /// Retry an incomplete metadata fetch only when a connected session can improve it.
    pub async fn get_or_refresh_youtube_placeholder(
        &self,
        id: &str,
        events: &dyn EventPublisher,
    ) -> EngineResult<Option<MaterialRecord>> {
        let current = self.get(id)?;
        if let Some(ref rec) = current {
            let is_placeholder_yt = rec.reader.as_ref().is_some_and(|reader| reader.has_body())
                && self.settings.get().youtube_connected
                && rec.media.as_ref().is_some_and(|m| {
                    m.provider == "youtube"
                        && m.duration_sec.is_none()
                        && m.transcript_origin == "absent"
                });
            if is_placeholder_yt {
                let vid = rec
                    .media
                    .as_ref()
                    .and_then(|m| m.video_id.clone())
                    .or_else(|| parse_youtube_video_id(&rec.url));
                if let Some(video_id) = vid {
                    if let Ok(OpenUrlResult::Ok { material, .. }) = self
                        .open_youtube_video(&video_id, &rec.url, &rec.origin, None, None)
                        .await
                    {
                        events.library_changed();
                        return Ok(Some(*material));
                    }
                }
            }
        }
        Ok(current)
    }

    fn ensure_indexed(&self) -> EngineResult<()> {
        let mut idx = self
            .identities
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Identity"))?;
        if idx.indexed {
            return Ok(());
        }
        fs::create_dir_all(self.dir())?;
        let entries = fs::read_dir(self.dir())?;
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(id) = record_id(&name) {
                match self.read_stored(id) {
                    Ok(Some(record)) => idx.add(&record),
                    Ok(None) => continue,
                    Err(error) => tracing::warn!(%id, %error, "Skipping unreadable material"),
                }
            }
        }
        idx.indexed = true;
        Ok(())
    }

    pub(super) fn read_by_url(&self, url: &Url) -> EngineResult<Option<StoredRecord>> {
        for id in stored_ids_of(url) {
            if let Some(rec) = self.read_stored(&id)? {
                if let Some(paper) = crate::domains::feeds::parse_arxiv_paper_url(url) {
                    if !identity_keys_of(&rec).contains(&paper.identity_key()) {
                        continue;
                    }
                }
                return Ok(Some(rec));
            }
        }
        Ok(None)
    }

    pub(super) fn lookup_keys(&self, keys: &[String]) -> EngineResult<Option<StoredRecord>> {
        self.ensure_indexed()?;
        for key in keys {
            let candidates = {
                let idx = self
                    .identities
                    .lock()
                    .map_err(|_| EngineError::LockPoisoned("Identity"))?;
                idx.candidates(key)
            };
            let mut named = Vec::new();
            for id in candidates {
                if let Some(rec) = self.read_stored(&id)? {
                    if identity_keys_of(&rec).contains(key) {
                        named.push(rec);
                    }
                }
            }
            if !named.is_empty() {
                named.sort_by(|a, b| a.fetched_at.cmp(&b.fetched_at));
                return Ok(named.into_iter().next());
            }
        }
        Ok(None)
    }

    pub fn find_by_url(&self, url: &Url) -> EngineResult<Option<StoredRecord>> {
        if let Some(rec) = self.read_by_url(url)? {
            return Ok(Some(rec));
        }
        self.lookup_keys(&request_keys_of(url))
    }

    pub(super) async fn existing_result(
        &self,
        record: StoredRecord,
        item: Option<&MaterialMeta>,
        urls: &[String],
    ) -> EngineResult<OpenUrlResult> {
        if super::stored::has_empty_body(&record) {
            return Ok(OpenUrlResult::success(self.decorate(&record)?, true));
        }
        let mut named = with_aliases(record.clone(), urls);
        let mut changed = serde_json::to_string(&named).ok() != serde_json::to_string(&record).ok();
        if let Some(item_meta) = item {
            let mut merged_item = named.item_meta.clone().unwrap_or_default();
            merged_item = apply_overrides(&merged_item, Some(item_meta));
            if serde_json::to_string(&Some(&merged_item)).ok()
                != serde_json::to_string(&named.item_meta).ok()
            {
                named.item_meta = Some(merged_item.clone());
                let page_bytes = if is_html_media(&named.media_type) {
                    self.read_optional(&self.html_path(&named.id))?
                } else {
                    None
                };
                if let Ok(ext) = self
                    .normalizer
                    .extract_meta(ExtractMetaInput {
                        html_base64: page_bytes
                            .as_ref()
                            .map(|b| base64::engine::general_purpose::STANDARD.encode(b)),
                        url: named.final_url.clone(),
                        media_type: named.media_type.clone(),
                        origin: named.origin.clone(),
                        fetched_at: Some(named.fetched_at.clone()),
                        fallback_title: Some(named.title.clone()),
                        fallback_byline: named.byline.clone(),
                        fallback_published_at: named.published_at.clone(),
                        fallback_lang: named.lang.clone(),
                        item: Some(merged_item),
                    })
                    .await
                {
                    named.extracted = Some(ext.meta);
                    if page_bytes.is_some() {
                        named.canonical_url = ext.canonical_url;
                    }
                } else {
                    named.extracted = Some(fallback_extracted_for(&named));
                }
                changed = true;
            }
        }
        let saved = if changed {
            self.save_stored(named)?
        } else {
            record
        };
        Ok(OpenUrlResult::success(self.decorate(&saved)?, true))
    }

    pub fn bytes(&self, id: &str, view: Option<&str>) -> EngineResult<Option<Vec<u8>>> {
        if !valid_hex_16(id) {
            return Ok(None);
        }
        let Some(v) = view else {
            return self.read_optional(&self.pdf_path(id));
        };
        let Some(record) = self.read_stored(id)? else {
            return Ok(None);
        };
        if v == primary_view_of(&record) {
            self.read_optional(&self.pdf_path(id))
        } else {
            self.read_optional(&self.view_pdf_path(id, v))
        }
    }

    pub fn capture_bytes(&self, id: &str) -> EngineResult<Option<Vec<u8>>> {
        if !valid_hex_16(id) {
            return Ok(None);
        }
        self.read_optional(&self.html_path(id))
    }

    pub async fn capture_text(&self, id: &str) -> EngineResult<Option<String>> {
        let Some(bytes) = self.capture_bytes(id)? else {
            return Ok(None);
        };
        let html = String::from_utf8_lossy(&bytes);
        self.normalizer.capture_text(&html).await.map(Some)
    }

    pub fn delete(&self, ids: &[String]) -> EngineResult<usize> {
        if let Some(bad) = ids.iter().find(|id| !valid_hex_16(id)) {
            return Err(EngineError::validation(format!("Not a material id: {bad}")));
        }
        let _guard = self
            .index_lock
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Library index"))?;
        let mut deleted = 0;
        for id in ids {
            let record = self.read_stored(id)?;
            match fs::remove_file(self.dir().join(format!("{id}.json"))) {
                Ok(()) => deleted += 1,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
            self.forget_indexed(id);
            let max_rev = record
                .as_ref()
                .and_then(|r| r.artifact.as_ref().map(|a| a.version))
                .unwrap_or(1)
                .saturating_sub(1);
            let _ = fs::remove_file(self.pdf_path(id));
            let _ = fs::remove_file(self.html_path(id));
            let _ = fs::remove_file(self.prev_snapshot_path(id));
            let _ = fs::remove_file(self.dir().join(format!("{id}.transcript.raw.json")));
            for v in MATERIAL_VIEW_IDS {
                let _ = fs::remove_file(self.view_content_path(id, v));
                let _ = fs::remove_file(self.view_pdf_path(id, v));
            }
            for rev in 1..=max_rev {
                let _ = fs::remove_file(self.revision_path(id, rev));
            }
            let _ = self.figures.remove(id);
            let _ = remove_cached_media_files(&self.root, id);
            let _ = self.meta.remove(id);
            if let Ok(mut idx) = self.identities.lock() {
                idx.remove(id);
            }
        }
        Ok(deleted)
    }

    pub async fn image_references(&self, ids: Option<&[String]>) -> EngineResult<HashSet<String>> {
        if let Some(list) = ids {
            if let Some(bad) = list.iter().find(|id| !valid_hex_16(id)) {
                return Err(EngineError::validation(format!("Not a material id: {bad}")));
            }
        }
        fs::create_dir_all(self.dir())?;
        let names: HashSet<String> = fs::read_dir(self.dir())?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();

        let target_ids: Vec<String> = match ids {
            Some(list) => list
                .iter()
                .cloned()
                .collect::<HashSet<_>>()
                .into_iter()
                .collect(),
            None => names
                .iter()
                .filter_map(|name| record_id(name).map(str::to_owned))
                .collect(),
        };

        let mut urls = HashSet::new();
        for id in target_ids {
            let Some(record) = self.read_stored(&id)? else {
                continue;
            };
            if let Some(u) = reader_image_urls(record.reader.as_ref(), usize::MAX) {
                urls.extend(u);
            }
            for view in MATERIAL_VIEW_IDS {
                if names.contains(&format!("{id}.{view}.json")) {
                    if let Some(vc) = self.read_view_content(&id, view)? {
                        if let Some(u) = reader_image_urls(vc.reader.as_ref(), usize::MAX) {
                            urls.extend(u);
                        }
                    }
                }
            }
            if let Some(info) = artifact_info_of(&record) {
                for rev_num in 1..info.version {
                    if names.contains(&format!("{id}.rev{rev_num}.json")) {
                        if let Some(rev) = self.artifact_revision(&id, rev_num)? {
                            if let Some(reader) = rev.content.and_then(|v| v.reader) {
                                urls.extend(reader.images().iter().cloned());
                            }
                        }
                    }
                }
            }
        }
        Ok(urls)
    }

    pub fn export_bibtex(&self, ids: &[String]) -> EngineResult<String> {
        let mut found = Vec::new();
        for id in ids {
            if let Some(rec) = self.get(id)? {
                found.push(bibtex_of(&rec.meta, &rec.id));
            }
        }
        if found.is_empty() {
            return Err(EngineError::not_found(format!(
                "None of these materials is in the library: {}.",
                ids.join(", ")
            )));
        }
        Ok(found.join("\n\n"))
    }
}

impl FeedbackMaterialReader for MaterialStore {
    fn get(&self, id: &str) -> EngineResult<Option<MaterialRecord>> {
        MaterialStore::get(self, id)
    }

    fn get_view(&self, id: &str, view: &str) -> EngineResult<Option<MaterialViewContent>> {
        MaterialStore::get_view(self, id, view)
    }

    fn bytes(&self, id: &str, view: Option<&str>) -> EngineResult<Option<Vec<u8>>> {
        MaterialStore::bytes(self, id, view)
    }

    fn capture_bytes(&self, id: &str) -> EngineResult<Option<Vec<u8>>> {
        MaterialStore::capture_bytes(self, id)
    }
}
