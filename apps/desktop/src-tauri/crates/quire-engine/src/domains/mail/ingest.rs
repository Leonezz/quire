//! Filing pulled newsletter messages into SQLite (`sources`, `items`, `mail_messages`)
//! and archiving each raw RFC 822 message as `<data>/mail/<id>.eml.gz`.

use super::archive::save_raw_eml_gz;
use super::normalize::normalize_parsed_mail;
use super::parse::{
    clean_subject, domain_of, find_best_web_version, parse_mail, source_locator, EMAIL_KIND,
};
use super::store::{MailMessageStore, NewMailMessage};
use crate::domains::feeds::model::{ItemInput, ItemSignals, SourceRecord};
use crate::domains::feeds::{item_id_for, ItemStore, SourceHealthUpdate, SourceStore};
use crate::domains::materials::model::{Creator, MaterialMeta};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::Db;
use crate::infra::time::now_iso;
use crate::normalizer::Normalizer;
use base64::Engine;
use regex::Regex;
use serde::Deserialize;
use std::path::Path;
use std::sync::LazyLock;

fn is_opaque_list_name(name: &str) -> bool {
    static SUFFIX_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\s*(?:mc\s*)?list$").unwrap());
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return true;
    }
    let stripped = SUFFIX_RE.replace(trimmed, "");
    let stripped = stripped.trim();
    stripped.len() >= 12 && stripped.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireSender {
    pub id: String,
    pub key: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireMessage {
    pub seq: u64,
    pub id: String,
    pub received_at: String,
    pub to: String,
    #[serde(default)]
    pub plus_tag: Option<String>,
    pub sender: WireSender,
    pub from: String,
    pub subject: String,
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub auth: serde_json::Value,
    #[serde(default)]
    pub flags: Vec<String>,
    pub raw: String,
}

pub struct MailIngest<'a> {
    pub normalizer: &'a dyn Normalizer,
    pub sources: &'a SourceStore,
    pub items: &'a ItemStore,
    pub db: &'a Db,
    pub data_dir: &'a Path,
}

