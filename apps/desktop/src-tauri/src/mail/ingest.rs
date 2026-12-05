//! Filing pulled newsletter messages into SQLite (`sources`, `items`, `mail_messages`),
//! archiving each raw RFC 822 message as `<data>/mail/<id>.eml.gz`, and healing previously
//! ingested items whose body was missing or unparsed.

use crate::db::Db;
use crate::mail::parse::{
    clean_subject, collapse, domain_of, find_web_version, parse_mail, source_locator, strip_tags,
    ParsedMail, EMAIL_KIND,
};
use crate::normalizer_bridge::{NormalizeEmailInput, Normalizer};
use crate::sqlite_stores::{
    item_id_for, now_iso, ItemContent, ItemInput, ItemStore, SourceHealthUpdate, SourceStore,
};
use crate::types::{Creator, ItemRecord, ItemSignals, MaterialMeta, SourceRecord};
use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use std::io::{Read, Write};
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

struct NormalizedIssue {
    content: ItemContent,
    reading_minutes: u32,
    lang: Option<String>,
    web_url: Option<String>,
    gist: String,
}

async fn normalize_parsed_mail(
    normalizer: &dyn Normalizer,
    parsed: &ParsedMail,
    title: &str,
    base_url: &str,
) -> NormalizedIssue {
    let fallback_plain = parsed
        .text
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| parsed.html.as_deref().map(strip_tags))
        .unwrap_or_default()
        .trim()
        .to_string();

    let (content, raw_minutes, lang, web_url) = if parsed.html.is_some() || parsed.text.is_some() {
        match normalizer
            .normalize_email(NormalizeEmailInput {
                html: parsed.html.clone(),
                text: parsed.text.clone(),
                title: title.to_string(),
                base_url: Some(base_url.to_string()),
            })
            .await
        {
            Ok(n) => {
                let plain = n
                    .plain
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| (!fallback_plain.is_empty()).then(|| fallback_plain.clone()));
                let markdown = n.markdown.filter(|s| !s.trim().is_empty()).or_else(|| {
                    if n.reader.is_none() && !fallback_plain.is_empty() {
                        Some(fallback_plain.clone())
                    } else {
                        None
                    }
                });
                (
                    ItemContent {
                        reader: n.reader,
                        markdown,
                        plain,
                    },
                    n.reading_minutes,
                    n.lang,
                    n.web_url,
                )
            }
            Err(e) => {
                tracing::warn!(target: "quire::mail", error = %e, "normalize_email failed; falling back to plain text");
                let md = (!fallback_plain.is_empty()).then(|| fallback_plain.clone());
                (
                    ItemContent {
                        reader: None,
                        markdown: md,
                        plain: Some(fallback_plain.clone()),
                    },
                    0,
                    None,
                    None,
                )
            }
        }
    } else {
        (
            ItemContent {
                reader: None,
                markdown: None,
                plain: Some(String::new()),
            },
            0,
            None,
            None,
        )
    };

    let plain_for_gist = content
        .plain
        .as_deref()
        .or(content.markdown.as_deref())
        .unwrap_or("");
    let reading_minutes = if raw_minutes > 0 {
        raw_minutes
    } else {
        (plain_for_gist.split_whitespace().count() as u32 / 230).max(1)
    };
    NormalizedIssue {
        gist: collapse(plain_for_gist, 280),
        content,
        reading_minutes,
        lang,
        web_url,
    }
}

