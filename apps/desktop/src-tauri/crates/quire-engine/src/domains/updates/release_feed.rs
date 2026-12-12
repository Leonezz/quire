use crate::error::{EngineError, EngineResult};
use regex::Regex;
use serde::Deserialize;
use std::cmp::Ordering;
use std::sync::LazyLock;

static SEMVER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$").unwrap()
});
static STRIP_SCRIPTS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<(?:script|style)\b[^>]*>.*?</(?:script|style)>").unwrap());
static BR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<br\s*/?>").unwrap());
static LI_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<li\b[^>]*>").unwrap());
static BLOCKS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</(?:p|div|li|h[1-6]|ul|ol|blockquote|pre|tr)>").unwrap());
static NO_TAGS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
static CLEAN_LINES_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]*\n[ \t]*").unwrap());
static COLLAPSE_NL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n{3,}").unwrap());

static FEED_ROOT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^(?:\u{feff})?\s*(?:<\?xml[^>]*\?>\s*)?<feed\b").unwrap());
static ENTRY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<entry\b[^>]*>(.*?)</entry>").unwrap());
static ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<id\b[^>]*>(.*?)</id>").unwrap());
static TITLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<title\b[^>]*>(.*?)</title>").unwrap());
static CONTENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<content\b[^>]*>(.*?)</content>").unwrap());
static LINK_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<link\b([^>]*?)/?>").unwrap());
static REL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\brel="([^"]*)""#).unwrap());
static HREF_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\bhref="([^"]*)""#).unwrap());

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreId {
    Num(u64),
    Str(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<PreId>,
}

pub fn parse_semver(text: &str) -> Option<SemVer> {
    let caps = SEMVER_RE.captures(text.trim())?;
    let major = caps.get(1)?.as_str().parse::<u64>().ok()?;
    let minor = caps.get(2)?.as_str().parse::<u64>().ok()?;
    let patch = caps.get(3)?.as_str().parse::<u64>().ok()?;
    let mut prerelease = Vec::new();
    if let Some(tail) = caps.get(4).map(|m| m.as_str()) {
        for part in tail.split('.') {
            if part.is_empty() {
                return None;
            }
            if part.bytes().all(|b| b.is_ascii_digit()) {
                prerelease.push(PreId::Num(part.parse::<u64>().ok()?));
            } else {
                prerelease.push(PreId::Str(part.to_string()));
            }
        }
    }
    Some(SemVer {
        major,
        minor,
        patch,
        prerelease,
    })
}

pub fn compare_semver(a: &SemVer, b: &SemVer) -> Ordering {
    match a.major.cmp(&b.major) {
        Ordering::Equal => {}
        ord => return ord,
    }
    match a.minor.cmp(&b.minor) {
        Ordering::Equal => {}
        ord => return ord,
    }
    match a.patch.cmp(&b.patch) {
        Ordering::Equal => {}
        ord => return ord,
    }
    if a.prerelease.is_empty() && b.prerelease.is_empty() {
        return Ordering::Equal;
    }
    if a.prerelease.is_empty() {
        return Ordering::Greater;
    }
    if b.prerelease.is_empty() {
        return Ordering::Less;
    }
    for (left, right) in a.prerelease.iter().zip(b.prerelease.iter()) {
        let ord = match (left, right) {
            (PreId::Num(x), PreId::Num(y)) => x.cmp(y),
            (PreId::Num(_), PreId::Str(_)) => Ordering::Less,
            (PreId::Str(_), PreId::Num(_)) => Ordering::Greater,
            (PreId::Str(x), PreId::Str(y)) => x.cmp(y),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    a.prerelease.len().cmp(&b.prerelease.len())
}

pub fn format_semver(v: &SemVer) -> String {
    let base = format!("{}.{}.{}", v.major, v.minor, v.patch);
    if v.prerelease.is_empty() {
        base
    } else {
        let tail: Vec<String> = v
            .prerelease
            .iter()
            .map(|p| match p {
                PreId::Num(n) => n.to_string(),
                PreId::Str(s) => s.clone(),
            })
            .collect();
        format!("{base}-{}", tail.join("."))
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct GithubRelease {
    pub tag_name: String,
    pub html_url: String,
    pub body: Option<String>,
    pub draft: Option<bool>,
}

fn decode_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

pub fn html_to_plain_text(html: &str) -> String {
    let strip_scripts = STRIP_SCRIPTS_RE.replace_all(html, "");
    let ws = strip_scripts
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let br = BR_RE.replace_all(&ws, "\n");
    let li = LI_RE.replace_all(&br, "- ");
    let blocks = BLOCKS_RE.replace_all(&li, "\n");
    let no_tags = NO_TAGS_RE.replace_all(&blocks, "");
    let decoded = decode_entities(&no_tags);
    let clean_lines = CLEAN_LINES_RE.replace_all(&decoded, "\n");
    COLLAPSE_NL_RE
        .replace_all(&clean_lines, "\n\n")
        .trim()
        .to_string()
}

pub fn parse_release_feed(xml: &str) -> EngineResult<Vec<GithubRelease>> {
    if !FEED_ROOT_RE.is_match(xml) {
        return Err(EngineError::validation(
            "The releases feed is not an Atom document.",
        ));
    }

    let mut entries_count = 0usize;
    let mut releases = Vec::new();
    for cap in ENTRY_RE.captures_iter(xml) {
        entries_count += 1;
        let entry = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let id_text = ID_RE
            .captures(entry)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim());
        let tag = id_text
            .and_then(|id| {
                id.rsplit('/')
                    .next()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(decode_entities)
            .or_else(|| {
                TITLE_RE
                    .captures(entry)
                    .and_then(|c| c.get(1))
                    .map(|m| decode_entities(m.as_str().trim()))
                    .filter(|s| !s.is_empty())
            });
        let mut alt_url = None;
        for lcap in LINK_RE.captures_iter(entry) {
            let attrs = lcap.get(1).map(|m| m.as_str()).unwrap_or("");
            let rel = REL_RE
                .captures(attrs)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str());
            if rel.is_some() && rel != Some("alternate") {
                continue;
            }
            if let Some(h) = HREF_RE
                .captures(attrs)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str())
            {
                if !h.is_empty() {
                    alt_url = Some(decode_entities(h));
                    break;
                }
            }
        }
        let (Some(tag_name), Some(html_url)) = (tag, alt_url) else {
            continue;
        };
        let body = CONTENT_RE
            .captures(entry)
            .and_then(|c| c.get(1))
            .map(|m| html_to_plain_text(&decode_entities(m.as_str().trim())));
        releases.push(GithubRelease {
            tag_name,
            html_url,
            body,
            draft: Some(false),
        });
    }
    if entries_count > 0 && releases.is_empty() {
        return Err(EngineError::validation(
            "The releases feed has entries, but none names a release tag and page.",
        ));
    }
    Ok(releases)
}

pub fn pick_latest_release(releases: &[GithubRelease]) -> Option<(SemVer, GithubRelease)> {
    let mut best: Option<(SemVer, GithubRelease)> = None;
    for r in releases {
        if r.draft == Some(true) {
            continue;
        }
        let Some(ver) = parse_semver(&r.tag_name) else {
            continue;
        };
        let replace = match &best {
            Some((b_ver, _)) => compare_semver(&ver, b_ver) == Ordering::Greater,
            None => true,
        };
        if replace {
            best = Some((ver, r.clone()));
        }
    }
    best
}

pub fn installer_asset(platform: &str, arch: &str, version: &str) -> Option<String> {
    if platform == "darwin" && (arch == "arm64" || arch == "x64") {
        Some(format!("Quire-{version}-{arch}.dmg"))
    } else {
        None
    }
}

pub fn zip_asset(platform: &str, arch: &str, version: &str) -> Option<String> {
    if platform == "darwin" && (arch == "arm64" || arch == "x64") {
        Some(format!("Quire-{version}-{arch}.zip"))
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacManifestEntry {
    pub sha512: String,
    pub size: Option<u64>,
}

fn unquote_yaml(s: &str) -> &str {
    let trimmed = s.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

/// Parses an entry for `file_name` from the legacy `latest-mac.yml` feed.
pub fn parse_mac_manifest_entry(yml: &str, file_name: &str) -> Option<MacManifestEntry> {
    let mut in_files = false;
    let mut cur_url: Option<String> = None;
    let mut cur_sha512: Option<String> = None;
    let mut cur_size: Option<u64> = None;

    let flush = |url: &Option<String>, sha: &Option<String>, size: &Option<u64>| {
        if url.as_deref() == Some(file_name) {
            sha.as_ref()
                .filter(|s| !s.is_empty())
                .map(|s| MacManifestEntry {
                    sha512: s.clone(),
                    size: *size,
                })
        } else {
            None
        }
    };

    for raw_line in yml.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();
        if indent == 0 {
            if let Some(found) = flush(&cur_url, &cur_sha512, &cur_size) {
                return Some(found);
            }
            cur_url = None;
            cur_sha512 = None;
            cur_size = None;
            in_files = trimmed == "files:";
            continue;
        }
        if !in_files {
            continue;
        }
        let kv = if let Some(rest) = trimmed.strip_prefix("- ") {
            if let Some(found) = flush(&cur_url, &cur_sha512, &cur_size) {
                return Some(found);
            }
            cur_url = None;
            cur_sha512 = None;
            cur_size = None;
            rest.trim()
        } else {
            trimmed
        };
        if let Some((key, val)) = kv.split_once(':') {
            let val = unquote_yaml(val);
            match key.trim() {
                "url" => cur_url = Some(val.to_string()),
                "sha512" => cur_sha512 = Some(val.to_string()),
                "size" => cur_size = val.parse::<u64>().ok(),
                _ => {}
            }
        }
    }

    flush(&cur_url, &cur_sha512, &cur_size)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_latest_mac_yml_entries() {
        let yml = r#"
version: 0.2.0-alpha.5
files:
  - url: Quire-0.2.0-alpha.5-x64.zip
    sha512: abc123==
    size: 11111
  - url: "Quire-0.2.0-alpha.5-arm64.zip"
    sha512: 'xyz789=='
    size: 22222
path: Quire-0.2.0-alpha.5-x64.zip
sha512: abc123==
releaseDate: "2026-12-05T00:00:00.000Z"
"#;
        let arm = parse_mac_manifest_entry(yml, "Quire-0.2.0-alpha.5-arm64.zip").unwrap();
        assert_eq!(arm.sha512, "xyz789==");
        assert_eq!(arm.size, Some(22222));

        let x64 = parse_mac_manifest_entry(yml, "Quire-0.2.0-alpha.5-x64.zip").unwrap();
        assert_eq!(x64.sha512, "abc123==");
        assert_eq!(x64.size, Some(11111));

        assert!(parse_mac_manifest_entry(yml, "Quire-0.2.0-alpha.5-arm64.dmg").is_none());
    }

    #[test]
    fn compares_prerelease_semver_and_parses_atom_feed() {
        let a6 = parse_semver("v0.1.0-alpha.6").unwrap();
        let t1 = parse_semver("0.2.0-tauri.1").unwrap();
        assert_eq!(compare_semver(&t1, &a6), Ordering::Greater);

        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>tag:github.com,2008:Repository/1/v0.1.0-alpha.6</id>
            <link rel="alternate" type="text/html" href="https://github.com/Leonezz/quire/releases/tag/v0.1.0-alpha.6"/>
            <title>Quire 0.1.0-alpha.6</title>
            <content type="html">&lt;p&gt;Faster startup&lt;/p&gt;</content>
          </entry>
        </feed>"#;
        let releases = parse_release_feed(xml).unwrap();
        assert_eq!(releases.len(), 1);
        assert_eq!(releases[0].tag_name, "v0.1.0-alpha.6");
        assert_eq!(releases[0].body.as_deref(), Some("Faster startup"));
    }
}
