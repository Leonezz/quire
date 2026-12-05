use crate::domains::materials::model::{Creator, MaterialMeta};
use crate::infra::net::on_site;
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;
use url::Url;

const ARXIV_ARCHIVES: &[&str] = &[
    "cs", "math", "stat", "physics", "q-bio", "q-fin", "econ", "eess", "astro-ph", "cond-mat",
    "gr-qc", "hep-ex", "hep-lat", "hep-ph", "hep-th", "math-ph", "nlin", "nucl-ex", "nucl-th",
    "quant-ph",
];

static ARXIV_CAT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([a-z-]+)(\.[A-Z]{2})?$").unwrap());
static ARXIV_BARE_INPUT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:arxiv:)?([A-Za-z.-]+)$").unwrap());
static ARXIV_LIST_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^https?://(?:www\.)?arxiv\.org/list/([A-Za-z.-]+)(?:/(?:recent|new|current|pastweek|\d{4}|\d{2}))?/?(?:[?#].*)?$",
    )
    .unwrap()
});
static ARXIV_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)arxiv\.org/(?:abs|pdf|html)/([a-z-]+/\d{7}|\d{4}\.\d{4,5})(?:v(\d+))?")
        .unwrap()
});
static ARXIV_VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)arxiv\.org/(?:abs|pdf|html)/([a-z-]+/\d{7}|\d{4}\.\d{4,5})v(\d+)").unwrap()
});
static ARXIV_ENTRY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<entry(?:\s[^>]*)?>(.*?)</entry>").unwrap());
static ARXIV_ENTRY_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<id>\s*([^<]+?)\s*</id>").unwrap());
static ARXIV_AUTHOR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<author(?:\s[^>]*)?>.*?<name>([^<]+)</name>.*?</author>").unwrap()
});
static ARXIV_SUMMARY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<summary(?:\s[^>]*)?>(.*?)</summary>").unwrap());
static ARXIV_PUBLISHED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<published>\s*([^<]+?)\s*</published>").unwrap());
static ARXIV_PRIMARY_CAT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"<arxiv:primary_category\b[^>]*\bterm="([^"]+)""#).unwrap());

pub fn is_arxiv_category(value: &str) -> bool {
    if let Some(caps) = ARXIV_CAT_RE.captures(value) {
        let archive = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        return ARXIV_ARCHIVES.contains(&archive);
    }
    false
}

pub fn arxiv_category_from_input(input: &str) -> Option<String> {
    let value = input.trim();
    if let Some(caps) = ARXIV_BARE_INPUT_RE.captures(value) {
        let cat = caps.get(1)?.as_str();
        if is_arxiv_category(cat) {
            return Some(cat.to_string());
        }
    }
    if let Some(caps) = ARXIV_LIST_URL_RE.captures(value) {
        let cat = caps.get(1)?.as_str();
        if is_arxiv_category(cat) {
            return Some(cat.to_string());
        }
    }
    None
}

pub fn arxiv_query_url(category: &str) -> String {
    format!(
        "https://export.arxiv.org/api/query?search_query=cat:{}&sortBy=submittedDate&sortOrder=descending&max_results=50",
        url::form_urlencoded::byte_serialize(category.as_bytes()).collect::<String>()
    )
}

pub fn arxiv_id_of(link: &str) -> Option<String> {
    ARXIV_ID_RE
        .captures(link)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
}

pub fn arxiv_version_of(link: &str) -> Option<u32> {
    ARXIV_VERSION_RE
        .captures(link)
        .and_then(|c| c.get(2))
        .and_then(|m| m.as_str().parse::<u32>().ok())
}

pub fn arxiv_id_of_url(url: &Url) -> Option<String> {
    let host = url.host_str()?;
    if on_site(host, &["arxiv.org"]) {
        arxiv_id_of(url.as_str())
    } else {
        None
    }
}

pub fn arxiv_rendering_version(id: &str, urls: &[&str], text: &str) -> Option<u32> {
    for u in urls {
        if arxiv_id_of(u).as_deref() == Some(id) {
            if let Some(v) = arxiv_version_of(u) {
                return Some(v);
            }
        }
    }
    let escaped = regex::escape(id);
    let stamp = Regex::new(&format!(r"{escaped}v(\d+)")).ok()?;
    stamp
        .captures_iter(text)
        .filter_map(|cap| {
            let full_start = cap.get(0)?.start();
            if full_start > 0 {
                let prev = text.as_bytes()[full_start - 1];
                if prev.is_ascii_alphanumeric() || prev == b'_' || prev == b'.' {
                    return None;
                }
            }
            cap.get(1)?.as_str().parse::<u32>().ok()
        })
        .max()
}

pub fn arxiv_entry_meta_of(bytes: &[u8]) -> HashMap<String, MaterialMeta> {
    let xml = String::from_utf8_lossy(bytes);
    let collapse = |s: &str| {
        s.replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };

    let mut out = HashMap::new();
    for cap in ARXIV_ENTRY_RE.captures_iter(&xml) {
        let entry = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let Some(id_raw) = ARXIV_ENTRY_ID_RE
            .captures(entry)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str())
        else {
            continue;
        };
        let Some(id) = arxiv_id_of(id_raw) else {
            continue;
        };
        let creators: Vec<Creator> = ARXIV_AUTHOR_RE
            .captures_iter(entry)
            .filter_map(|c| {
                let name = collapse(c.get(1)?.as_str());
                if name.is_empty() {
                    None
                } else {
                    Some(Creator {
                        role: "author".into(),
                        name,
                        given: None,
                        family: None,
                    })
                }
            })
            .collect();
        let abs = ARXIV_SUMMARY_RE
            .captures(entry)
            .and_then(|c| c.get(1))
            .map(|m| collapse(m.as_str()))
            .filter(|s| !s.is_empty());
        let published = ARXIV_PUBLISHED_RE
            .captures(entry)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().to_string());
        let category = ARXIV_PRIMARY_CAT_RE
            .captures(entry)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str());
        let extra = match category {
            Some(cat) => format!("arXiv: {id} [{cat}]"),
            None => format!("arXiv: {id}"),
        };
        out.insert(
            id.clone(),
            MaterialMeta {
                kind: Some("preprint".into()),
                arxiv_id: Some(id),
                publication: Some("arXiv".into()),
                creators: if creators.is_empty() {
                    None
                } else {
                    Some(creators)
                },
                r#abstract: abs,
                date: published,
                extra: Some(extra),
                ..Default::default()
            },
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_arxiv_categories_and_versions() {
        assert_eq!(arxiv_category_from_input("cs.CL").as_deref(), Some("cs.CL"));
        assert_eq!(
            arxiv_category_from_input("https://arxiv.org/list/cs.LG/recent").as_deref(),
            Some("cs.LG")
        );
        assert_eq!(
            arxiv_rendering_version(
                "2409.12345",
                &["https://arxiv.org/abs/2409.12345"],
                "arXiv:2409.12345v3 [cs.CL]"
            ),
            Some(3)
        );
    }
}