/// Re-parses and normalizes an already-ingested newsletter item from its archived `.eml.gz`
/// when an earlier build left `content_reader` empty.
pub async fn heal_email_item(
    item: &ItemRecord,
    items: &ItemStore,
    normalizer: &dyn Normalizer,
) -> Option<(ItemContent, String, Option<MaterialMeta>)> {
    let raw_path: Option<String> = items
        .db()
        .with_conn(|c| {
            c.query_row(
                "SELECT raw_path FROM mail_messages WHERE item_id = ?1 ORDER BY seq DESC LIMIT 1",
                params![item.id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
        })
        .ok()
        .flatten();
    let path = raw_path?;
    let gz_bytes = std::fs::read(&path).ok()?;
    let mut raw = Vec::new();
    GzDecoder::new(&gz_bytes[..]).read_to_end(&mut raw).ok()?;

    let parsed = parse_mail(&raw);
    let initial_web = parsed.html.as_deref().and_then(find_web_version);
    let base_url = initial_web.as_deref().unwrap_or(&item.link);
    let issue = normalize_parsed_mail(normalizer, &parsed, &item.title, base_url).await;
    let resolved_web = issue.web_url.or(initial_web);
    let final_link = resolved_web.clone().unwrap_or_else(|| item.link.clone());

    let mut meta = items.meta(&item.id).ok().flatten().unwrap_or_default();
    if meta.kind.is_none() {
        meta.kind = Some("newsletter".into());
    }
    if resolved_web.is_some() {
        meta.url = resolved_web;
    }

    let _ = items.update_content(
        &item.id,
        &final_link,
        issue.reading_minutes,
        &issue.gist,
        &issue.content,
        Some(&meta),
    );
    Some((issue.content, final_link, Some(meta)))
}

pub struct MailIngest<'a> {
    pub normalizer: &'a dyn Normalizer,
    pub sources: &'a SourceStore,
    pub items: &'a ItemStore,
    pub db: &'a Db,
    pub data_dir: &'a Path,
}

impl MailIngest<'_> {
    fn already_ingested(&self, server_id: &str) -> Result<bool, String> {
        self.db.with_conn(|c| {
            c.query_row(
                "SELECT 1 FROM mail_messages WHERE server_id = ?1",
                params![server_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map(|o| o.is_some())
            .map_err(|e| e.to_string())
        })
    }

    fn source_for(&self, sender: &WireSender) -> Result<SourceRecord, String> {
        let locator = source_locator(&sender.key);
        if let Some(existing) = self.sources.by_locator(&locator)? {
            return Ok(existing);
        }
        self.sources.add(EMAIL_KIND, &locator, &sender.display_name, None)
    }

    /// Files one message. Returns true when a new Inbox item was created.
    pub async fn ingest(&self, m: &WireMessage) -> Result<bool, String> {
        if self.already_ingested(&m.id)? {
            return Ok(false);
        }
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&m.raw)
            .map_err(|e| format!("bad base64: {e}"))?;
        let parsed = parse_mail(&raw);
        let source = self.source_for(&m.sender)?;
        let publication = m.sender.display_name.clone();
        let title = clean_subject(&m.subject, &publication);
        let initial_web = parsed.html.as_deref().and_then(find_web_version);
        let fallback_url = format!("quire-mail://{}/{}", domain_of(&m.from), m.id);
        let base_url = initial_web.as_deref().unwrap_or(&fallback_url);

        let issue = normalize_parsed_mail(self.normalizer, &parsed, &title, base_url).await;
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
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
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

    fn save_raw(&self, server_id: &str, raw: &[u8]) -> Result<String, String> {
        let dir = self.data_dir.join("mail");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let safe: String = server_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        let path = dir.join(format!("{safe}.eml.gz"));
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).map_err(|e| e.to_string())?;
        std::fs::write(&path, enc.finish().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail::parse::sender_key_of;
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
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::NormalizedHtml, String>>
        {
            Box::pin(async { Err("no webview".to_string()) })
        }
        fn extract_meta<'a>(
            &'a self,
            _: crate::normalizer_bridge::ExtractMetaInput,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::ExtractedPageMeta, String>>
        {
            Box::pin(async { Err("no".to_string()) })
        }
        fn normalize_markdown<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::NormalizedMarkdown, String>>
        {
            Box::pin(async { Err("no".to_string()) })
        }
        fn inspect_pdf<'a>(
            &'a self,
            _: &'a [u8],
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::PdfInspection, String>>
        {
            Box::pin(async { Err("no".to_string()) })
        }
        fn build_text_view<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: Option<String>,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::BuiltTextView, String>>
        {
            Box::pin(async { Err("no".to_string()) })
        }
        fn parse_feed<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: bool,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::ParsedFeedResult, String>>
        {
            Box::pin(async { Err("no".to_string()) })
        }
        fn capture_text<'a>(
            &'a self,
            _: &'a str,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<String, String>> {
            Box::pin(async { Err("no".to_string()) })
        }
        fn compile_react<'a>(
            &'a self,
            _: &'a str,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::CompiledReact, String>>
        {
            Box::pin(async { Err("no".to_string()) })
        }
        fn normalize_transcript<'a>(
            &'a self,
            _: crate::normalizer_bridge::NormalizeTranscriptInput,
        ) -> crate::normalizer_bridge::BoxFuture<
            'a,
            Result<crate::normalizer_bridge::NormalizedTranscriptResult, String>,
        > {
            Box::pin(async { Err("no".to_string()) })
        }
    }

    fn wire(id: &str, seq: u64, message_id: &str) -> WireMessage {
        let raw = format!(
            "From: Ben Thompson <email@stratechery.com>\r\nSubject: [Stratechery] The AI unbundling\r\nDate: Fri, 04 Dec 2026 13:39:06 +0000\r\nMessage-ID: {message_id}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p><a href=\"https://stratechery.com/2026/x\">Read on the Web</a></p><p>Hello reader, this is the issue.</p>\r\n"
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
        assert!(content.markdown.unwrap().contains("Hello reader"));
        assert!(tmp.path().join("mail/m1.eml.gz").exists());

        assert!(!ingest.ingest(&wire("m1", 1, "<a@x>")).await.unwrap());
        assert!(!ingest.ingest(&wire("m2", 2, "<a@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);

        sources.pause(&source.id, true).unwrap();
        assert!(ingest.ingest(&wire("m3", 3, "<b@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);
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
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::NormalizedHtml, String>>
        {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn extract_meta<'a>(
            &'a self,
            _: crate::normalizer_bridge::ExtractMetaInput,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::ExtractedPageMeta, String>>
        {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn normalize_markdown<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::NormalizedMarkdown, String>>
        {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn normalize_email<'a>(
            &'a self,
            input: NormalizeEmailInput,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::NormalizedEmail, String>>
        {
            Box::pin(async move {
                assert!(input.html.as_deref().unwrap_or("").contains("Hello reader"));
                Ok(crate::normalizer_bridge::NormalizedEmail {
                    reader: Some(crate::types::ReaderPayload {
                        schema: "reader.document.v2".into(),
                        payload: r#"{"version":2,"children":[{"type":"paragraph","children":[{"type":"text","value":"Hello reader, this is the issue."}]}]}"#.into(),
                    }),
                    markdown: Some("Hello reader, this is the issue.".into()),
                    plain: Some("Hello reader, this is the issue.".into()),
                    reading_minutes: 2,
                    lang: Some("en".into()),
                    web_url: Some("https://stratechery.com/2026/x".into()),
                    quality: crate::types::ContentNormalizationQuality::default(),
                    problems: vec![],
                })
            })
        }
        fn inspect_pdf<'a>(
            &'a self,
            _: &'a [u8],
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::PdfInspection, String>>
        {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn build_text_view<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: &'a str,
            _: Option<String>,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::BuiltTextView, String>>
        {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn parse_feed<'a>(
            &'a self,
            _: &'a [u8],
            _: &'a str,
            _: &'a str,
            _: bool,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::ParsedFeedResult, String>>
        {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn capture_text<'a>(
            &'a self,
            _: &'a str,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<String, String>> {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn compile_react<'a>(
            &'a self,
            _: &'a str,
        ) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::CompiledReact, String>>
        {
            Box::pin(async { Err("unused".to_string()) })
        }
        fn normalize_transcript<'a>(
            &'a self,
            _: crate::normalizer_bridge::NormalizeTranscriptInput,
        ) -> crate::normalizer_bridge::BoxFuture<
            'a,
            Result<crate::normalizer_bridge::NormalizedTranscriptResult, String>,
        > {
            Box::pin(async { Err("unused".to_string()) })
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

        // Simulate legacy broken ingest that wrote empty content & quire-mail:// link.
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

        let (healed_content, healed_link, healed_meta) =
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
        assert_eq!(items.get(&item.id).unwrap().unwrap().link, "https://stratechery.com/2026/x");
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
        assert!(!crate::sync::is_due(&s, chrono::Utc::now(), 1));
    }
}
