//! Resolve image Content-IDs against the same archived MIME message. Only copy
//! referenced, bounded raster data into the local normalizer request.

use crate::domains::media::sniff_image_type;
use crate::normalizer::{InlineMailIssue, InlineMailPart};
use base64::Engine;
use mail_parser::{Message, MessagePart, MimeHeaders};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const MAX_IMAGE: usize = 2 * 1024 * 1024;
const MAX_TOTAL: usize = 3 * 1024 * 1024;

// This only limits which bytes cross the bridge. The HTML extractor decides
// which images belong to the document and binds their CID to these parts.
static TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<!--.*?-->|<(?:script|style|template)\b.*?</(?:script|style|template)\s*>|<([a-z][a-z0-9:_-]*)((?:[^<>"']+|"[^"]*"|'[^']*')*)>"#).unwrap()
});
static ATTRIBUTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)\s+([a-z][a-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).unwrap()
});

fn cid(url: &str) -> Option<String> {
    let (scheme, id) = url.trim().split_once(':')?;
    if !scheme.eq_ignore_ascii_case("cid") || id.is_empty() {
        return None;
    }
    // Content-IDs use URL percent escapes, but '+' is a literal here.
    let escaped = format!("id={}", id.replace('+', "%2B").replace('&', "%26"));
    let (_, id) = url::form_urlencoded::parse(escaped.as_bytes()).next()?;
    Some(id.trim_matches(['<', '>']).to_string())
}

fn image_references(html: &str) -> Vec<String> {
    let mut refs = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |url: &str| {
        if let Some(id) = cid(url) {
            if seen.insert(id.clone()) {
                refs.push(id);
            }
        }
    };
    for tag in TAG.captures_iter(html) {
        let Some(name) = tag.get(1) else { continue };
        let image = name.as_str().eq_ignore_ascii_case("img");
        if !image && !name.as_str().eq_ignore_ascii_case("source") {
            continue;
        }
        for attr in ATTRIBUTE.captures_iter(&tag[2]) {
            let Some(value) = (2..=4).find_map(|i| attr.get(i)) else {
                continue;
            };
            match attr[1].to_ascii_lowercase().as_str() {
                "src" | "data-src" | "data-original" | "data-lazy-src" | "data-url"
                | "data-actualsrc"
                    if image =>
                {
                    add(value.as_str())
                }
                "srcset" | "data-srcset" => {
                    for entry in value.as_str().split(',') {
                        if let Some(url) = entry.split_whitespace().next() {
                            add(url);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    refs
}

fn raster(part: &MessagePart<'_>, remaining: usize) -> Result<&'static str, &'static str> {
    if part.is_encoding_problem {
        return Err("invalid-encoding");
    }
    let mime = ["png", "jpeg", "gif", "webp", "avif"]
        .into_iter()
        .find(|subtype| part.is_content_type("image", subtype))
        .ok_or("unsupported-mime")?;
    let bytes = part.contents();
    if bytes.len() > MAX_IMAGE {
        return Err("part-too-large");
    }
    if bytes.len() > remaining {
        return Err("total-budget");
    }
    let actual = sniff_image_type(bytes).ok_or("mime-mismatch")?;
    if actual.strip_prefix("image/") != Some(mime) {
        return Err("mime-mismatch");
    }
    Ok(actual)
}

pub(super) fn referenced_images(
    message: &Message<'_>,
    html: Option<&str>,
) -> (Vec<InlineMailPart>, Vec<InlineMailIssue>) {
    let mut parts = Vec::new();
    let mut issues = Vec::new();
    let Some(html) = html else {
        return (parts, issues);
    };
    let mut by_id = HashMap::new();
    for (i, part) in message.parts.iter().enumerate() {
        if let Some(id) = part.content_id() {
            by_id
                .entry(id.trim_matches(['<', '>']))
                .and_modify(|entry| *entry = None)
                .or_insert(Some(i));
        }
    }
    let mut remaining = MAX_TOTAL;
    for content_id in image_references(html) {
        let result = by_id
            .get(content_id.as_str())
            .ok_or("missing")
            .and_then(|index| index.ok_or("ambiguous"))
            .and_then(|index| {
                let part = &message.parts[index];
                raster(part, remaining).map(|mime| (index, mime, part.contents()))
            });
        match result {
            Ok((index, mime, bytes)) => {
                remaining -= bytes.len();
                let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
                parts.push(InlineMailPart {
                    part: index.to_string(),
                    content_id,
                    mime: mime.into(),
                    data: format!("data:{mime};base64,{encoded}"),
                });
            }
            Err(reason) => issues.push(InlineMailIssue {
                content_id,
                reason: reason.into(),
            }),
        }
    }
    if !issues.is_empty() {
        let mut omissions = HashMap::new();
        for issue in &issues {
            *omissions.entry(&issue.reason).or_insert(0usize) += 1;
        }
        tracing::debug!(target: "quire::mail", ?omissions, "Inline images omitted");
    }
    (parts, issues)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::mail::parse_mail;

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    #[test]
    fn only_referenced_raster_parts_cross_the_bridge() {
        let mut mail = concat!(
            "MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=\"b\"\r\n\r\n",
            "--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n",
            "<!-- <img src='cid:unused'> --><script>const a = '<img src=cid:unused>'</script>",
            "<IMG ALT=\" src='cid:unused'\" SRC='CID:a+b%40issue'><img src='cid:a+b@issue'>",
            "<img src=cid:missing><img src='cid:wrong'><img src='cid:vector'><img src='cid:dup'>\r\n"
        ).to_string();
        for (id, mime) in [
            ("a+b@issue", "image/png"),
            ("unused", "image/png"),
            ("wrong", "image/jpeg"),
            ("vector", "image/svg+xml"),
            ("dup", "image/png"),
            ("dup", "image/png"),
        ] {
            mail.push_str(&format!(
                "--b\r\nContent-Type: {mime}\r\nContent-ID: <{id}>\r\nContent-Transfer-Encoding: base64\r\n\r\n{PNG}\r\n"
            ));
        }
        mail.push_str("--b--\r\n");
        let parsed = parse_mail(mail.as_bytes());
        assert_eq!(parsed.inline_parts.len(), 1);
        let part = &parsed.inline_parts[0];
        assert_eq!(part.content_id, "a+b@issue");
        assert_eq!(part.data, format!("data:image/png;base64,{PNG}"));
        let reasons = parsed
            .inline_part_issues
            .iter()
            .map(|i| i.reason.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            reasons,
            ["missing", "mime-mismatch", "unsupported-mime", "ambiguous"]
        );
    }

    #[test]
    fn both_byte_limits_apply_to_decoded_mime_bytes() {
        use mail_parser::{MessageParser, PartType};
        let raw = b"Content-Type: image/png\r\n\r\n";
        let mut message = MessageParser::default().parse(raw).unwrap();
        let part = &mut message.parts[0];
        let png = base64::engine::general_purpose::STANDARD
            .decode(PNG)
            .unwrap();
        let len = png.len();
        part.body = PartType::Binary(png.into());
        assert_eq!(raster(part, len), Ok("image/png"));
        assert_eq!(raster(part, len - 1), Err("total-budget"));
        part.body = PartType::Binary(vec![0; MAX_IMAGE + 1].into());
        assert_eq!(raster(part, MAX_TOTAL), Err("part-too-large"));
    }
}
