//! Newsletter mail: pull held messages from the Quire server, parse them locally and file each
//! one as an Inbox item under a per-sender `email` source. Design: docs/design/accounts-and-email.md
//!
//! The server stores mail sealed and unparsed; everything content-related happens here.

use crate::account::{AccountError, AccountService};
use crate::db::Db;
use crate::normalizer_bridge::Normalizer;
use crate::sqlite_stores::{item_id_for, now_iso, ItemContent, ItemInput, ItemStore, SourceHealthUpdate, SourceStore};
use crate::types::{Creator, ItemSignals, MaterialMeta, SourceRecord};
use base64::Engine;
use flate2::write::GzEncoder;
use flate2::Compression;
use mail_parser::MessageParser;
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, OnceLock};

pub const EMAIL_KIND: &str = "email";
const PAGE: u32 = 20;
const MAX_PAGES: u32 = 20;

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePage {
    messages: Vec<WireMessage>,
    next: Option<u64>,
    has_more: bool,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MailPullReport {
    pub skipped: bool,
    pub fetched: u32,
    pub added: u32,
    pub failed: u32,
}

pub fn source_locator(sender_key: &str) -> String {
    format!("email:{}", sender_key.to_lowercase())
}

/// The sender key a source was created for (inverse of [`source_locator`]).
pub fn sender_key_of(source: &SourceRecord) -> Option<&str> {
    if source.kind == EMAIL_KIND {
        source.locator.strip_prefix("email:")
    } else {
        None
    }
}

/// "View in browser" style link, used as the item link so "Open original" works.
pub fn find_web_version(html: &str) -> Option<String> {
    static ANCHOR: OnceLock<Regex> = OnceLock::new();
    static LABEL: OnceLock<Regex> = OnceLock::new();
    let anchor = ANCHOR.get_or_init(|| Regex::new(r#"(?is)<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>(.*?)</a>"#).unwrap());
    let label = LABEL.get_or_init(|| {
        Regex::new(r"(?i)view\s+(this\s+(email|post)\s+)?(it\s+)?(in|on)\s+(your\s+|a\s+)?(web\s+)?browser|view\s+online|read\s+(it\s+)?online|view\s+on\s+(the\s+)?web|web\s+version|在浏览器(中)?(查看|打开|阅读)|网页版|在线阅读").unwrap()
    });
    for cap in anchor.captures_iter(html) {
        let href = cap.get(1)?.as_str().replace("&amp;", "&");
        let text = Regex::new(r"(?s)<[^>]+>").unwrap().replace_all(cap.get(2)?.as_str(), " ");
        if label.is_match(&text) && href.starts_with("https://") {
            return Some(href);
        }
    }
    None
}

fn collapse(s: &str, max: usize) -> String {
    let mut out = String::new();
    for word in s.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
        if out.chars().count() >= max {
            break;
        }
    }
    out.chars().take(max).collect()
}

fn strip_tags(html: &str) -> String {
    static STYLE: OnceLock<Regex> = OnceLock::new();
    static TAG: OnceLock<Regex> = OnceLock::new();
    let style = STYLE.get_or_init(|| Regex::new(r"(?is)<(style|script|head)\b.*?</(style|script|head)>").unwrap());
    let tag = TAG.get_or_init(|| Regex::new(r"(?s)<[^>]+>").unwrap());
    let no_style = style.replace_all(html, " ");
    tag.replace_all(&no_style, " ").replace("&nbsp;", " ").replace("&amp;", "&")
}

/// `[List] Subject` → `Subject` when the bracket names the publication.
fn clean_subject(subject: &str, publication: &str) -> String {
    let s = subject.trim();
    if let Some(rest) = s.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let tag = &rest[..end];
            if !publication.is_empty() && publication.to_lowercase().contains(&tag.to_lowercase()) {
                return rest[end + 1..].trim().to_string();
            }
        }
    }
    if s.is_empty() {
        "(no subject)".into()
    } else {
        s.to_string()
    }
}

fn domain_of(address: &str) -> &str {
    address.rsplit('@').next().filter(|d| !d.is_empty()).unwrap_or("mail")
}

