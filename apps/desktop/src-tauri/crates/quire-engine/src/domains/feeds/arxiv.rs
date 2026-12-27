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
const LEGACY_ARXIV_ARCHIVES: &[&str] = &[
    "acc-phys", "adap-org", "alg-geom", "ao-sci", "atom-ph", "bayes-an", "chao-dyn", "chem-ph",
    "cmp-lg", "comp-gas", "dg-ga", "funct-an", "mtrl-th", "patt-sol", "plasm-ph", "q-alg",
    "solv-int", "supr-con",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArxivUrlKind {
    Abs,
    Html,
    Pdf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArxivPaperTarget {
    pub id: String,
    pub version: Option<u32>,
    pub kind: ArxivUrlKind,
    pub prefer_ar5iv: bool,
}

impl ArxivPaperTarget {
    pub fn identity_key(&self) -> String {
        match self.version {
            Some(version) => format!("arxiv:{}:v{version}", self.id),
            None => format!("arxiv:{}:latest", self.id),
        }
    }

    pub fn versioned_id(&self) -> String {
        match self.version {
            Some(v) => format!("{}v{v}", self.id),
            None => self.id.clone(),
        }
    }

    pub fn abs_url(&self) -> String {
        format!("https://arxiv.org/abs/{}", self.versioned_id())
    }

    pub fn html_url(&self) -> String {
        format!("https://arxiv.org/html/{}", self.versioned_id())
    }

    pub fn ar5iv_html_url(&self) -> String {
        format!("https://ar5iv.labs.arxiv.org/html/{}", self.versioned_id())
    }

    pub fn pdf_url(&self) -> String {
        format!("https://arxiv.org/pdf/{}", self.versioned_id())
    }
}

static ARXIV_CAT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^([a-z-]+)(?:\.([a-z-]+))?$").unwrap());
static ARXIV_LONG_SUBCAT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z]{3,}(?:-[a-z]+)?$").unwrap());
static ARXIV_BARE_INPUT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:arxiv:\s*)?([A-Za-z.-]+)$").unwrap());
static ARXIV_LIST_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^https?://(?:(?:www|export)\.)?arxiv\.org/list/([A-Za-z.-]+)(?:/(?:recent|new|current|pastweek|\d{4}|\d{2}))?/?(?:[?#].*)?$",
    )
    .unwrap()
});
static ARXIV_RSS_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^https?://(?:(?:www|export|rss)\.)?arxiv\.org/rss/([A-Za-z.-]+)/?(?:[?#].*)?$")
        .unwrap()
});
static ARXIV_URL_PAPER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^/(abs|pdf|html)/([a-z-]+/\d{7}|\d{4}\.\d{4,5})(?:v(\d+))?(?:\.pdf)?/?$")
        .unwrap()
});
static ARXIV_PAPER_INPUT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:arxiv:\s*)?(\d{4}\.\d{4,5}|([a-z-]+)/\d{7})(?:v(\d+))?$").unwrap()
});
static ARXIV_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:arxiv\.org|ar5iv\.org)/(?:abs|pdf|html)/([a-z-]+/\d{7}|\d{4}\.\d{4,5})(?:v(\d+))?",
    )
    .unwrap()
});
static ARXIV_VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:arxiv\.org|ar5iv\.org)/(?:abs|pdf|html)/([a-z-]+/\d{7}|\d{4}\.\d{4,5})v(\d+)")
        .unwrap()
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

pub fn normalize_arxiv_category(value: &str) -> Option<String> {
    let caps = ARXIV_CAT_RE.captures(value.trim())?;
    let archive = caps.get(1)?.as_str().to_ascii_lowercase();
    if !ARXIV_ARCHIVES.contains(&archive.as_str()) {
        return None;
    }
    let Some(sub) = caps.get(2).map(|m| m.as_str()) else {
        return Some(archive);
    };
    if sub.len() == 2 && sub.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Some(format!("{archive}.{}", sub.to_ascii_uppercase()));
    }
    let sub_lower = sub.to_ascii_lowercase();
    if (archive == "cond-mat" || archive == "physics") && ARXIV_LONG_SUBCAT_RE.is_match(&sub_lower)
    {
        return Some(format!("{archive}.{sub_lower}"));
    }
    None
}

pub fn is_arxiv_category(value: &str) -> bool {
    normalize_arxiv_category(value).is_some()
}

pub fn arxiv_category_from_input(input: &str) -> Option<String> {
    let value = input.trim();
    if let Some(caps) = ARXIV_BARE_INPUT_RE.captures(value) {
        if let Some(cat) = normalize_arxiv_category(caps.get(1)?.as_str()) {
            return Some(cat);
        }
    }
    if let Some(caps) = ARXIV_LIST_URL_RE.captures(value) {
        if let Some(cat) = normalize_arxiv_category(caps.get(1)?.as_str()) {
            return Some(cat);
        }
    }
    if let Some(caps) = ARXIV_RSS_URL_RE.captures(value) {
        if let Some(cat) = normalize_arxiv_category(caps.get(1)?.as_str()) {
            return Some(cat);
        }
    }
    None
}

