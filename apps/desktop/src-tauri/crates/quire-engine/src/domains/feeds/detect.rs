use super::apple_podcasts::{detect_apple_podcast, is_audio_stream_url, parse_apple_podcast_url};
use super::arxiv::{
    arxiv_category_from_input, arxiv_paper_id_from_input, parse_arxiv_paper_url,
};
use super::model::SourceDetection;
use super::ruanyf_weekly::{is_weekly_url, WEEKLY_LOCATOR, WEEKLY_TITLE};
use crate::domains::youtube::{classify_youtube_url, detect_youtube_target_with_cookies};
use crate::infra::net::{assert_public_http_url, fetch_page, FetchError, FEED_ACCEPT};
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

static HTML_LINK_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<link\b[^>]*>").unwrap());
static LINK_REL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\brel\s*=\s*["']([^"']*)["']"#).unwrap());
static LINK_TYPE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\btype\s*=\s*["']([^"']*)["']"#).unwrap());
static LINK_HREF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\bhref\s*=\s*["']([^"']*)["']"#).unwrap());
static INDEX_HTML_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)index\.html?$").unwrap());
static XML_MEDIA_TYPE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:application/(?:rss|atom|rdf)\+xml|application/xml|text/xml)$").unwrap()
});
static FEED_ROOT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)^(?:\u{feff})?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--.*?-->\s*)*<(?:rss|feed|rdf:RDF)\b")
        .unwrap()
});
static FEED_TITLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<(?:channel|feed)\b[^>]*>.*?<title(?:\s[^>]*)?>(?:<!\[CDATA\[)?([^<\]]{1,300})")
        .unwrap()
});
static PODCAST_ENCLOSURE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)<enclosure\b[^>]*?(?:\btype\s*=\s*["']audio/|\burl\s*=\s*["'][^"']+\.(?:mp3|m4a|aac|ogg|opus|wav)(?:[?#][^"']*)?["'])"#,
    )
    .unwrap()
});
static CHANNEL_LINK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<channel\b[^>]*>.*?<link>\s*(https?://[^<\s]+)\s*</link>").unwrap()
});
static HTML_TITLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<title[^>]*>([^<]{1,300})</title>").unwrap());

pub fn alternate_feed_of(html: &str, base_url: &str) -> Option<String> {
    let end = html
        .char_indices()
        .nth(256 * 1024)
        .map(|(i, _)| i)
        .unwrap_or(html.len());
    let head = &html[..end];

    let mut candidates: Vec<(String, String)> = Vec::new();
    for m in HTML_LINK_TAG_RE.find_iter(head) {
        let tag = m.as_str();
        let rel = LINK_REL_RE
            .captures(tag)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().to_lowercase())
            .unwrap_or_default();
        if !rel.split_whitespace().any(|r| r == "alternate") {
            continue;
        }
        let mime = LINK_TYPE_RE
            .captures(tag)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().to_lowercase())
            .unwrap_or_default();
        let Some(href) = LINK_HREF_RE
            .captures(tag)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().to_string())
        else {
            continue;
        };
        if (mime == "application/atom+xml" || mime == "application/rss+xml") && !href.is_empty() {
            candidates.push((mime, href));
        }
    }
    let chosen = candidates
        .iter()
        .find(|(t, _)| t == "application/atom+xml")
        .or_else(|| candidates.first())?;
    let base = Url::parse(base_url).ok()?;
    base.join(&chosen.1).ok().map(|u| u.to_string())
}

fn is_feed_home(page_url: &str, feed_url: &str) -> bool {
    let (Ok(page), Ok(feed)) = (Url::parse(page_url), Url::parse(feed_url)) else {
        return false;
    };
    let home = INDEX_HTML_RE.replace(page.path(), "");
    if page.query().is_some() || !home.ends_with('/') {
        return false;
    }
    home == "/" || (feed.origin() == page.origin() && feed.path().starts_with(home.as_ref()))
}

pub async fn detect_source(
    client: &reqwest::Client,
    input: &str,
) -> Result<SourceDetection, FetchError> {
    detect_source_with_cookies(client, input, None).await
}

