//! Pure MIME parsing, subject/text cleaning, and newsletter source-locator helpers.

use base64::Engine;
use crate::domains::feeds::model::SourceRecord;
use mail_parser::MessageParser;
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

pub const EMAIL_KIND: &str = "email";

static VIEW_ANCHOR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>(.*?)</a>"#).unwrap()
});
static VIEW_LABEL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)view\s+(this\s+(email|post)\s+)?(it\s+)?(in|on)\s+(your\s+|a\s+)?(web\s+)?browser|read\s+(it\s+|this\s+(e-?mail\s+|issue\s+|post\s+|newsletter\s+)?)?on\s+(the\s+)?web|view\s+online|read\s+(it\s+)?online|view\s+on\s+(the\s+)?web|web\s+version|open\s+in\s+browser|在浏览器(中)?(查看|打开|阅读)|网页版|在线阅读").unwrap()
});
static TEXT_WEB_VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:view|read)\s+(?:the\s+|this\s+)?(?:post|email|issue)\s+online\s*:?\s*(https://[^\s<>()]+)").unwrap()
});
static CONVERTKIT_CLICK_HOST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:[^.]+\.)?click\.convertkit-mail\d*\.com$").unwrap());
static STYLE_SCRIPT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<(style|script|head)\b.*?</(style|script|head)>").unwrap()
});
static ANY_TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<[^>]+>").unwrap());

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

/// Decodes a ConvertKit click-tracking URL (`https://<id>.click.convertkit-mail4.com/.../<base64url>`)
/// back to its real `http(s)` destination URL.
pub fn unwrap_convertkit_click_url(href: &str) -> Option<String> {
    let parsed = Url::parse(href.trim()).ok()?;
    let host = parsed.host_str()?;
    if !CONVERTKIT_CLICK_HOST_RE.is_match(host) {
        return None;
    }
    let encoded = parsed.path_segments()?.rfind(|s| !s.is_empty())?;
    let trimmed = encoded.trim_end_matches('=');
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed)
        .ok()?;
    let decoded = String::from_utf8(bytes).ok()?;
    let target = Url::parse(decoded.trim()).ok()?;
    if !matches!(target.scheme(), "http" | "https")
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return None;
    }
    Some(target.to_string())
}

fn is_tracking_web_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains("link.mail.beehiiv.com") || lower.contains("convertkit-mail")
}

/// Canonical "view the post online" URL from an email's plain-text part (e.g. Beehiiv).
pub fn find_web_version_in_text(text: &str) -> Option<String> {
    let candidate = TEXT_WEB_VERSION_RE.captures(text)?.get(1)?.as_str().trim();
    let parsed = Url::parse(candidate).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host == "link.mail.beehiiv.com" || host.ends_with(".link.mail.beehiiv.com") {
        return None;
    }
    if parsed.path().to_ascii_lowercase().contains("/unsubscribe") {
        return None;
    }
    Some(parsed.to_string())
}

/// Picks the cleanest canonical web URL across HTML and plain-text parts, preferring plain text
/// when HTML only contains an ESP tracking redirect (Beehiiv, ConvertKit).
pub fn find_best_web_version(html: Option<&str>, text: Option<&str>) -> Option<String> {
    let html_url = html.and_then(find_web_version);
    if html_url
        .as_deref()
        .is_none_or(is_tracking_web_url)
    {
        if let Some(text_url) = text.and_then(find_web_version_in_text) {
            return Some(text_url);
        }
    }
    html_url
}

/// "View in browser" style link, used as the item link so "Open original" works.
pub fn find_web_version(html: &str) -> Option<String> {
    for cap in VIEW_ANCHOR_RE.captures_iter(html) {
        let raw_href = cap.get(1)?.as_str().replace("&amp;", "&");
        let href = unwrap_convertkit_click_url(&raw_href).unwrap_or(raw_href);
        let text = ANY_TAG_RE.replace_all(cap.get(2)?.as_str(), " ");
        if VIEW_LABEL_RE.is_match(&text) && href.starts_with("https://") {
            return Some(href);
        }
    }
    None
}

