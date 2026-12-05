use crate::infra::ids::id_for;
use url::Url;

const TRACKING_PARAMS: &[&str] = &[
    "ref", "ref_src", "fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid", "igshid",
    "_hsenc", "_hsmi", "mkt_tok", "yclid", "spm", "share",
];

pub fn on_site(hostname: &str, sites: &[&str]) -> bool {
    sites
        .iter()
        .any(|s| hostname == *s || hostname.ends_with(&format!(".{s}")))
}

fn is_tracking_param(name: &str, hostname: &str) -> bool {
    if name == "ref" {
        return !on_site(hostname, &["github.com", "gitlab.com"]);
    }
    if TRACKING_PARAMS.contains(&name) || name.starts_with("utm_") {
        return true;
    }
    if name == "s" {
        return on_site(hostname, &["x.com", "twitter.com"]);
    }
    if name == "si" {
        return on_site(hostname, &["youtube.com", "youtu.be", "spotify.com"]);
    }
    false
}

pub fn canonical_url_of(url: &Url) -> String {
    let mut page = url.clone();
    page.set_fragment(None);
    let host = page.host_str().unwrap_or("").to_string();
    if let Some(q) = page.query() {
        let pairs: Vec<&str> = q.split('&').collect();
        let kept: Vec<&str> = pairs
            .iter()
            .copied()
            .filter(|pair| {
                let name = pair.split('=').next().unwrap_or("");
                !is_tracking_param(name, &host)
            })
            .collect();
        if kept.len() < pairs.len() {
            if kept.is_empty() {
                page.set_query(None);
            } else {
                page.set_query(Some(&kept.join("&")));
            }
        }
    }
    page.to_string()
}

pub fn material_id_of(url: &Url) -> String {
    id_for(&canonical_url_of(url))
}

pub fn stored_ids_of(url: &Url) -> Vec<String> {
    let mut page = url.clone();
    page.set_fragment(None);
    let first = material_id_of(url);
    let second = id_for(page.as_str());
    if first == second {
        vec![first]
    } else {
        vec![first, second]
    }
}

pub fn canonical_link_of(href: Option<&str>, page_url: &str) -> Option<String> {
    let href = href?;
    let page = Url::parse(page_url).ok()?;
    let canonical = page.join(href).ok()?;
    if canonical.scheme() != "https" && canonical.scheme() != "http" {
        return None;
    }
    let page_host = page.host_str()?.trim_start_matches("www.");
    let can_host = canonical.host_str()?.trim_start_matches("www.");
    let same_site = can_host == page_host
        || can_host.ends_with(&format!(".{page_host}"))
        || page_host.ends_with(&format!(".{can_host}"));
    if canonical.path() == "/" || !same_site {
        return None;
    }
    let named = canonical_url_of(&canonical);
    if named == canonical_url_of(&page) {
        None
    } else {
        Some(named)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::net::assert_public_http_url;

    #[test]
    fn blocks_private_and_loopback_urls_and_strips_tracking() {
        assert!(assert_public_http_url("http://127.0.0.1:8080/a").is_err());
        assert!(assert_public_http_url("http://localhost/a").is_err());
        assert!(assert_public_http_url("http://192.168.1.10/a").is_err());
        assert!(assert_public_http_url("http://169.254.169.254/latest").is_err());
        assert!(assert_public_http_url("https://user:pass@example.com/a").is_err());

        let u =
            assert_public_http_url("https://example.com/post?utm_source=rss&id=42#top").unwrap();
        assert_eq!(canonical_url_of(&u), "https://example.com/post?id=42");
    }
}