pub struct ParsedMail {
    pub html: Option<String>,
    pub text: Option<String>,
    pub date: Option<String>,
    pub from_name: Option<String>,
}

pub fn parse_mail(raw: &[u8]) -> ParsedMail {
    let Some(msg) = MessageParser::default().parse(raw) else {
        return ParsedMail { html: None, text: Some(String::from_utf8_lossy(raw).into_owned()), date: None, from_name: None };
    };
    let html = msg.body_html(0).map(|c| c.into_owned()).filter(|s| !s.trim().is_empty());
    let text = msg.body_text(0).map(|c| c.into_owned()).filter(|s| !s.trim().is_empty());
    let date = msg.date().map(|d| d.to_rfc3339());
    let from_name = msg.from().and_then(|a| a.first()).and_then(|a| a.name()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    ParsedMail { html, text, date, from_name }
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
            c.query_row("SELECT 1 FROM mail_messages WHERE server_id = ?1", params![server_id], |r| r.get::<_, i64>(0))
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
        let raw = base64::engine::general_purpose::STANDARD.decode(&m.raw).map_err(|e| format!("bad base64: {e}"))?;
        let parsed = parse_mail(&raw);
        let source = self.source_for(&m.sender)?;
        let publication = m.sender.display_name.clone();
        let title = clean_subject(&m.subject, &publication);
        let web = parsed.html.as_deref().and_then(find_web_version);
        let url = web.clone().unwrap_or_else(|| format!("quire-mail://{}/{}", domain_of(&m.from), m.id));
        let published_at = parsed.date.clone().unwrap_or_else(|| m.received_at.clone());
        let author = parsed.from_name.clone().filter(|n| n != &publication);

        let meta = MaterialMeta {
            kind: Some("newsletter".into()),
            title: Some(title.clone()),
            creators: author.as_ref().map(|name| vec![Creator { role: "author".into(), name: name.clone(), given: None, family: None }]),
            publication: Some(publication.clone()),
            date: Some(published_at.clone()),
            url: web.clone(),
            ..Default::default()
        };

        let fetched_at = now_iso();
        let fallback_plain = parsed.text.clone().or_else(|| parsed.html.as_deref().map(strip_tags)).unwrap_or_default();
        let (content, reading_minutes, lang) = match (&parsed.html, &parsed.text) {
            (Some(html), _) => match self
                .normalizer
                .normalize_html(html.as_bytes(), "text/html; charset=utf-8", &url, "feed", &fetched_at, Some(&meta))
                .await
            {
                Ok(n) => (
                    ItemContent { reader: n.reader, markdown: n.markdown, plain: n.plain.or(Some(fallback_plain.clone())) },
                    n.reading_minutes,
                    n.lang,
                ),
                Err(e) => {
                    eprintln!("[mail] normalize failed for {}: {e}", m.id);
                    (ItemContent { reader: None, markdown: None, plain: Some(fallback_plain.clone()) }, 0, None)
                }
            },
            (None, Some(text)) => match self.normalizer.normalize_markdown(text, &url).await {
                Ok(n) => (ItemContent { reader: n.reader, markdown: Some(text.clone()), plain: Some(text.clone()) }, n.reading_minutes, None),
                Err(_) => (ItemContent { reader: None, markdown: None, plain: Some(text.clone()) }, 0, None),
            },
            (None, None) => (ItemContent { reader: None, markdown: None, plain: Some(String::new()) }, 0, None),
        };
        let plain_for_gist = content.plain.clone().unwrap_or_default();
        let reading_minutes = if reading_minutes > 0 { reading_minutes } else { (plain_for_gist.split_whitespace().count() as u32 / 230).max(1) };

        let external_id = m.message_id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| m.id.clone());
        let input = ItemInput {
            external_id: external_id.clone(),
            title,
            link: url,
            published_at,
            gist: collapse(&plain_for_gist, 280),
            reading_minutes,
            signals: ItemSignals { lang, ..Default::default() },
            summary_only: false,
            content: Some(content),
            meta: Some(meta),
        };
        let added = self.items.upsert(&source.id, &source.title, EMAIL_KIND, &[input])?;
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
        let safe: String = server_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
        let path = dir.join(format!("{safe}.eml.gz"));
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).map_err(|e| e.to_string())?;
        std::fs::write(&path, enc.finish().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }
}

