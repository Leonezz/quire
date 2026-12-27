use super::identity::{identity_keys_of, stored_arxiv};
use super::model::{MaterialRecord, MaterialViewContent, OpenUrlResult};
use super::store::{atomic_write, MaterialStore};
use super::stored::{is_unreadable_page, primary_view_of, upsert_view, views_of, StoredRecord};
use crate::domains::feeds::{is_audio_stream_url, parse_apple_podcast_url};
use crate::domains::youtube::parse_youtube_video_id;
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::random_hex_16;
use crate::infra::net::assert_public_http_url;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderLink {
    pub material: MaterialRecord,
    /// Absent for a match in the library, including a match discovered after a redirect.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_id: Option<String>,
}

impl ReaderLink {
    fn saved(library: &MaterialStore, record: &StoredRecord) -> EngineResult<Self> {
        Ok(Self {
            material: library.decorate(record)?,
            preview_id: None,
        })
    }
}

// The renderer releases a preview when its history entry is discarded. Also bound
// abandoned sessions (e.g. the webview was reloaded without running its cleanup).
const MAX_PREVIEWS: usize = 32;

#[derive(Default)]
pub struct ReaderPreviews(Mutex<VecDeque<Arc<Preview>>>);

struct Preview {
    token: String,
    id: String,
    store: MaterialStore,
    _dir: TempDir,
    // A save must include a companion view already being downloaded.
    write: tokio::sync::Mutex<()>,
}

fn existing(library: &MaterialStore, record: &StoredRecord) -> EngineResult<Option<StoredRecord>> {
    if let Some(paper) = stored_arxiv(record) {
        return library.lookup_keys(&[paper.identity_key()]);
    }
    if let Some(found) = library.read_stored(&record.id)? {
        return Ok(Some(found));
    }
    let mut keys = identity_keys_of(record);
    if let Some(can) = &record.canonical_url {
        keys.push(format!("url:{can}"));
    }
    for url in [&record.url, &record.final_url] {
        if let Ok(url) = url::Url::parse(url) {
            keys.extend(super::request_keys_of(&url));
        }
    }
    library.lookup_keys(&keys)
}

impl ReaderPreviews {
    pub async fn open(&self, library: &MaterialStore, raw: &str) -> EngineResult<ReaderLink> {
        let mut url =
            assert_public_http_url(raw).map_err(|e| EngineError::coded(e.code, e.message))?;
        url.set_fragment(None);
        if let Some(found) = library.find_by_url(&url)? {
            return ReaderLink::saved(library, &found);
        }
        if parse_youtube_video_id(url.as_str()).is_some()
            || parse_apple_podcast_url(url.as_str()).is_some()
            || is_audio_stream_url(&url)
        {
            return Err(EngineError::validation("This link opens a media player."));
        }
        // Reuse the full web, paper and PDF pipeline, but keep every file (including
        // captures and alternate views) outside the user's library and search index.
        let dir = tempfile::Builder::new().prefix("quire-reader-").tempdir()?;
        let mut store = MaterialStore::new(
            dir.path(),
            library.http.clone(),
            library.meta.clone(),
            library.normalizer.clone(),
            library.settings.clone(),
        );
        store.preview = true;
        let material = match store.open_url(url.as_str(), "web", None).await {
            OpenUrlResult::Ok { material, .. } => *material,
            OpenUrlResult::Err { code, message, .. } => {
                return Err(EngineError::coded(code, message))
            }
        };
        self.keep(library, dir, store, material)
    }