impl MailIngest<'_> {
    fn source_for(&self, sender: &WireSender, display_name: &str) -> EngineResult<SourceRecord> {
        let locator = source_locator(&sender.key);
        if let Some(existing) = self.sources.by_locator(&locator)? {
            return Ok(existing);
        }
        self.sources.add(EMAIL_KIND, &locator, display_name, None)
    }

    /// Files one message. Returns true when a new Inbox item was created.
    pub async fn ingest(&self, m: &WireMessage) -> EngineResult<bool> {
        if MailMessageStore::exists_on(self.db, &m.id)? {
            return Ok(false);
        }
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&m.raw)
            .map_err(|e| EngineError::validation(format!("bad base64: {e}")))?;
        let parsed = parse_mail(&raw);
        let display_name = if is_opaque_list_name(&m.sender.display_name) {
            parsed
                .from_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&m.sender.display_name)
                .to_string()
        } else {
            m.sender.display_name.clone()
        };
        let source = self.source_for(&m.sender, &display_name)?;
        let external_id = m
            .message_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| m.id.clone());
        let item_id = item_id_for(&source.id, &external_id);
        let publication = display_name.clone();
        let title = clean_subject(&m.subject, &publication);
        let initial_web = find_best_web_version(parsed.html.as_deref(), parsed.text.as_deref());
        let fallback_url = format!("quire-mail://{}/{}", domain_of(&m.from), m.id);
        let base_url = initial_web.as_deref().unwrap_or(&fallback_url);

        let domains = super::archive::email_recipe_domains(
            Some(parsed.from_address.as_deref().unwrap_or(&m.from)),
            initial_web.as_deref(),
        );
        let learned_rows = super::archive::email_recipe_rows(self.db, &domains);
        let learned_vals = (!learned_rows.is_empty())
            .then(|| learned_rows.iter().map(|r| r.recipe.clone()).collect());
        let mut issue = normalize_parsed_mail(
            self.normalizer,
            &item_id,
            &parsed,
            &title,
            base_url,
            learned_vals,
        )
        .await;
        super::archive::record_email_recipe_outcome(
            self.db,
            &domains,
            &learned_rows,
            issue.extraction.as_mut(),
        );
        let web = issue.web_url.or(initial_web);
        let url = web.clone().unwrap_or(fallback_url);
        let title = issue.title.unwrap_or(title);
        let published_at = parsed.date.clone().unwrap_or_else(|| m.received_at.clone());
        let author = parsed.from_name.clone().filter(|n| n != &publication);

        let meta = MaterialMeta {
            kind: Some("newsletter".into()),
            title: Some(title.clone()),
            creators: author.as_ref().map(|name| {
                vec![Creator {
                    role: "author".into(),
                    name: name.clone(),
                    given: None,
                    family: None,
                }]
            }),
            publication: Some(publication),
            date: Some(published_at.clone()),
            url: web,
            ..Default::default()
        };

        let input = ItemInput {
            external_id: external_id.clone(),
            title,
            link: url,
            published_at,
            gist: issue.gist,
            reading_minutes: issue.reading_minutes,
            signals: ItemSignals {
                lang: issue.lang,
                extraction: issue.extraction,
                ..Default::default()
            },
            summary_only: false,
            content: Some(issue.content),
            meta: Some(meta),
        };
        let raw_path = save_raw_eml_gz(self.data_dir, &m.id, &raw)?;
        let auth_json = m.auth.to_string();
        let flags_json = serde_json::to_string(&m.flags)?;
        let added = self.items.db().transaction(|conn| {
            let added = ItemStore::upsert_on(
                conn,
                &source.id,
                &source.title,
                EMAIL_KIND,
                &[input],
                source.paused_at.is_some(),
            )?;
            MailMessageStore::insert_on(
                conn,
                &NewMailMessage {
                    server_id: &m.id,
                    seq: m.seq as i64,
                    source_id: &source.id,
                    item_id: &item_id,
                    message_id: m.message_id.as_deref(),
                    received_at: &m.received_at,
                    raw_path: &raw_path,
                    auth: &auth_json,
                    flags: &flags_json,
                },
            )?;
            Ok(added)
        })?;

        let now = now_iso();
        if let Err(error) = self.sources.update_health(
            &source.id,
            SourceHealthUpdate {
                last_sync_at: &now,
                last_success_at: Some(&now),
                last_error: None,
                failure_count: 0,
                title: Some(&display_name),
                site_url: None,
            },
        ) {
            tracing::warn!(target: "quire::mail", %error, "could not update sender health");
        }
        Ok(added > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::feeds::model::ItemContent;
    use crate::domains::mail::parse::sender_key_of;
    use crate::normalizer::{
        CompiledReact, ExtractMetaInput, ExtractedPageMeta, NormalizeEmailInput,
        NormalizeTranscriptInput, NormalizedHtml, NormalizedMarkdown, NormalizedTranscriptResult,
        ParsedFeedResult, PdfInspection,
    };
    use crate::ports::BoxFuture;
    use std::sync::Arc;

    struct NoWebView;
    impl Normalizer for NoWebView {
        fn normalize_html<'a>(
            &'a self,
            _: &'a str,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: Option<&'a MaterialMeta>,
        ) -> BoxFuture<'a, EngineResult<NormalizedHtml>> {
            Box::pin(async { Err(EngineError::msg("no webview")) })
        }
        fn extract_meta<'a>(
            &'a self,
            _: ExtractMetaInput,
        ) -> BoxFuture<'a, EngineResult<ExtractedPageMeta>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn normalize_markdown<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: crate::normalizer::MarkdownSource,
        ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn inspect_pdf<'a>(&'a self, _: &'a [u8]) -> BoxFuture<'a, EngineResult<PdfInspection>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn parse_feed<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: bool,
        ) -> BoxFuture<'a, EngineResult<ParsedFeedResult>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn capture_text<'a>(&'a self, _: &'a str) -> BoxFuture<'a, EngineResult<String>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn compile_react<'a>(&'a self, _: &'a str) -> BoxFuture<'a, EngineResult<CompiledReact>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn normalize_transcript<'a>(
            &'a self,
            _: NormalizeTranscriptInput,
        ) -> BoxFuture<'a, EngineResult<NormalizedTranscriptResult>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
    }

    fn wire(id: &str, seq: u64, message_id: &str) -> WireMessage {
        let raw = format!(
            "From: Ben Thompson <email@stratechery.com>\r\nSubject: [Stratechery] The AI unbundling\r\nDate: Fri, 04 Dec 2026 13:39:06 +0000\r\nMessage-ID: {message_id}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p><a href=\"https://stratechery.com/2026/x\">View in browser</a></p><p>Hello reader, this is the issue.</p>\r\n"
        );
        WireMessage {
            seq,
            id: id.into(),
            received_at: "2026-12-04T13:39:07.000Z".into(),
            to: "quiet-brook.7hsakq@quire.zhuwenq.cc".into(),
            plus_tag: None,
            sender: WireSender {
                id: "s1".into(),
                key: "stratechery.list-id.example.com".into(),
                display_name: "Stratechery".into(),
            },
            from: "email@stratechery.com".into(),
            subject: "[Stratechery] The AI unbundling".into(),
            message_id: Some(message_id.into()),
            auth: serde_json::json!({ "spf": "pass", "dkim": "pass", "dmarc": "pass" }),
            flags: vec![],
            raw: base64::engine::general_purpose::STANDARD.encode(raw),
        }
    }

    #[tokio::test]
    async fn receipt_failure_rolls_back_the_item_and_allows_a_clean_retry() {
        use diesel::connection::SimpleConnection;
        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db.clone());
        let items = ItemStore::new(db.clone());
        let ingest = MailIngest {
            normalizer: &NoWebView,
            sources: &sources,
            items: &items,
            db: &db,
            data_dir: tmp.path(),
        };
        let message = wire("m1", 1, "<a@x>");
        db.with_conn(|conn| {
            conn.batch_execute(
                "CREATE TRIGGER fail_receipt BEFORE INSERT ON mail_messages
                BEGIN SELECT RAISE(ABORT, 'write failure'); END;",
            )?;
            Ok(())
        })
        .unwrap();
        assert!(ingest.ingest(&message).await.is_err());
        assert!(items.inbox().unwrap().is_empty());
        assert!(!MailMessageStore::exists_on(&db, "m1").unwrap());
        db.with_conn(|conn| {
            conn.batch_execute("DROP TRIGGER fail_receipt")?;
            Ok(())
        })
        .unwrap();
        assert!(ingest.ingest(&message).await.unwrap());
        assert!(!ingest.ingest(&message).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn files_mail_as_inbox_items_under_one_source_per_sender() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db.clone());
        let items = ItemStore::new(db.clone());
        let ingest = MailIngest {
            normalizer: &NoWebView,
            sources: &sources,
            items: &items,
            db: &db,
            data_dir: tmp.path(),
        };

        assert!(ingest.ingest(&wire("m1", 1, "<a@x>")).await.unwrap());
        let source = sources
            .by_locator("email:stratechery.list-id.example.com")
            .unwrap()
            .unwrap();
        assert_eq!(source.kind, "email");
        assert_eq!(source.title, "Stratechery");
        assert!(source.last_success_at.is_some());

        let inbox = items.inbox().unwrap();
        assert_eq!(inbox.len(), 1);
        assert_eq!(inbox[0].title, "The AI unbundling");
        assert_eq!(inbox[0].link, "https://stratechery.com/2026/x");
        assert_eq!(inbox[0].source_kind, "email");
        let content = items.content(&inbox[0].id).unwrap().unwrap();
        assert!(
            content.plain.unwrap().contains("Hello reader"),
            "falls back to text when the normalizer is unavailable"
        );
        assert!(content.markdown.unwrap().contains("Hello reader"));
        assert!(tmp.path().join("mail/m1.eml.gz").exists());

        assert!(!ingest.ingest(&wire("m1", 1, "<a@x>")).await.unwrap());
        assert!(!ingest.ingest(&wire("m2", 2, "<a@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);

        sources.pause(&source.id, true).unwrap();
        assert!(ingest.ingest(&wire("m3", 3, "<b@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn falls_back_to_from_name_when_sender_display_name_is_opaque_list_id() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db.clone());
        let items = ItemStore::new(db.clone());
        let ingest = MailIngest {
            normalizer: &NoWebView,
            sources: &sources,
            items: &items,
            db: &db,
            data_dir: tmp.path(),
        };

        let raw = "From: This Week in Rust <rust@thisweekinrust.org>\r\nSubject: This Week in Rust #681\r\nDate: Wed, 09 Dec 2026 11:13:00 +0000\r\nMessage-ID: <twir681@x>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello Rustaceans.</p>\r\n";
        let msg = WireMessage {
            seq: 1,
            id: "twir-1".into(),
            received_at: "2026-12-09T11:13:07.000Z".into(),
            to: "quiet-brook.7hsakq@quire.zhuwenq.cc".into(),
            plus_tag: None,
            sender: WireSender {
                id: "s-mc".into(),
                key: "fd84c1c757e02889a9b08d289.mc.list-manage.com".into(),
                display_name: "fd84c1c757e02889a9b08d289mc list".into(),
            },
            from: "rust@thisweekinrust.org".into(),
            subject: "This Week in Rust #681".into(),
            message_id: Some("<twir681@x>".into()),
            auth: serde_json::json!({}),
            flags: vec![],
            raw: base64::engine::general_purpose::STANDARD.encode(raw),
        };

        assert!(ingest.ingest(&msg).await.unwrap());
        let source = sources
            .by_locator("email:fd84c1c757e02889a9b08d289.mc.list-manage.com")
            .unwrap()
            .unwrap();
        assert_eq!(source.title, "This Week in Rust");
    }

    struct StubEmailNormalizer;
    impl Normalizer for StubEmailNormalizer {
        fn normalize_html<'a>(
            &'a self,
            _: &'a str,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: Option<&'a MaterialMeta>,
        ) -> BoxFuture<'a, EngineResult<NormalizedHtml>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn extract_meta<'a>(
            &'a self,
            _: ExtractMetaInput,
        ) -> BoxFuture<'a, EngineResult<ExtractedPageMeta>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn normalize_markdown<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: crate::normalizer::MarkdownSource,
        ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn normalize_email<'a>(
            &'a self,
            input: NormalizeEmailInput,
        ) -> BoxFuture<'a, EngineResult<crate::normalizer::NormalizedEmail>> {
            Box::pin(async move {
                assert!(
                    input
                        .html
                        .as_deref()
                        .is_some_and(|html| html.contains("Hello reader"))
                        || input
                            .text
                            .as_deref()
                            .is_some_and(|text| text.contains("Hello reader"))
                );
                assert!(input.source_id.as_ref().is_some_and(|id| !id.is_empty()));
                Ok(crate::normalizer::NormalizedEmail {
                    reader: Some(crate::domains::materials::model::ReaderPayload::test_text(
                        "Hello reader, this is the issue.",
                    )),
                    markdown: Some("Hello reader, this is the issue.".into()),
                    plain: Some("Hello reader, this is the issue.".into()),
                    reading_minutes: 2,
                    title: None,
                    lang: Some("en".into()),
                    web_url: Some("https://stratechery.com/2026/x".into()),
                    quality: crate::domains::materials::model::ContentNormalizationQuality::default(
                    ),
                    problems: vec![],
                    extraction: Some(crate::materials::model::ExtractionInfo {
                        origin: "platform_adapter".into(),
                        key: Some("newsletter".into()),
                        updated_at: None,
                        has_previous: false,
                        provisional: false,
                    }),
                })
            })
        }
        fn inspect_pdf<'a>(&'a self, _: &'a [u8]) -> BoxFuture<'a, EngineResult<PdfInspection>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn parse_feed<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: bool,
        ) -> BoxFuture<'a, EngineResult<ParsedFeedResult>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn capture_text<'a>(&'a self, _: &'a str) -> BoxFuture<'a, EngineResult<String>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn compile_react<'a>(&'a self, _: &'a str) -> BoxFuture<'a, EngineResult<CompiledReact>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn normalize_transcript<'a>(
            &'a self,
            _: NormalizeTranscriptInput,
        ) -> BoxFuture<'a, EngineResult<NormalizedTranscriptResult>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
    }

    #[tokio::test]
    async fn explicit_reextraction_recovers_plain_email_by_material_id_without_html() {
        use crate::domains::feeds::{read_item, EventStore};
        use crate::materials::model::OpenUrlResult;
        use crate::materials::{MaterialStore, MetaStore};
        use crate::settings::{SecretEncryptor, SettingsStore};
        use std::fs;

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

        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db.clone());
        let items = ItemStore::new(db.clone());
        let events = EventStore::new(db.clone());
        let ingest = MailIngest {
            normalizer: &NoWebView,
            sources: &sources,
            items: &items,
            db: &db,
            data_dir: tmp.path(),
        };
        let mut message = wire("m1", 1, "<a@x>");
        message.raw = base64::engine::general_purpose::STANDARD.encode(
            "From: Ben Thompson <email@stratechery.com>\r\nSubject: A plain issue\r\n\
             Message-ID: <a@x>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n\
             Hello reader, this is the issue.\r\n",
        );
        assert!(ingest.ingest(&message).await.unwrap());
        // A second receipt for the same Message-ID is still one source item.
        message.id = "redelivered".into();
        message.seq = 2;
        assert!(!ingest.ingest(&message).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);
        let item = items.inbox().unwrap().remove(0);
        let raw_path = MailMessageStore::latest_raw_path_for_item_on(&db, &item.id)
            .unwrap()
            .unwrap();
        assert!(raw_path.ends_with("redelivered.eml.gz"));
        let original = fs::read(&raw_path).unwrap();
        let settings = SettingsStore::open(
            tmp.path().join("settings.json"),
            tmp.path().display().to_string(),
            tmp.path().to_str().unwrap(),
            Arc::new(NoSecrets),
        )
        .unwrap();
        let store = MaterialStore::new(
            tmp.path(),
            Default::default(),
            MetaStore::new(db.clone()),
            Arc::new(StubEmailNormalizer),
            Arc::new(settings),
        );
        let open = || {
            read_item(
                &item.id,
                false,
                &items,
                &events,
                &store,
                &crate::ports::NoopEvents,
            )
        };
        let OpenUrlResult::Ok { material, .. } = open().await else {
            panic!("first open should retry normalization from the MIME archive");
        };
        assert!(material.reader.is_some());
        let id = material.id.clone();
        // A text-only issue can have no separate HTML capture. Simulate an
        // obsolete derived cache while keeping the original message intact.
        let path = store.dir().join(format!("{id}.json"));
        let html = store.dir().join(format!("{id}.html"));
        if html.exists() {
            fs::remove_file(html).unwrap();
        }
        let mut cached: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        cached["reader"]["schema"] = serde_json::json!("other");
        cached["capture"] = serde_json::Value::Null;
        let before = serde_json::to_vec(&cached).unwrap();
        fs::write(&path, &before).unwrap();
        let OpenUrlResult::Ok { material, .. } = open().await else {
            panic!("reopening a saved issue should retain its identity");
        };
        assert_eq!(material.id, id);
        assert!(material.reader.is_none());
        assert_eq!(fs::read(&path).unwrap(), before);

        let rebuilt = store.revert_material_extraction(&id).await.unwrap();
        assert_eq!(rebuilt.id, id);
        assert!(rebuilt.reader.is_some());
        assert_eq!(store.list().unwrap().len(), 1);
        assert_eq!(fs::read(&raw_path).unwrap(), original);

        let valid = fs::read(&path).unwrap();
        fs::write(&raw_path, b"not a gzip file").unwrap();
        assert!(matches!(
            store.revert_material_extraction(&id).await,
            Err(EngineError::Io(_))
        ));
        assert_eq!(fs::read(&path).unwrap(), valid);
        fs::write(&raw_path, &original).unwrap();

        // A genuinely different item sharing the URL has no authority to
        // replace this material, regardless of the order of the receipts.
        assert!(ingest.ingest(&wire("m3", 3, "<b@x>")).await.unwrap());
        let different = items
            .inbox()
            .unwrap()
            .into_iter()
            .find(|r| r.id != item.id)
            .unwrap();
        items.mark_opened(&different.id, &id, false).unwrap();
        let error = store.revert_material_extraction(&id).await.unwrap_err();
        assert_eq!(error.code_or(""), "MAIL_SOURCE_AMBIGUOUS");
        assert_eq!(fs::read(path).unwrap(), valid);
    }

    #[tokio::test]
    async fn heals_empty_email_item_from_archived_eml_gz() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db.clone());
        let items = ItemStore::new(db.clone());
        let ingest = MailIngest {
            normalizer: &NoWebView,
            sources: &sources,
            items: &items,
            db: &db,
            data_dir: tmp.path(),
        };

        assert!(ingest.ingest(&wire("m1", 1, "<a@x>")).await.unwrap());
        let item = items.inbox().unwrap().remove(0);

        items
            .update_content(
                &item.id,
                "quire-mail://stratechery.com/m1",
                None,
                1,
                "",
                &ItemContent {
                    reader: None,
                    markdown: None,
                    plain: Some(String::new()),
                },
                &item.signals,
                None,
            )
            .unwrap();
        let broken = items.get(&item.id).unwrap().unwrap();
        assert_eq!(broken.link, "quire-mail://stratechery.com/m1");
        assert!(items.content(&item.id).unwrap().unwrap().reader.is_none());

        use crate::domains::mail::{heal_email_item, read_archived_email_for_item};
        let parsed = read_archived_email_for_item(&db, &broken.id)
            .unwrap()
            .unwrap();
        let (healed_content, healed_link, _healed_title, healed_meta, _) =
            heal_email_item(&broken, &items, &StubEmailNormalizer, &parsed)
                .await
                .unwrap()
                .expect("should heal from archived .eml.gz");

        assert_eq!(healed_link, "https://stratechery.com/2026/x");
        assert!(healed_content.reader.is_some());
        assert_eq!(
            healed_meta.and_then(|m| m.url).as_deref(),
            Some("https://stratechery.com/2026/x")
        );
        let stored = items.content(&item.id).unwrap().unwrap();
        assert!(stored.reader.is_some());
        let signals = items.get(&item.id).unwrap().unwrap().signals;
        assert_eq!(signals.extraction.unwrap().origin, "platform_adapter");
        assert_eq!(
            items.get(&item.id).unwrap().unwrap().link,
            "https://stratechery.com/2026/x"
        );
        // A failed retry keeps the successful result, including the original
        // serialized document and its external projections.
        assert!(heal_email_item(&broken, &items, &NoWebView, &parsed)
            .await
            .unwrap()
            .is_none());
        let unchanged = items.content(&item.id).unwrap().unwrap();
        assert_eq!(unchanged.reader, stored.reader);
        assert_eq!(unchanged.markdown, stored.markdown);

        // SQLite stores the same envelope in two columns. A valid projection
        // cannot make either a mismatched or incomplete envelope readable.
        use crate::infra::db::schema::items as rows;
        use diesel::prelude::*;
        for schema in [Some("other"), None] {
            db.with_conn(|conn| {
                diesel::update(rows::table.find(&item.id))
                    .set(rows::content_reader_schema.eq(schema))
                    .execute(conn)?;
                Ok(())
            })
            .unwrap();
            let stale = items.content(&item.id).unwrap().unwrap();
            assert!(stale.reader.is_none());
            assert_eq!(stale.markdown, stored.markdown);
            assert_eq!(stale.plain, stored.plain);
        }
        heal_email_item(&broken, &items, &StubEmailNormalizer, &parsed)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            items.content(&item.id).unwrap().unwrap().reader,
            stored.reader
        );
    }

    #[test]
    fn email_sources_are_never_due_for_fetching() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db);
        let s = sources
            .add(EMAIL_KIND, &source_locator("A@B.com"), "A", None)
            .unwrap();
        assert_eq!(s.locator, "email:a@b.com");
        assert_eq!(sender_key_of(&s), Some("a@b.com"));
        assert!(!crate::domains::feeds::is_due(&s, chrono::Utc::now(), 1));
    }
}