/// Pulls every held message after this device's cursor and files it. A message that fails to
/// file is logged and skipped, so one bad message cannot stall the mailbox.
pub async fn pull(account: &Arc<AccountService>, ingest: &MailIngest<'_>) -> Result<MailPullReport, AccountError> {
    if !account.is_signed_in() {
        return Ok(MailPullReport { skipped: true, ..Default::default() });
    }
    let mut report = MailPullReport::default();
    let mut cursor = account.mail_cursor();
    for _ in 0..MAX_PAGES {
        let v = account
            .request(reqwest::Method::GET, &format!("/v1/mail?after={cursor}&limit={PAGE}"), None)
            .await?;
        let page: WirePage = serde_json::from_value(v).map_err(|e| AccountError::new("SERVER_ERROR", format!("Unexpected mail page: {e}")))?;
        for m in &page.messages {
            report.fetched += 1;
            match ingest.ingest(m).await {
                Ok(true) => report.added += 1,
                Ok(false) => {}
                Err(e) => {
                    report.failed += 1;
                    eprintln!("[mail] could not file message {}: {e}", m.id);
                }
            }
        }
        if let Some(next) = page.next {
            cursor = next;
            let _ = account.set_mail_cursor(next);
            let _ = account
                .request(reqwest::Method::PUT, "/v1/devices/self/cursor", Some(&serde_json::json!({ "seq": next })))
                .await;
        }
        if !page.has_more {
            break;
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_view_in_browser_links() {
        let html = r#"<table><tr><td><a href="https://x.substack.com/p/hi?utm=1&amp;r=2" style="c">View in browser</a></td></tr></table>"#;
        assert_eq!(find_web_version(html).as_deref(), Some("https://x.substack.com/p/hi?utm=1&r=2"));
        assert_eq!(find_web_version(r#"<a href="https://e.example/w">在浏览器中查看</a>"#).as_deref(), Some("https://e.example/w"));
        assert_eq!(find_web_version(r#"<a href="https://e.example/u"><span>Read it online</span></a>"#).as_deref(), Some("https://e.example/u"));
        assert_eq!(find_web_version(r#"<a href="https://e.example/unsub">Unsubscribe</a>"#), None);
        assert_eq!(find_web_version(r#"<a href="http://e.example/w">View online</a>"#), None, "plain http is not trusted as the original");
    }

    #[test]
    fn cleans_list_prefixes_only_when_they_name_the_publication() {
        assert_eq!(clean_subject("[Stratechery] The AI unbundling", "Stratechery"), "The AI unbundling");
        assert_eq!(clean_subject("[Draft] Notes", "Stratechery"), "[Draft] Notes");
        assert_eq!(clean_subject("  ", "x"), "(no subject)");
    }

    #[test]
    fn parses_multipart_mail() {
        let raw = b"From: \"Ann Writer\" <ann@example.com>\r\nSubject: Hello\r\nDate: Fri, 04 Dec 2026 13:39:06 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHi there\r\n--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hi <b>there</b></p>\r\n--b--\r\n";
        let p = parse_mail(raw);
        assert_eq!(p.html.as_deref().map(str::trim), Some("<p>Hi <b>there</b></p>"));
        assert_eq!(p.text.as_deref().map(str::trim), Some("Hi there"));
        assert_eq!(p.from_name.as_deref(), Some("Ann Writer"));
        assert!(p.date.unwrap().starts_with("2026-12-04T13:39:06"));
    }

    #[test]
    fn strips_markup_for_fallback_text() {
        assert_eq!(collapse(&strip_tags("<style>p{}</style><p>One&nbsp;<b>two</b></p>"), 50), "One two");
        assert_eq!(collapse("a b c d", 3), "a b");
    }

    /// A normalizer with no WebView behind it: every call fails, so ingest must fall back to text.
    struct NoWebView;
    impl Normalizer for NoWebView {
        fn normalize_html<'a>(&'a self, _: &'a [u8], _: &'a str, _: &'a str, _: &'a str, _: &'a str, _: Option<&'a MaterialMeta>) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::NormalizedHtml, String>> {
            Box::pin(async { Err("no webview".to_string()) })
        }
        fn extract_meta<'a>(&'a self, _: crate::normalizer_bridge::ExtractMetaInput) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::ExtractedPageMeta, String>> {
            Box::pin(async { Err("no".to_string()) })
        }
        fn normalize_markdown<'a>(&'a self, _: &'a str, _: &'a str) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::NormalizedMarkdown, String>> {
            Box::pin(async { Err("no".to_string()) })
        }
        fn inspect_pdf<'a>(&'a self, _: &'a [u8]) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::PdfInspection, String>> {
            Box::pin(async { Err("no".to_string()) })
        }
        fn build_text_view<'a>(&'a self, _: &'a [u8], _: &'a str, _: &'a str, _: &'a str, _: Option<String>) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::BuiltTextView, String>> {
            Box::pin(async { Err("no".to_string()) })
        }
        fn parse_feed<'a>(&'a self, _: &'a [u8], _: &'a str, _: &'a str, _: bool) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::ParsedFeedResult, String>> {
            Box::pin(async { Err("no".to_string()) })
        }
        fn capture_text<'a>(&'a self, _: &'a str) -> crate::normalizer_bridge::BoxFuture<'a, Result<String, String>> {
            Box::pin(async { Err("no".to_string()) })
        }
        fn compile_react<'a>(&'a self, _: &'a str) -> crate::normalizer_bridge::BoxFuture<'a, Result<crate::normalizer_bridge::CompiledReact, String>> {
            Box::pin(async { Err("no".to_string()) })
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
            sender: WireSender { id: "s1".into(), key: "stratechery.list-id.example.com".into(), display_name: "Stratechery".into() },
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
        let ingest = MailIngest { normalizer: &NoWebView, sources: &sources, items: &items, db: &db, data_dir: tmp.path() };

        assert!(ingest.ingest(&wire("m1", 1, "<a@x>")).await.unwrap());
        let source = sources.by_locator("email:stratechery.list-id.example.com").unwrap().unwrap();
        assert_eq!(source.kind, "email");
        assert_eq!(source.title, "Stratechery");
        assert!(source.last_success_at.is_some());

        let inbox = items.inbox().unwrap();
        assert_eq!(inbox.len(), 1);
        assert_eq!(inbox[0].title, "The AI unbundling");
        assert_eq!(inbox[0].link, "https://stratechery.com/2026/x");
        assert_eq!(inbox[0].source_kind, "email");
        let content = items.content(&inbox[0].id).unwrap().unwrap();
        assert!(content.plain.unwrap().contains("Hello reader"), "falls back to text when the normalizer is unavailable");
        assert!(tmp.path().join("mail/m1.eml.gz").exists());

        // The same server message is never filed twice; the same issue delivered to a second alias is one item.
        assert!(!ingest.ingest(&wire("m1", 1, "<a@x>")).await.unwrap());
        assert!(!ingest.ingest(&wire("m2", 2, "<a@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);

        // A paused newsletter still files issues, but past the Inbox.
        sources.pause(&source.id, true).unwrap();
        assert!(ingest.ingest(&wire("m3", 3, "<b@x>")).await.unwrap());
        assert_eq!(items.inbox().unwrap().len(), 1);
    }

    #[test]
    fn email_sources_are_never_due_for_fetching() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let sources = SourceStore::new(db);
        let s = sources.add(EMAIL_KIND, &source_locator("A@B.com"), "A", None).unwrap();
        assert_eq!(s.locator, "email:a@b.com");
        assert_eq!(sender_key_of(&s), Some("a@b.com"));
        assert!(!crate::sync::is_due(&s, chrono::Utc::now(), 1));
    }
}
