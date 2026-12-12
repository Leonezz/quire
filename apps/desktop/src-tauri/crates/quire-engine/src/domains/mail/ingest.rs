//! Filing pulled newsletter messages into SQLite (`sources`, `items`, `mail_messages`)
//! and archiving each raw RFC 822 message as `<data>/mail/<id>.eml.gz`.

use super::archive::save_raw_eml_gz;
use super::normalize::normalize_parsed_mail;
use super::parse::{
    clean_subject, domain_of, find_web_version, parse_mail, source_locator, EMAIL_KIND,
};
use super::store::{MailMessageStore, NewMailMessage};
use crate::domains::feeds::model::{ItemInput, ItemSignals, SourceRecord};
use crate::domains::feeds::{item_id_for, ItemStore, SourceHealthUpdate, SourceStore};
use crate::domains::materials::model::{Creator, MaterialMeta};
use crate::domains::materials::RecipeStore;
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

pub use super::archive::{heal_email_item, read_archived_email_html};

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
        let publication = display_name.clone();
        let title = clean_subject(&m.subject, &publication);
        let initial_web = parsed.html.as_deref().and_then(find_web_version);
        let fallback_url = format!("quire-mail://{}/{}", domain_of(&m.from), m.id);
        let base_url = initial_web.as_deref().unwrap_or(&fallback_url);

        let sender_domain = domain_of(&m.from);
        let learned_rows = RecipeStore::list_for_scope_on(self.db, "email_sender", &sender_domain)
            .unwrap_or_default();
        let learned_vals = (!learned_rows.is_empty())
            .then(|| learned_rows.iter().map(|r| r.recipe.clone()).collect());
        let issue =
            normalize_parsed_mail(self.normalizer, &parsed, &title, base_url, learned_vals).await;
        if let Some(ref ext) = issue.extraction {
            if ext.origin == "learned_recipe" {
                if let Some(ref hit_id) = ext.key {
                    let _ = RecipeStore::record_hit_on(self.db, hit_id);
                }
            } else if ext.origin == "generic_fallback" && !learned_rows.is_empty() {
                let _ = RecipeStore::record_miss_all_on(self.db, "email_sender", &sender_domain);
            }
        }
        let web = issue.web_url.or(initial_web);
        let url = web.clone().unwrap_or(fallback_url);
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

        let external_id = m
            .message_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| m.id.clone());
        let input = ItemInput {
            external_id: external_id.clone(),
            title,
            link: url,
            published_at,
            gist: issue.gist,
            reading_minutes: issue.reading_minutes,
            signals: ItemSignals {
                lang: issue.lang,
                ..Default::default()
            },
            summary_only: false,
            content: Some(issue.content),
            meta: Some(meta),
        };
        let item_id = item_id_for(&source.id, &external_id);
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
        BuiltTextView, CompiledReact, ExtractMetaInput, ExtractedPageMeta, NormalizeEmailInput,
        NormalizeTranscriptInput, NormalizedHtml, NormalizedMarkdown, NormalizedTranscriptResult,
        ParsedFeedResult, PdfInspection,
    };
    use crate::ports::BoxFuture;
    use std::sync::Arc;

    struct NoWebView;
    impl Normalizer for NoWebView {
        fn normalize_html<'a>(
            &'a self,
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
        ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn inspect_pdf<'a>(&'a self, _: &'a [u8]) -> BoxFuture<'a, EngineResult<PdfInspection>> {
            Box::pin(async { Err(EngineError::msg("no")) })
        }
        fn build_text_view<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: Option<String>,
        ) -> BoxFuture<'a, EngineResult<BuiltTextView>> {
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
        ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn normalize_email<'a>(
            &'a self,
            input: NormalizeEmailInput,
        ) -> BoxFuture<'a, EngineResult<crate::normalizer::NormalizedEmail>> {
            Box::pin(async move {
                assert!(input.html.as_deref().unwrap_or("").contains("Hello reader"));
                Ok(crate::normalizer::NormalizedEmail {
                    reader: Some(crate::domains::materials::model::ReaderPayload {
                        schema: "reader.document.v2".into(),
                        payload: r#"{"version":2,"children":[{"type":"paragraph","children":[{"type":"text","value":"Hello reader, this is the issue."}]}]}"#.into(),
                    }),
                    markdown: Some("Hello reader, this is the issue.".into()),
                    plain: Some("Hello reader, this is the issue.".into()),
                    reading_minutes: 2,
                    lang: Some("en".into()),
                    web_url: Some("https://stratechery.com/2026/x".into()),
                    quality: crate::domains::materials::model::ContentNormalizationQuality::default(),
                    problems: vec![],
                    extraction: None,
                })
            })
        }
        fn inspect_pdf<'a>(&'a self, _: &'a [u8]) -> BoxFuture<'a, EngineResult<PdfInspection>> {
            Box::pin(async { Err(EngineError::msg("unused")) })
        }
        fn build_text_view<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: Option<String>,
        ) -> BoxFuture<'a, EngineResult<BuiltTextView>> {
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
                1,
                "",
                &ItemContent {
                    reader: None,
                    markdown: None,
                    plain: Some(String::new()),
                },
                None,
            )
            .unwrap();
        let broken = items.get(&item.id).unwrap().unwrap();
        assert_eq!(broken.link, "quire-mail://stratechery.com/m1");
        assert!(items.content(&item.id).unwrap().unwrap().reader.is_none());

        let (healed_content, healed_link, healed_meta, _) =
            heal_email_item(&broken, &items, &StubEmailNormalizer)
                .await
                .expect("should heal from archived .eml.gz");

        assert_eq!(healed_link, "https://stratechery.com/2026/x");
        assert!(healed_content.reader.is_some());
        assert_eq!(
            healed_meta.and_then(|m| m.url).as_deref(),
            Some("https://stratechery.com/2026/x")
        );
        let stored = items.content(&item.id).unwrap().unwrap();
        assert!(stored.reader.is_some());
        assert_eq!(
            items.get(&item.id).unwrap().unwrap().link,
            "https://stratechery.com/2026/x"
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