pub(crate) fn collapse(s: &str, max: usize) -> String {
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

pub(crate) fn strip_tags(html: &str) -> String {
    let no_style = STYLE_SCRIPT_RE.replace_all(html, " ");
    ANY_TAG_RE
        .replace_all(&no_style, " ")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

/// `[List] Subject` → `Subject` when the bracket names the publication.
pub(crate) fn clean_subject(subject: &str, publication: &str) -> String {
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

pub(crate) fn domain_of(address: &str) -> &str {
    address
        .rsplit('@')
        .next()
        .filter(|d| !d.is_empty())
        .unwrap_or("mail")
}

pub struct ParsedMail {
    pub html: Option<String>,
    pub text: Option<String>,
    pub inline_parts: Vec<crate::normalizer::InlineMailPart>,
    pub inline_part_issues: Vec<crate::normalizer::InlineMailIssue>,
    pub date: Option<String>,
    pub from_name: Option<String>,
    /// The `From:` address, whose domain keys the sender's learned extraction rules.
    pub from_address: Option<String>,
}

pub fn parse_mail(raw: &[u8]) -> ParsedMail {
    let Some(msg) = MessageParser::default().parse(raw) else {
        return ParsedMail {
            html: None,
            text: Some(String::from_utf8_lossy(raw).into_owned()),
            inline_parts: Vec::new(),
            inline_part_issues: Vec::new(),
            date: None,
            from_name: None,
            from_address: None,
        };
    };
    let html = msg
        .body_html(0)
        .map(|c| c.into_owned())
        .filter(|s| !s.trim().is_empty());
    let text = msg
        .body_text(0)
        .map(|c| c.into_owned())
        .filter(|s| !s.trim().is_empty());
    let date = msg.date().map(|d| d.to_rfc3339());
    let from_name = msg
        .from()
        .and_then(|a| a.first())
        .and_then(|a| a.name())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let from_address = msg
        .from()
        .and_then(|a| a.first())
        .and_then(|a| a.address())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.contains('@'));
    let (inline_parts, inline_part_issues) =
        super::inline::referenced_images(&msg, html.as_deref());
    ParsedMail {
        html,
        text,
        inline_parts,
        inline_part_issues,
        date,
        from_name,
        from_address,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_view_in_browser_links() {
        let html = r#"<table><tr><td><a href="https://x.substack.com/p/hi?utm=1&amp;r=2" style="c">View in browser</a></td></tr></table>"#;
        assert_eq!(
            find_web_version(html).as_deref(),
            Some("https://x.substack.com/p/hi?utm=1&r=2")
        );
        assert_eq!(
            find_web_version(r#"<a href="https://e.example/w">在浏览器中查看</a>"#).as_deref(),
            Some("https://e.example/w")
        );
        assert_eq!(
            find_web_version(r#"<a href="https://e.example/u"><span>Read it online</span></a>"#)
                .as_deref(),
            Some("https://e.example/u")
        );
        assert_eq!(
            find_web_version(r#"<a href="https://react.statuscode.com/issues/500">Read on the Web</a>"#)
                .as_deref(),
            Some("https://react.statuscode.com/issues/500")
        );
        assert_eq!(
            find_web_version(r#"<a href="https://e.example/unsub">Unsubscribe</a>"#),
            None
        );
        assert_eq!(
            find_web_version(r#"<a href="http://e.example/w">View online</a>"#),
            None,
            "plain http is not trusted as the original"
        );
        let ck_html = r#"<a href="https://76518bdd.click.convertkit-mail4.com/5quw/g3hn/aHR0cHM6Ly90aGlzd2Vla2lucmVhY3QuY29tL25ld3NsZXR0ZXI=" class="ck-link"><span>🌐 Read Online </span></a>"#;
        assert_eq!(
            find_web_version(ck_html).as_deref(),
            Some("https://thisweekinreact.com/newsletter")
        );
    }

    #[test]
    fn prefers_canonical_text_web_version_over_beehiiv_tracking_url() {
        let html = r#"<a href="https://link.mail.beehiiv.com/ss/c/u001.abc/h0/def">Read online</a>"#;
        let text = "You are reading a plain text version of this post. For the best experience, copy and paste this link in your browser to view the post online:\nhttps://www.theembeddedrustacean.com/p/the-embedded-rustacean-issue-87\n";
        assert_eq!(
            find_web_version_in_text(text).as_deref(),
            Some("https://www.theembeddedrustacean.com/p/the-embedded-rustacean-issue-87")
        );
        assert_eq!(
            find_best_web_version(Some(html), Some(text)).as_deref(),
            Some("https://www.theembeddedrustacean.com/p/the-embedded-rustacean-issue-87")
        );
        // Reject tracking links and unsubscribe links in plain text.
        assert_eq!(
            find_web_version_in_text("View the post online: https://link.mail.beehiiv.com/ss/c/abc"),
            None
        );
        assert_eq!(
            find_web_version_in_text("View the post online: https://example.com/unsubscribe/abc"),
            None
        );
        // Keep clean non-tracking HTML link over text fallback.
        let clean_html = r#"<a href="https://react.statuscode.com/issues/500">Read on the Web</a>"#;
        assert_eq!(
            find_best_web_version(Some(clean_html), Some(text)).as_deref(),
            Some("https://react.statuscode.com/issues/500")
        );
    }

    #[test]
    fn cleans_list_prefixes_only_when_they_name_the_publication() {
        assert_eq!(
            clean_subject("[Stratechery] The AI unbundling", "Stratechery"),
            "The AI unbundling"
        );
        assert_eq!(
            clean_subject("[Draft] Notes", "Stratechery"),
            "[Draft] Notes"
        );
        assert_eq!(clean_subject("  ", "x"), "(no subject)");
    }

    #[test]
    fn parses_multipart_mail() {
        let raw = b"From: \"Ann Writer\" <ann@example.com>\r\nSubject: Hello\r\nDate: Fri, 04 Dec 2026 13:39:06 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHi there\r\n--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hi <b>there</b></p>\r\n--b--\r\n";
        let p = parse_mail(raw);
        assert_eq!(
            p.html.as_deref().map(str::trim),
            Some("<p>Hi <b>there</b></p>")
        );
        assert_eq!(p.text.as_deref().map(str::trim), Some("Hi there"));
        assert_eq!(p.from_name.as_deref(), Some("Ann Writer"));
        assert!(p.date.unwrap().starts_with("2026-12-04T13:39:06"));
    }

    #[test]
    fn strips_markup_for_fallback_text() {
        assert_eq!(
            collapse(&strip_tags("<style>p{}</style><p>One&nbsp;<b>two</b></p>"), 50),
            "One two"
        );
        assert_eq!(collapse("a b c d", 3), "a b");
    }
}