pub async fn detect_source_with_cookies(
    client: &reqwest::Client,
    input: &str,
    youtube_cookies: Option<&str>,
) -> Result<SourceDetection, FetchError> {
    let value = input.trim();
    if let Some(category) = arxiv_category_from_input(value) {
        return Ok(SourceDetection::Arxiv {
            title: format!("arXiv {category}"),
            category,
        });
    }
    if let Some((id, version)) = arxiv_paper_id_from_input(value) {
        let spec = match version {
            Some(v) => format!("{id}v{v}"),
            None => id,
        };
        return Ok(SourceDetection::Page {
            url: format!("https://arxiv.org/abs/{spec}"),
            feed: None,
        });
    }
    let normalized = if value.starts_with("http://")
        || value.starts_with("https://")
        || value.to_lowercase().starts_with("http")
    {
        value.to_string()
    } else {
        format!("https://{value}")
    };
    let url = assert_public_http_url(&normalized)?;
    if parse_arxiv_paper_url(&url).is_some() {
        return Ok(SourceDetection::Page {
            url: url.to_string(),
            feed: None,
        });
    }
    if is_weekly_url(&url) {
        return Ok(SourceDetection::Feed {
            url: WEEKLY_LOCATOR.into(),
            title: Some(WEEKLY_TITLE.into()),
        });
    }
    if let Some(apple) = parse_apple_podcast_url(url.as_str()) {
        return detect_apple_podcast(client, &apple, url.as_str()).await;
    }
    if let Some(yt_target) = classify_youtube_url(&url) {
        return detect_youtube_target_with_cookies(client, yt_target, youtube_cookies).await;
    }
    if is_audio_stream_url(&url) {
        let seg_title = url
            .path_segments()
            .and_then(|mut s| s.next_back())
            .map(String::from)
            .filter(|s| !s.is_empty());
        return Ok(SourceDetection::Episode {
            url: url.to_string(),
            media_kind: "audio".into(),
            title: seg_title,
            duration_sec: None,
            feed: None,
            feed_title: None,
        });
    }
    let page = fetch_page(client, &url, FEED_ACCEPT).await?;
    let head_len = page.bytes.len().min(64 * 1024);
    let head = String::from_utf8_lossy(&page.bytes[..head_len]);
    let head_256 = String::from_utf8_lossy(&page.bytes[..page.bytes.len().min(256 * 1024)]);

    if XML_MEDIA_TYPE_RE.is_match(&page.media_type) || FEED_ROOT_RE.is_match(&head) {
        let title = FEED_TITLE_RE
            .captures(&head)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty());
        if PODCAST_ENCLOSURE_RE.is_match(&head_256) {
            let site_url = CHANNEL_LINK_RE
                .captures(&head_256)
                .and_then(|c| c.get(1))
                .and_then(|m| assert_public_http_url(m.as_str()).ok().map(|u| u.to_string()));
            return Ok(SourceDetection::Podcast {
                url: page.final_url,
                title,
                site_url,
            });
        }
        return Ok(SourceDetection::Feed {
            url: page.final_url,
            title,
        });
    }

    if let Some(alt) = alternate_feed_of(&head_256, &page.final_url) {
        if !is_feed_home(&page.final_url, &alt) {
            let feed = assert_public_http_url(&alt).ok().map(|u| u.to_string());
            return Ok(SourceDetection::Page {
                url: page.final_url,
                feed,
            });
        }
        assert_public_http_url(&alt)?;
        let title = HTML_TITLE_RE
            .captures(&head)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty());
        return Ok(SourceDetection::Feed { url: alt, title });
    }
    Ok(SourceDetection::Page {
        url: page.final_url,
        feed: None,
    })
}

pub fn subscription_of(detection: &SourceDetection) -> Option<(String, String, String)> {
    match detection {
        SourceDetection::Arxiv { category, title } => {
            Some(("arxiv".into(), category.clone(), title.clone()))
        }
        SourceDetection::Feed { url, title } => {
            let fallback = Url::parse(url)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| url.clone());
            Some(("feed".into(), url.clone(), title.clone().unwrap_or(fallback)))
        }
        SourceDetection::Podcast { url, title, .. } => {
            let fallback = Url::parse(url)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| url.clone());
            Some((
                "podcast".into(),
                url.clone(),
                title.clone().unwrap_or(fallback),
            ))
        }
        SourceDetection::Youtube { url, title, .. } => Some((
            "youtube".into(),
            url.clone(),
            title.clone().unwrap_or_else(|| "YouTube channel".into()),
        )),
        SourceDetection::Page {
            feed: Some(feed), ..
        } => {
            let fallback = Url::parse(feed)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| feed.clone());
            Some(("feed".into(), feed.clone(), fallback))
        }
        SourceDetection::Episode {
            media_kind,
            feed: Some(feed),
            feed_title,
            ..
        } => {
            let fallback = Url::parse(feed)
                .ok()
                .and_then(|u| u.host_str().map(String::from))
                .unwrap_or_else(|| feed.clone());
            let kind = if media_kind == "audio" {
                "podcast"
            } else if feed.contains("youtube.com/feeds/videos.xml") {
                "youtube"
            } else {
                "feed"
            };
            let title = feed_title
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(fallback);
            Some((kind.into(), feed.clone(), title))
        }
        SourceDetection::Page { feed: None, .. }
        | SourceDetection::Episode { feed: None, .. } => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn short_circuits_arxiv_paper_urls_ids_and_rss_without_network() {
        let client = reqwest::Client::new();
        assert_eq!(
            detect_source(&client, "https://arxiv.org/abs/2612.25141")
                .await
                .unwrap(),
            SourceDetection::Page {
                url: "https://arxiv.org/abs/2612.25141".into(),
                feed: None,
            }
        );
        assert_eq!(
            detect_source(&client, "https://arxiv.org/pdf/2612.25141.pdf")
                .await
                .unwrap(),
            SourceDetection::Page {
                url: "https://arxiv.org/pdf/2612.25141.pdf".into(),
                feed: None,
            }
        );
        assert_eq!(
            detect_source(&client, "arxiv:2612.25141")
                .await
                .unwrap(),
            SourceDetection::Page {
                url: "https://arxiv.org/abs/2612.25141".into(),
                feed: None,
            }
        );
        assert_eq!(
            detect_source(&client, "cs.cl").await.unwrap(),
            SourceDetection::Arxiv {
                category: "cs.CL".into(),
                title: "arXiv cs.CL".into(),
            }
        );
        assert_eq!(
            detect_source(&client, "https://rss.arxiv.org/rss/cs.CL")
                .await
                .unwrap(),
            SourceDetection::Arxiv {
                category: "cs.CL".into(),
                title: "arXiv cs.CL".into(),
            }
        );
    }
}