    fn keep(
        &self,
        library: &MaterialStore,
        dir: TempDir,
        store: MaterialStore,
        material: MaterialRecord,
    ) -> EngineResult<ReaderLink> {
        let record = store.require_stored(&material.id)?;
        if let Some(found) = existing(library, &record)? {
            return ReaderLink::saved(library, &found);
        }
        if record.pdf.is_none() && is_unreadable_page(&record) {
            return Err(EngineError::validation(
                "No readable article was found on this page.",
            ));
        }
        let token = random_hex_16();
        let preview = Preview {
            token: token.clone(),
            id: material.id.clone(),
            store,
            _dir: dir,
            write: Default::default(),
        };
        let mut previews = self
            .0
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Previews"))?;
        if previews.len() >= MAX_PREVIEWS {
            previews.pop_front();
        }
        previews.push_back(Arc::new(preview));
        Ok(ReaderLink {
            material,
            preview_id: Some(token),
        })
    }

    fn get(&self, token: &str, id: &str) -> EngineResult<Arc<Preview>> {
        self.0
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Previews"))?
            .iter()
            .find(|p| p.token == token && p.id == id)
            .cloned()
            .ok_or_else(|| EngineError::not_found("This preview has expired. Open the link again."))
    }

    pub fn discard(&self, token: &str) {
        if let Ok(mut previews) = self.0.lock() {
            previews.retain(|p| p.token != token);
        }
    }

    pub fn clear(&self) {
        if let Ok(mut previews) = self.0.lock() {
            previews.clear();
        }
    }

    pub fn bytes(
        &self,
        token: &str,
        id: &str,
        view: Option<&str>,
    ) -> EngineResult<Option<Vec<u8>>> {
        self.get(token, id)?.store.bytes(id, view)
    }

    pub fn view(
        &self,
        token: &str,
        id: &str,
        view: &str,
    ) -> EngineResult<Option<MaterialViewContent>> {
        self.get(token, id)?.store.get_view(id, view)
    }

    pub fn bibtex(&self, token: &str, id: &str) -> EngineResult<String> {
        let preview = self.get(token, id)?;
        preview
            .store
            .export_bibtex(std::slice::from_ref(&preview.id))
    }

    pub async fn fetch_view(
        &self,
        token: &str,
        id: &str,
        view: &str,
    ) -> EngineResult<OpenUrlResult> {
        let preview = self.get(token, id)?;
        let _guard = preview.write.lock().await;
        Ok(preview.store.fetch_view(id, view).await)
    }

    pub async fn save(
        &self,
        library: &MaterialStore,
        token: &str,
        id: &str,
    ) -> EngineResult<MaterialRecord> {
        let preview = self.get(token, id)?;
        let _guard = preview.write.lock().await;
        preview.promote(library)
    }
}

