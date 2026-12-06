use super::bibtex::bibtex_of;
use super::figures::FigureStore;
use super::identity::{
    identity_keys_of, request_keys_of, stored_ids_of, with_aliases, IdentityIndex,
};
use super::meta_store::MetaStore;
use super::model::{
    MaterialMeta, MaterialRecord, MaterialSummary, MaterialViewContent, OpenUrlResult,
    MATERIAL_VIEW_IDS,
};
use super::stored::{
    apply_overrides, artifact_info_of, effective_of, fallback_extracted_for, is_html_media,
    primary_view_of, reader_image_urls, search_fields_of, summary_of, with_primary_view,
    StoredRecord,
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
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use url::Url;

pub struct MaterialStore {
    pub(super) root: PathBuf,
    pub(super) http: reqwest::Client,
    pub(super) meta: MetaStore,
    pub(super) normalizer: Arc<dyn Normalizer>,
    pub(super) settings: Arc<SettingsStore>,
    pub(super) youtube_cookies: Arc<dyn YoutubeCookieProvider>,
    pub(super) figures: FigureStore,
    pub(super) identities: Mutex<IdentityIndex>,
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
            http,
            meta,
            normalizer,
            settings,
            youtube_cookies: Arc::new(NoopYoutubeCookies),
            figures,
            identities: Mutex::new(IdentityIndex::default()),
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
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    pub(super) fn require_stored(&self, id: &str) -> EngineResult<StoredRecord> {
        self.read_stored(id)?
            .ok_or_else(|| EngineError::not_found(format!("Material {id} is not in the library.")))
    }

    pub(crate) fn save_stored(&self, record: StoredRecord) -> EngineResult<StoredRecord> {
        let stored = with_primary_view(record);
        fs::create_dir_all(self.dir())?;
        let json = serde_json::to_string(&stored)?;
        fs::write(self.dir().join(format!("{}.json", stored.id)), json)?;
        if let Ok(mut idx) = self.identities.lock() {
            idx.add(&stored);
        }
        Ok(stored)
    }

    pub(super) fn decorate(&self, record: &StoredRecord) -> EngineResult<MaterialRecord> {
        let overrides = self.meta.get(&record.id)?;
        let mut mat = effective_of(record, overrides);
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

    /// Reads a material and transparently refreshes legacy/bot-gated YouTube placeholder records
    /// when a valid video ID or authenticated YouTube cookie session is available.
    pub async fn get_or_refresh_youtube_placeholder(
        &self,
        id: &str,
        events: &dyn EventPublisher,
    ) -> EngineResult<Option<MaterialRecord>> {
        let current = self.get(id)?;
        if let Some(ref rec) = current {
            let trimmed = rec.title.trim();
            let has_yt_cookies = self.settings.get().youtube_connected;
            let is_placeholder_yt = (trimmed.eq_ignore_ascii_case("- youtube")
                || trimmed.eq_ignore_ascii_case("youtube")
                || trimmed.starts_with("YouTube video ")
                || (has_yt_cookies
                    && rec.media.as_ref().is_some_and(|m| m.duration_sec.is_none())))
                && rec.media.as_ref().is_some_and(|m| {
                    m.provider == "youtube" && m.transcript_origin == "absent"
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
            if name.len() == 21 && name.ends_with(".json") && valid_hex_16(&name[..16]) {
                let bytes = fs::read(entry.path())?;
                let record: StoredRecord = serde_json::from_slice(&bytes)?;
                idx.add(&record);
            }
        }
        idx.indexed = true;
        Ok(())
    }

    pub(super) fn read_by_url(&self, url: &Url) -> EngineResult<Option<StoredRecord>> {
        for id in stored_ids_of(url) {
            if let Some(rec) = self.read_stored(&id)? {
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
        let mut named = with_aliases(record.clone(), urls);
        let mut changed =
            serde_json::to_string(&named).ok() != serde_json::to_string(&record).ok();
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
        let mut deleted = 0;
        for id in ids {
            let record = self.read_stored(id)?;
            if record.is_some() {
                deleted += 1;
            }
            let max_rev = record
                .as_ref()
                .and_then(|r| r.artifact.as_ref().map(|a| a.version))
                .unwrap_or(1)
                .saturating_sub(1);
            let _ = fs::remove_file(self.pdf_path(id));
            let _ = fs::remove_file(self.html_path(id));
            let _ = fs::remove_file(self.dir().join(format!("{id}.json")));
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
                .filter(|n| n.len() == 21 && n.ends_with(".json") && valid_hex_16(&n[..16]))
                .map(|n| n[..16].to_string())
                .collect(),
        };

        let mut urls = HashSet::new();
        for id in target_ids {
            let Some(record) = self.read_stored(&id)? else {
                continue;
            };
            if let Some(u) = reader_image_urls(record.reader.as_ref(), usize::MAX) {
                urls.extend(u);
            } else if let Some(md) = &record.markdown {
                if let Ok(parts) = self
                    .normalizer
                    .normalize_markdown(md, &record.final_url)
                    .await
                {
                    if let Some(u) = reader_image_urls(parts.reader.as_ref(), usize::MAX) {
                        urls.extend(u);
                    }
                }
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
                            if info.artifact_type == "markdown" {
                                if let Ok(parts) = self
                                    .normalizer
                                    .normalize_markdown(&rev.source, &record.url)
                                    .await
                                {
                                    if let Some(u) =
                                        reader_image_urls(parts.reader.as_ref(), usize::MAX)
                                    {
                                        urls.extend(u);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(urls)
    }

    pub fn list(&self) -> EngineResult<Vec<MaterialSummary>> {
        fs::create_dir_all(self.dir())?;
        let metas = self.meta.all()?;
        let mut summaries = Vec::new();
        for entry in fs::read_dir(self.dir())? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.len() == 21 && name.ends_with(".json") && valid_hex_16(&name[..16]) {
                let bytes = fs::read(entry.path())?;
                let stored: StoredRecord = serde_json::from_slice(&bytes)?;
                let ov = metas.get(&stored.id).cloned();
                summaries.push(summary_of(&effective_of(&stored, ov)));
            }
        }
        summaries.sort_by(|a, b| b.fetched_at.cmp(&a.fetched_at));
        Ok(summaries)
    }

    pub fn search(&self, query: &str) -> EngineResult<Vec<MaterialSummary>> {
        let words: Vec<String> = query
            .to_lowercase()
            .split_whitespace()
            .filter(|w| !w.is_empty())
            .take(8)
            .map(String::from)
            .collect();
        if words.is_empty() {
            return Ok(Vec::new());
        }
        fs::create_dir_all(self.dir())?;
        let metas = self.meta.all()?;
        let mut hits = Vec::new();
        for entry in fs::read_dir(self.dir())? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().to_string();
            if name.len() == 21 && name.ends_with(".json") && valid_hex_16(&name[..16]) {
                let bytes = fs::read(entry.path())?;
                let stored: StoredRecord = serde_json::from_slice(&bytes)?;
                let ov = metas.get(&stored.id).cloned();
                let record = effective_of(&stored, ov);
                let body = record
                    .plain
                    .as_deref()
                    .or(record.markdown.as_deref())
                    .unwrap_or("");
                let body_prefix: String = body.chars().take(200_000).collect();
                let haystack = format!("{}\n{body_prefix}", search_fields_of(&record)).to_lowercase();
                if words.iter().all(|w| haystack.contains(w)) {
                    hits.push(summary_of(&record));
                }
            }
        }
        hits.sort_by(|a, b| b.fetched_at.cmp(&a.fetched_at));
        Ok(hits)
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