pub fn parse_arxiv_paper_url(url: &Url) -> Option<ArxivPaperTarget> {
    let host = url.host_str()?;
    if !on_site(host, &["arxiv.org", "ar5iv.org"]) {
        return None;
    }
    let caps = ARXIV_URL_PAPER_RE.captures(url.path())?;
    let kind = match caps.get(1)?.as_str().to_ascii_lowercase().as_str() {
        "abs" => ArxivUrlKind::Abs,
        "html" => ArxivUrlKind::Html,
        "pdf" => ArxivUrlKind::Pdf,
        _ => return None,
    };
    let id = caps.get(2)?.as_str().to_ascii_lowercase();
    let version = caps.get(3).and_then(|m| m.as_str().parse::<u32>().ok());
    let host_lower = host.to_ascii_lowercase();
    let prefer_ar5iv =
        on_site(&host_lower, &["ar5iv.org"]) || host_lower == "ar5iv.labs.arxiv.org";
    Some(ArxivPaperTarget {
        id,
        version,
        kind,
        prefer_ar5iv,
    })
}

pub fn arxiv_paper_id_from_input(input: &str) -> Option<(String, Option<u32>)> {
    let caps = ARXIV_PAPER_INPUT_RE.captures(input.trim())?;
    if let Some(archive_match) = caps.get(2) {
        let archive = archive_match.as_str().to_ascii_lowercase();
        if !ARXIV_ARCHIVES.contains(&archive.as_str())
            && !LEGACY_ARXIV_ARCHIVES.contains(&archive.as_str())
        {
            return None;
        }
    }
    let id = caps.get(1)?.as_str().to_ascii_lowercase();
    let version = caps.get(3).and_then(|m| m.as_str().parse::<u32>().ok());
    Some((id, version))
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
    if on_site(host, &["arxiv.org", "ar5iv.org"]) {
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

    #[test]
    fn parses_paper_urls_bare_ids_and_broadened_categories() {
        let abs = parse_arxiv_paper_url(&Url::parse("https://arxiv.org/abs/2612.25141v2").unwrap())
            .unwrap();
        assert_eq!(
            abs,
            ArxivPaperTarget {
                id: "2612.25141".into(),
                version: Some(2),
                kind: ArxivUrlKind::Abs,
                prefer_ar5iv: false,
            }
        );
        assert_eq!(abs.html_url(), "https://arxiv.org/html/2612.25141v2");
        assert_eq!(
            abs.ar5iv_html_url(),
            "https://ar5iv.labs.arxiv.org/html/2612.25141v2"
        );
        assert_eq!(abs.pdf_url(), "https://arxiv.org/pdf/2612.25141v2");

        let pdf_ext =
            parse_arxiv_paper_url(&Url::parse("https://export.arxiv.org/pdf/2612.25141.pdf").unwrap())
                .unwrap();
        assert_eq!(pdf_ext.kind, ArxivUrlKind::Pdf);
        assert_eq!(pdf_ext.id, "2612.25141");
        assert_eq!(pdf_ext.version, None);

        let html =
            parse_arxiv_paper_url(&Url::parse("https://ar5iv.labs.arxiv.org/html/2409.12345").unwrap())
                .unwrap();
        assert_eq!(html.kind, ArxivUrlKind::Html);
        assert!(html.prefer_ar5iv);

        let ar5iv_org =
            parse_arxiv_paper_url(&Url::parse("https://ar5iv.org/html/1706.03762").unwrap())
                .unwrap();
        assert_eq!(ar5iv_org.id, "1706.03762");
        assert!(ar5iv_org.prefer_ar5iv);
        assert_eq!(
            arxiv_id_of_url(&Url::parse("https://ar5iv.org/html/1706.03762").unwrap()).as_deref(),
            Some("1706.03762")
        );

        let legacy =
            parse_arxiv_paper_url(&Url::parse("https://arxiv.org/abs/HEP-TH/9901001").unwrap())
                .unwrap();
        assert_eq!(legacy.id, "hep-th/9901001");

        assert!(parse_arxiv_paper_url(&Url::parse("https://arxiv.org/list/cs.CL/recent").unwrap()).is_none());
        assert!(parse_arxiv_paper_url(&Url::parse("https://notarxiv.org/abs/2612.25141").unwrap()).is_none());

        assert_eq!(
            arxiv_paper_id_from_input("2612.25141"),
            Some(("2612.25141".into(), None))
        );
        assert_eq!(
            arxiv_paper_id_from_input("arxiv:2612.25141v2"),
            Some(("2612.25141".into(), Some(2)))
        );
        assert_eq!(
            arxiv_paper_id_from_input("hep-th/9901001"),
            Some(("hep-th/9901001".into(), None))
        );
        assert_eq!(arxiv_paper_id_from_input("foo/1234567"), None);

        assert_eq!(arxiv_category_from_input("cs.cl").as_deref(), Some("cs.CL"));
        assert_eq!(
            arxiv_category_from_input("cond-mat.mtrl-sci").as_deref(),
            Some("cond-mat.mtrl-sci")
        );
        assert_eq!(
            arxiv_category_from_input("physics.soc-ph").as_deref(),
            Some("physics.soc-ph")
        );
        assert_eq!(
            arxiv_category_from_input("https://rss.arxiv.org/rss/cs.CL").as_deref(),
            Some("cs.CL")
        );
        assert_eq!(
            arxiv_category_from_input("https://arxiv.org/list/cs.ai/recent").as_deref(),
            Some("cs.AI")
        );
    }
}
