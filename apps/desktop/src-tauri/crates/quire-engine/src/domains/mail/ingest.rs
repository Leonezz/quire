//! Filing pulled newsletter messages into SQLite (`sources`, `items`, `mail_messages`)
//! and archiving each raw RFC 822 message as `<data>/mail/<id>.eml.gz`.

use super::parse::{
    clean_subject, collapse, domain_of, find_web_version, parse_mail, source_locator, strip_tags,
    EMAIL_KIND,
};
use crate::domains::feeds::model::{ItemContent, ItemInput, ItemSignals, SourceRecord};
use crate::domains::feeds::{item_id_for, ItemStore, SourceHealthUpdate, SourceStore};
use crate::domains::materials::model::{Creator, MaterialMeta};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::Db;
use crate::infra::time::now_iso;
use crate::normalizer::Normalizer;
use base64::Engine;
use flate2::write::GzEncoder;
use flate2::Compression;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use std::io::Write;
use std::path::Path;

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
    fn already_ingested(&self, server_id: &str) -> EngineResult<bool> {
        self.db.with_conn(|c| {
            Ok(c.query_row(
                "SELECT 1 FROM mail_messages WHERE server_id = ?1",
                params![server_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some())
        })
    }

    fn source_for(&self, sender: &WireSender) -> EngineResult<SourceRecord> {
        let locator = source_locator(&sender.key);
        if let Some(existing) = self.sources.by_locator(&locator)? {
            return Ok(existing);
        }
        self.sources
            .add(EMAIL_KIND, &locator, &sender.display_name, None)
    }

    /// Files one message. Returns true when a new Inbox item was created.
    pub async fn ingest(&self, m: &WireMessage) -> EngineResult<bool> {
        if self.already_ingested(&m.id)? {
            return Ok(false);
        }
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&m.raw)
            .map_err(|e| EngineError::validation(format!("bad base64: {e}")))?;
        let parsed = parse_mail(&raw);
        let source = self.source_for(&m.sender)?;
        let publication = m.sender.display_name.clone();
        let title = clean_subject(&m.subject, &publication);
        let web = parsed.html.as_deref().and_then(find_web_version);
        let url = web
            .clone()
            .unwrap_or_else(|| format!("quire-mail://{}/{}", domain_of(&m.from), m.id));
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
            publication: Some(publication.clone()),
            date: Some(published_at.clone()),
            url: web.clone(),
            ..Default::default()
        };

        let fetched_at = now_iso();
        let fallback_plain = parsed
            .text
            .clone()
            .or_else(|| parsed.html.as_deref().map(strip_tags))
            .unwrap_or_default();
        let (content, reading_minutes, lang) = match (&parsed.html, &parsed.text) {
            (Some(html), _) => match self
                .normalizer
                .normalize_html(
                    html.as_bytes(),
                    "text/html; charset=utf-8",
                    &url,
                    "feed",
                    &fetched_at,
                    Some(&meta),
                )
                .await
            {
                Ok(n) => (
                    ItemContent {
                        reader: n.reader,
                        markdown: n.markdown,
                        plain: n.plain.or(Some(fallback_plain.clone())),
                    },
                    n.reading_minutes,
                    n.lang,
                ),
                Err(e) => {
                    tracing::warn!(target: "quire::mail", id = %m.id, error = %e, "normalize failed; falling back to plain text");
                    (
                        ItemContent {
                            reader: None,
                            markdown: None,
                            plain: Some(fallback_plain.clone()),
                        },
                        0,
                        None,
                    )
                }
            },
            (None, Some(text)) => match self.normalizer.normalize_markdown(text, &url).await {
                Ok(n) => (
                    ItemContent {
                        reader: n.reader,
                        markdown: Some(text.clone()),
                        plain: Some(text.clone()),
                    },
                    n.reading_minutes,
                    None,
                ),
                Err(_) => (
                    ItemContent {
                        reader: None,
                        markdown: None,
                        plain: Some(text.clone()),
                    },
                    0,
                    None,
                ),
            },
            (None, None) => (
                ItemContent {
                    reader: None,
                    markdown: None,
                    plain: Some(String::new()),
                },
                0,
                None,
            ),
        };
        let plain_for_gist = content.plain.clone().unwrap_or_default();
        let reading_minutes = if reading_minutes > 0 {
            reading_minutes
        } else {
            (plain_for_gist.split_whitespace().count() as u32 / 230).max(1)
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
            gist: collapse(&plain_for_gist, 280),
            reading_minutes,
            signals: ItemSignals {
                lang,
                ..Default::default()
            },
            summary_only: false,
            content: Some(content),
            meta: Some(meta),
        };
        let added = self
            .items
            .upsert(&source.id, &source.title, EMAIL_KIND, &[input])?;
        let item_id = item_id_for(&source.id, &external_id);
        if added > 0 && source.paused_at.is_some() {
            // A paused newsletter still files its issues, straight past the Inbox.
            let _ = self.items.decide(&item_id, "dismiss");
        }

        let raw_path = self.save_raw(&m.id, &raw)?;
        self.db.with_conn(|c| {
            c.execute(
                "INSERT OR IGNORE INTO mail_messages (server_id, seq, source_id, item_id, message_id, received_at, raw_path, auth, flags)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    m.id,
                    m.seq as i64,
                    source.id,
                    item_id,
                    m.message_id,
                    m.received_at,
                    raw_path,
                    m.auth.to_string(),
                    serde_json::to_string(&m.flags).unwrap_or_else(|_| "[]".into()),
                ],
            )?;
            Ok(())
        })?;
        let now = now_iso();
        let _ = self.sources.update_health(
            &source.id,
            SourceHealthUpdate {
                last_sync_at: &now,
                last_success_at: Some(&now),
                last_error: None,
                failure_count: 0,
                title: Some(&m.sender.display_name),
                site_url: None,
            },
        );
        Ok(added > 0)
    }

    fn save_raw(&self, server_id: &str, raw: &[u8]) -> EngineResult<String> {
        let dir = self.data_dir.join("mail");
        std::fs::create_dir_all(&dir)?;
        let safe: String = server_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        let path = dir.join(format!("{safe}.eml.gz"));
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw)?;
        std::fs::write(&path, enc.finish()?)?;
        Ok(path.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::mail::parse::sender_key_of;
    use crate::normalizer::{
        BuiltTextView, CompiledReact, ExtractMetaInput, ExtractedPageMeta, NormalizeTranscriptInput,
        NormalizedHtml, NormalizedMarkdown, NormalizedTranscriptResult, ParsedFeedResult,
        PdfInspection,
    };
    use crate::ports::BoxFuture;
    use std::sync::Arc;

    /// A normalizer with no WebView behind it: every call fails, so ingest must fall back to text.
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
        assert!(tmp.path().join("mail/m1.eml.gz").exists());

        assert!(!ingest.ingest(&wire("m1", 1, "<a@x>")).await.unwrap());
        assert!(!ingest.ingest(&wire("m2", 2, "<a@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);

        sources.pause(&source.id, true).unwrap();
        assert!(ingest.ingest(&wire("m3", 3, "<b@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);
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