impl Preview {
    /// Only accept native-owned data. Publish the record last, after its exact
    /// bytes and ready views, so the first annotation targets the text the user saw.
    fn promote(&self, library: &MaterialStore) -> EngineResult<MaterialRecord> {
        let source = self.store.require_stored(&self.id)?;
        let _guard = library
            .index_lock
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Index"))?;
        let found = existing(library, &source)?;
        let is_new = found.is_none();
        let mut target = found.unwrap_or_else(|| source.clone());
        fs::create_dir_all(library.dir())?;
        if is_new {
            if source.pdf.is_some() {
                let bytes = fs::read(self.store.pdf_path(&source.id))?;
                atomic_write(&library.pdf_path(&target.id), &bytes)?;
            }
            if source.capture.is_some() && library.settings.get().keep_capture {
                let bytes = fs::read(self.store.html_path(&source.id))?;
                atomic_write(&library.html_path(&target.id), &bytes)?;
            } else {
                target.capture = None;
            }
        }
        // A separate import may have finished since the link was opened. Preserve
        // its metadata and existing views, adding only missing ready versions.
        let mut views = views_of(&target);
        let mut changed = is_new;
        for view in views_of(&source) {
            if view.status != "ready"
                || view.id == primary_view_of(&target)
                || (!is_new && views.iter().any(|v| v.id == view.id && v.status == "ready"))
            {
                continue;
            }
            let content = self
                .store
                .get_view(&source.id, &view.id)?
                .ok_or_else(|| EngineError::not_found("The preview is missing a view."))?;
            let bytes = self.store.bytes(&source.id, Some(&view.id))?;
            if content.pdf.is_some() && bytes.is_none() {
                return Err(EngineError::not_found("The preview is missing its PDF."));
            }
            library.write_view_content(&target.id, &content, bytes.as_deref())?;
            views = upsert_view(&views, view);
            changed = true;
        }
        if changed {
            target.views = Some(views);
            target = library.save_stored(target)?;
        }
        library.decorate(&target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::db::Db;
    use crate::materials::{primary_content_of, MetaStore};
    use crate::normalizer::RpcNormalizerBridge;
    use crate::settings::{SecretEncryptor, SettingsStore};

    struct NoSecrets;
    impl SecretEncryptor for NoSecrets {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> EngineResult<String> {
            unreachable!()
        }
        fn decrypt(&self, _: &str) -> EngineResult<String> {
            unreachable!()
        }
    }

    fn fixture() -> (TempDir, MaterialStore) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let settings = SettingsStore::open(
            root.join("settings.json"),
            root.display().to_string(),
            root.to_str().unwrap(),
            Arc::new(NoSecrets),
        )
        .unwrap();
        let store = MaterialStore::new(
            root,
            Default::default(),
            MetaStore::new(Arc::new(Db::open_in_memory().unwrap())),
            Arc::new(RpcNormalizerBridge::new()),
            Arc::new(settings),
        );
        (dir, store)
    }

    const ID: &str = "0123456789abcdef";
    fn article() -> StoredRecord {
        serde_json::from_value(serde_json::json!({
            "id": ID, "url":"https://example.org/article", "finalUrl":"https://example.org/post",
            "aliases":["https://example.org/alias"], "canonicalUrl":"https://example.org/canonical",
            "fetchedAt":"2026-12-10", "title":"A title", "origin":"web", "readingMinutes":1,
            "mediaType":"text/html", "plain":"The paragraph I highlighted.",
            "reader": crate::materials::model::ReaderPayload::test_text("The paragraph I highlighted.")
        }))
        .unwrap()
    }

    fn arxiv_article(path: &str, version: Option<u32>) -> StoredRecord {
        let mut paper = article();
        paper.url = format!("https://arxiv.org/{path}");
        paper.final_url = paper.url.clone();
        paper.id = crate::materials::material_id_of(&url::Url::parse(&paper.url).unwrap());
        paper.arxiv_version = version;
        paper.aliases = None;
        paper.canonical_url = Some("https://arxiv.org/abs/1706.03762".into());
        paper.extracted = Some(crate::materials::model::MaterialMeta {
            arxiv_id: Some("1706.03762".into()),
            doi: Some("10.48550/arXiv.1706.03762".into()),
            ..Default::default()
        });
        paper
    }

    #[tokio::test]
    async fn arxiv_downloads_with_the_same_doi_and_canonical_survive_reopening_offline() {
        use crate::materials::model::{ContentNormalizationQuality, ReaderPayload};
        use crate::normalizer::{BridgeReply, BridgeRequest, NormalizerTransport};
        use base64::Engine;
        use serde_json::json;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        // Supply only the worker boundary. Both revisions go through HTTP,
        // redirect handling, deduplication, capture storage and a cold restart.
        struct PaperWorker(std::sync::Weak<RpcNormalizerBridge>);
        impl NormalizerTransport for PaperWorker {
            fn dispatch(&self, request: BridgeRequest) -> EngineResult<()> {
                assert_eq!(request.op, "normalizeHtml");
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(request.payload["bytesBase64"].as_str().unwrap())
                    .unwrap();
                let body = String::from_utf8(bytes).unwrap();
                self.0.upgrade().unwrap().complete(BridgeReply {
                    request_id: request.request_id,
                    ok: true,
                    result: Some(json!({
                        "title":"Attention", "plain":body, "reader":ReaderPayload::test_text(&body),
                        "quality":ContentNormalizationQuality::default(), "problems":[], "readingMinutes":1,
                        "canonicalUrl":"https://arxiv.org/abs/1706.03762",
                        "extracted":{"arxivId":"1706.03762", "doi":"10.48550/arXiv.1706.03762"},
                    })),
                    error: None,
                });
                Ok(())
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://arxiv.org:{}", addr.port());
        let server = tokio::spawn(async move {
            for (suffix, version) in [("", 7), ("v1", 1)] {
                let html = format!("<p>arXiv:1706.03762v{version}</p>");
                for response in [
                    format!("302 Found\r\nLocation: /html/1706.03762{suffix}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"),
                    format!("200 OK\r\nContent-Type: text/html\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{html}", html.len()),
                ] {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let mut headers = BufReader::new(&mut stream).lines();
                    while let Some(line) = headers.next_line().await.unwrap() {
                        if line.is_empty() { break; }
                    }
                    stream.write_all(format!("HTTP/1.1 {response}").as_bytes()).await.unwrap();
                }
            }
        });
        let (_dir, mut library) = fixture();
        library.http = reqwest::Client::builder()
            .no_proxy()
            .resolve("arxiv.org", addr)
            .timeout(std::time::Duration::from_secs(3))
            .build()
            .unwrap();
        let bridge = Arc::new(RpcNormalizerBridge::new());
        bridge.bind_transport(Arc::new(PaperWorker(Arc::downgrade(&bridge))));
        library.normalizer = bridge;
        for version in [7, 1] {
            let entry = format!("{base}/redirect/{version}");
            let result = library.open_url(&entry, "web", None).await;
            let OpenUrlResult::Ok {
                material,
                existing: None,
                ..
            } = result
            else {
                panic!("expected a separate download for v{version}: {result:?}");
            };
            assert_eq!(material.arxiv_version, Some(version));
        }
        server.await.unwrap();
        let cold = MaterialStore::new(
            library.root,
            library.http,
            library.meta,
            Arc::new(RpcNormalizerBridge::new()),
            library.settings,
        );
        for (suffix, version) in [("", 7), ("v1", 1), ("v7", 7)] {
            let url = format!("https://arxiv.org/abs/1706.03762{suffix}");
            let OpenUrlResult::Ok {
                material,
                existing: Some(true),
                ..
            } = cold.open_url(&url, "web", None).await
            else {
                panic!("expected an offline hit for {url}");
            };
            let html = format!("<p>arXiv:1706.03762v{version}</p>");
            assert_eq!(material.plain.as_deref(), Some(html.as_str()));
            assert_eq!(
                cold.capture_bytes(&material.id).unwrap().unwrap(),
                html.as_bytes()
            );
        }
    }

    #[tokio::test]
    async fn arxiv_revisions_stay_distinct_through_cached_opens_and_preview_promotion() {
        let (_dir, library) = fixture();
        let mut latest = arxiv_article("html/1706.03762", Some(7));
        // Old clients recorded mismatched requests as aliases of the first saved revision.
        latest.aliases = Some(vec![
            "https://arxiv.org/html/1706.03762v1".into(),
            "https://arxiv.org/abs/1706.03762v1".into(),
        ]);
        let latest = library.save_stored(latest).unwrap();
        let first = arxiv_article("html/1706.03762v1", Some(1));
        let first_url = url::Url::parse(&first.url).unwrap();
        assert!(library.find_by_url(&first_url).unwrap().is_none());
        assert!(existing(&library, &first).unwrap().is_none());

        let (dir, store) = fixture();
        let first = store.save_stored(first).unwrap();
        let previews = ReaderPreviews::default();
        let preview = previews
            .keep(&library, dir, store, library.decorate(&first).unwrap())
            .unwrap();
        let saved = previews
            .save(&library, &preview.preview_id.unwrap(), &first.id)
            .await
            .unwrap();
        assert_eq!(saved.id, first.id);
        assert_ne!(saved.id, latest.id);

        // The same lookup must survive a cold rebuild of the on-disk index.
        *library.identities.lock().unwrap() = Default::default();
        for (url, expected) in [
            ("https://arxiv.org/abs/1706.03762v1", &first),
            ("https://ar5iv.labs.arxiv.org/html/1706.03762v1#S1", &first),
            ("https://export.arxiv.org/pdf/1706.03762v1.pdf", &first),
            ("https://arxiv.org/abs/1706.03762", &latest),
            ("https://arxiv.org/pdf/1706.03762v7", &latest),
        ] {
            let link = previews.open(&library, url).await.unwrap();
            assert!(link.preview_id.is_none());
            assert_eq!(link.material.id, expected.id);
            let OpenUrlResult::Ok {
                material, existing, ..
            } = library.open_url(url, "web", None).await
            else {
                panic!("expected an offline cache hit for {url}");
            };
            assert_eq!(existing, Some(true));
            assert_eq!(material.id, expected.id);
            assert_eq!(material.arxiv_version, expected.arxiv_version);
        }
        let saved = library.get(&latest.id).unwrap().unwrap();
        assert!(!saved
            .aliases
            .unwrap_or_default()
            .iter()
            .any(|url| url.ends_with("v1")));
    }

    #[test]
    fn pinned_arxiv_source_cannot_claim_latest_or_another_revision_via_metadata() {
        let (_dir, library) = fixture();
        // An older record can have its only reliable version in the source URL.
        let mut first = arxiv_article("pdf/1706.03762v1.pdf", None);
        first.aliases = Some(vec!["https://arxiv.org/abs/1706.03762".into()]);
        library.save_stored(first.clone()).unwrap();
        let material = library.get(&first.id).unwrap().unwrap();
        assert_eq!(material.arxiv_version, Some(1));
        assert!(material.aliases.is_none());
        for paper in [
            arxiv_article("html/1706.03762", None),
            arxiv_article("html/1706.03762v7", Some(7)),
        ] {
            assert!(library
                .find_by_url(&url::Url::parse(&paper.url).unwrap())
                .unwrap()
                .is_none());
            assert!(existing(&library, &paper).unwrap().is_none());
        }
        let same = arxiv_article("html/1706.03762v1", Some(1));
        assert_eq!(existing(&library, &same).unwrap().unwrap().id, first.id);
    }

    #[tokio::test]
    async fn artifact_history_keeps_the_document_and_its_image_dependencies_offline() {
        use crate::materials::model::{ArtifactInfo, ReaderPayload};
        use crate::materials::stored::ArtifactRevision;
        use serde_json::json;

        let (_dir, library) = fixture();
        let mut record = article();
        record.origin = "agent".into();
        record.media_type = "text/markdown".into();
        record.artifact = Some(ArtifactInfo {
            artifact_type: "markdown".into(),
            language: None,
            version: 2,
            updated_at: record.fetched_at.clone(),
        });
        record.artifact_source = record.plain.clone();
        record.markdown = record.plain.clone();
        library.save_stored(record.clone()).unwrap();

        let mut previous = primary_content_of(&record);
        let mut doc = ReaderPayload::test_document("Original photo");
        doc["sources"][0]["kind"] = json!("markdown");
        doc["body"][0]["body"].as_array_mut().unwrap().push(json!({
            "id":"image","func":"image","role":"photo","source":"photo"
        }));
        let url = "https://example.org/first.png";
        doc["resources"] = json!([{"id":"photo","kind":"image","variants":[
            {"id":"png","mime":"image/png","locator":{"kind":"remote","url":url}}
        ]}]);
        previous.reader = Some(ReaderPayload::test_from_doc(doc));
        previous.plain = Some("Original photo".into());
        previous.markdown = Some(format!("Original photo ![]({url})"));
        let revision = ArtifactRevision {
            version: 1,
            updated_at: record.fetched_at.clone(),
            title: record.title.clone(),
            source: previous.markdown.clone().unwrap(),
            content: Some(previous.clone()),
        };
        atomic_write(
            &library.revision_path(ID, 1),
            &serde_json::to_vec(&revision).unwrap(),
        )
        .unwrap();

        let history = library
            .artifact_version_content(ID, 1)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(history.reader, previous.reader);
        assert_eq!(history.markdown, previous.markdown);
        assert_eq!(
            library.image_references(None).await.unwrap(),
            [url.to_owned()].into_iter().collect()
        );

        // A history entry is user-authored source plus an optional cache.
        // Neither a cache miss nor an obsolete envelope may orphan that source.
        let mut wire = serde_json::to_value(&revision).unwrap();
        wire["content"]["reader"]["schema"] = json!("other");
        let path = library.revision_path(ID, 1);
        for _ in 0..2 {
            let before = serde_json::to_vec(&wire).unwrap();
            atomic_write(&path, &before).unwrap();
            let (_, _, source, title) = library.artifact_at(ID, Some(1)).unwrap().unwrap();
            assert_eq!(source, revision.source);
            assert_eq!(title, revision.title);
            assert!(library
                .artifact_version_content(ID, 1)
                .await
                .unwrap()
                .is_none());
            assert_eq!(fs::read(&path).unwrap(), before);
            wire.as_object_mut().unwrap().remove("content");
        }
        // The fixture's normalizer is deliberately unavailable. An unsuccessful
        // restore must not create a new history entry.
        assert!(library.restore_artifact(ID, 1).await.is_err());
        assert!(!library.revision_path(ID, 2).exists());

        // A missing document may not replace a good record, even if title,
        // artifact source and both projections still exist.
        let current = record.reader.take();
        assert!(library.save_stored(record).is_err());
        assert_eq!(library.read_stored(ID).unwrap().unwrap().reader, current);
    }

    #[tokio::test]
    async fn a_source_only_artifact_revision_can_be_explicitly_restored() {
        let (_dir, library) = fixture();
        let mut current = article();
        current.origin = "agent".into();
        current.media_type = crate::materials::artifact_media_type("html")
            .unwrap()
            .into();
        current.artifact = Some(crate::materials::model::ArtifactInfo {
            artifact_type: "html".into(),
            language: None,
            version: 2,
            updated_at: current.fetched_at.clone(),
        });
        current.reader = None;
        current.artifact_source = Some("<p>Newer source</p>".into());
        library.save_stored(current).unwrap();
        let version = serde_json::json!({
            "version": 1, "updatedAt": "2026-11-12", "title": "Original title",
            "source": "<p>Original source</p>"
        });
        atomic_write(
            &library.revision_path(ID, 1),
            &serde_json::to_vec(&version).unwrap(),
        )
        .unwrap();

        assert!(library
            .artifact_version_content(ID, 1)
            .await
            .unwrap()
            .is_none());
        let restored = library.restore_artifact(ID, 1).await.unwrap();
        assert_eq!(restored.artifact.unwrap().version, 3);
        assert_eq!(
            restored.artifact_source.as_deref(),
            Some("<p>Original source</p>")
        );
        assert_eq!(restored.plain.as_deref(), Some("Original source"));
        let (_, _, source, _) = library.artifact_at(ID, Some(2)).unwrap().unwrap();
        assert_eq!(source, "<p>Newer source</p>");
    }

    #[tokio::test]
    async fn stale_web_companion_rebuilds_from_its_capture_only_on_request() {
        use crate::materials::model::{ContentNormalizationQuality, ReaderPayload};
        use crate::normalizer::{BridgeReply, BridgeRequest, NormalizerTransport};
        use base64::Engine;
        use serde_json::json;

        const HTML: &[u8] = b"<p>Archived article</p>";
        struct CaptureWorker(std::sync::Weak<RpcNormalizerBridge>);
        impl NormalizerTransport for CaptureWorker {
            fn dispatch(&self, request: BridgeRequest) -> EngineResult<()> {
                assert_eq!(request.op, "normalizeHtml");
                assert_eq!(request.payload["sourceId"], ID);
                assert_eq!(
                    request.payload["bytesBase64"],
                    base64::engine::general_purpose::STANDARD.encode(HTML)
                );
                self.0.upgrade().unwrap().complete(BridgeReply {
                    request_id: request.request_id,
                    ok: true,
                    result: Some(json!({
                        "title":"Archived article", "plain":"Archived article",
                        "reader":ReaderPayload::test_text("Archived article"),
                        "quality":ContentNormalizationQuality::default(),
                        "problems":[], "extracted":{}, "readingMinutes":1
                    })),
                    error: None,
                });
                Ok(())
            }
        }

        let (_dir, mut library) = fixture();
        let mut record = article();
        let web = views_of(&record).remove(0);
        let old = primary_content_of(&record);
        record.media_type = "text/markdown".into();
        record.markdown = record.plain.clone();
        let mut views = views_of(&record);
        views.push(web.clone());
        record.views = Some(views);
        let saved = library.save_stored(record).unwrap();
        let file = library.dir().join(format!("{ID}.json"));
        let before = fs::read(&file).unwrap();
        let path = library.view_content_path(ID, "web");
        let mut cache = serde_json::to_value(old).unwrap();
        cache["reader"]["schema"] = json!("other");
        let stale = serde_json::to_vec(&cache).unwrap();
        atomic_write(&path, &stale).unwrap();
        atomic_write(&library.html_path(ID), HTML).unwrap();
        let mut unavailable = web;
        unavailable.url = "file:///missing".into();
        assert!(!library.can_retry_view(&saved, &unavailable).unwrap());
        let opened = library.get(ID).unwrap().unwrap();
        assert_eq!(opened.ready_views, ["markdown"]);
        assert_eq!(
            opened.views.iter().find(|v| v.id == "web").unwrap().status,
            "available"
        );
        assert!(library
            .get_view(ID, "web")
            .unwrap()
            .unwrap()
            .reader
            .is_none());
        assert!(library.set_primary_view(ID, "web").is_err());
        // Simulate an unavailable worker and make sure neither view changed.
        let failure = library.fetch_view(ID, "web").await;
        assert!(matches!(failure, OpenUrlResult::Err { code, .. } if code == "NORMALIZE_FAILED"));
        assert_eq!(fs::read(&file).unwrap(), before);
        assert_eq!(fs::read(&path).unwrap(), stale);

        let worker = Arc::new(RpcNormalizerBridge::new());
        worker.bind_transport(Arc::new(CaptureWorker(Arc::downgrade(&worker))));
        library.normalizer = worker;
        let OpenUrlResult::Ok { material, .. } = library.fetch_view(ID, "web").await else {
            panic!("the archived companion should be readable again");
        };
        assert_eq!(material.ready_views, ["markdown", "web"]);
        assert_eq!(material.reader, opened.reader);
        let rebuilt = library.get_view(ID, "web").unwrap().unwrap();
        assert_eq!(
            rebuilt.reader,
            Some(ReaderPayload::test_text("Archived article"))
        );
        assert_eq!(library.capture_bytes(ID).unwrap().unwrap(), HTML);
    }

    #[tokio::test]
    async fn reopening_a_url_cannot_replace_an_archived_source_with_a_stale_reader() {
        let (_dir, library) = fixture();
        library.save_stored(article()).unwrap();
        let path = library.dir().join(format!("{ID}.json"));
        let mut wire: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        wire["reader"]["schema"] = serde_json::json!("other");
        let before = serde_json::to_vec(&wire).unwrap();
        atomic_write(&path, &before).unwrap();
        let bytes = b"<p>My archived copy</p>";
        atomic_write(&library.html_path(ID), bytes).unwrap();

        let result = library
            .open_url("https://example.org/alias", "feed", None)
            .await;
        let OpenUrlResult::Ok {
            material, existing, ..
        } = result
        else {
            panic!("expected the stored copy");
        };
        assert_eq!(existing, Some(true));
        assert_eq!(material.id, ID);
        assert!(material.reader.is_none());
        assert_eq!(fs::read(path).unwrap(), before);
        assert_eq!(library.capture_bytes(ID).unwrap().unwrap(), bytes);
    }

    #[tokio::test]
    async fn links_resolve_offline_without_editing_or_importing() {
        let (_dir, library) = fixture();
        let previews = ReaderPreviews::default();
        library.save_stored(article()).unwrap();
        let file = library.dir().join(format!("{ID}.json"));
        let before = fs::read(&file).unwrap();
        for path in ["article", "alias#note", "canonical", "post?utm_source=test"] {
            let link = previews
                .open(&library, &format!("https://example.org/{path}"))
                .await
                .unwrap();
            assert!(link.preview_id.is_none());
            assert_eq!(link.material.id, ID);
        }
        for bad in [
            "file:///etc",
            "https://127.0.0.1/",
            "https://example.org/track.mp3",
        ] {
            assert!(previews.open(&library, bad).await.is_err());
        }
        assert_eq!(fs::read(file).unwrap(), before);
        assert!(previews.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn temporary_views_are_isolated_then_saved_verbatim_and_released() {
        let (_dir, library) = fixture();
        let (temp, store) = fixture();
        let root = temp.path().to_owned();
        let previews = ReaderPreviews::default();
        let mut record = store.save_stored(article()).unwrap();
        let mut content = primary_content_of(&record);
        content.view = "pdf".into();
        content.reader = None;
        content.media_type = "application/pdf".into();
        content.pdf = Some(
            serde_json::from_value(serde_json::json!({
                "pages": 1, "byteLength": 4, "textLayer": "present"
            }))
            .unwrap(),
        );
        store
            .write_view_content(ID, &content, Some(b"%PDF"))
            .unwrap();
        let mut views = views_of(&record);
        let mut pdf = views[0].clone();
        pdf.id = "pdf".into();
        pdf.media_type = content.media_type.clone();
        pdf.pdf = content.pdf.clone();
        views.push(pdf);
        record.views = Some(views);
        let saved = store.save_stored(record).unwrap();
        let material = store.decorate(&saved).unwrap();
        let token = previews
            .keep(&library, temp, store, material)
            .unwrap()
            .preview_id
            .unwrap();
        assert!(!library.has(ID));
        assert!(library.bytes(ID, Some("pdf")).unwrap().is_none());
        assert!(previews.view(&token, "ffffffffffffffff", "pdf").is_err());
        assert_eq!(
            previews.bytes(&token, ID, Some("pdf")).unwrap().unwrap(),
            b"%PDF"
        );
        let promoted = previews.save(&library, &token, ID).await.unwrap();
        assert!(promoted.ready_views.contains(&"pdf".into()));
        assert_eq!(promoted.plain, article().plain);
        assert_eq!(previews.save(&library, &token, ID).await.unwrap().id, ID);
        previews.discard(&token);
        assert!(!root.exists());
        assert!(previews.save(&library, &token, ID).await.is_err());
        assert_eq!(library.bytes(ID, Some("pdf")).unwrap().unwrap(), b"%PDF");
        assert!(library.get_view(ID, "pdf").unwrap().unwrap().pdf.is_some());
    }

    #[tokio::test]
    async fn saves_recheck_identity_and_preserve_a_concurrent_import() {
        let (_dir, library) = fixture();
        let (temp, store) = fixture();
        let previews = ReaderPreviews::default();
        let saved = store.save_stored(article()).unwrap();
        let material = store.decorate(&saved).unwrap();
        let token = previews
            .keep(&library, temp, store, material)
            .unwrap()
            .preview_id
            .unwrap();
        let mut concurrent = article();
        concurrent.id = "abcdefffffff1234".into();
        concurrent.title = "Already saved".into();
        library.save_stored(concurrent.clone()).unwrap();
        let promoted = previews.save(&library, &token, ID).await.unwrap();
        assert_eq!(promoted.id, concurrent.id);
        assert_eq!(promoted.title, concurrent.title);
        assert!(!library.has(ID));
    }
}
