use url::Url;

/// Rewrites a GitHub `blob` Markdown URL (`https://github.com/{owner}/{repo}/blob/{ref}/{path}.md`)
/// to its `raw.githubusercontent.com` URL so Quire fetches and parses the raw Markdown AST directly.
pub fn github_raw_markdown_url(url: &Url) -> Option<Url> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "github.com" && host != "www.github.com" {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.collect();
    // Expect: [owner, repo, "blob", ref, path...]
    if segments.len() < 5 || segments[2] != "blob" {
        return None;
    }
    if segments.iter().take(4).any(|s| s.is_empty()) {
        return None;
    }
    let last = segments.last()?;
    let lower_last = last.to_ascii_lowercase();
    if !lower_last.ends_with(".md") && !lower_last.ends_with(".markdown") {
        return None;
    }
    let owner = segments[0];
    let repo = segments[1];
    let git_ref = segments[3];
    let file_path = segments[4..].join("/");
    if file_path.is_empty() {
        return None;
    }
    Url::parse(&format!(
        "https://raw.githubusercontent.com/{owner}/{repo}/{git_ref}/{file_path}"
    ))
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_github_blob_markdown_urls_to_raw() {
        let u = Url::parse("https://github.com/ruanyf/weekly/blob/master/docs/issue-423.md?plain=1#L5")
            .unwrap();
        assert_eq!(
            github_raw_markdown_url(&u).unwrap().as_str(),
            "https://raw.githubusercontent.com/ruanyf/weekly/master/docs/issue-423.md"
        );

        let upper = Url::parse("https://github.com/org/repo/blob/main/README.MARKDOWN").unwrap();
        assert_eq!(
            github_raw_markdown_url(&upper).unwrap().as_str(),
            "https://raw.githubusercontent.com/org/repo/main/README.MARKDOWN"
        );
    }

    #[test]
    fn ignores_non_blob_or_non_markdown_github_urls() {
        for raw in [
            "https://github.com/ruanyf/weekly",
            "https://github.com/ruanyf/weekly/tree/master/docs",
            "https://github.com/ruanyf/weekly/blob/master/src/main.rs",
            "https://gitlab.com/org/repo/blob/main/README.md",
        ] {
            let u = Url::parse(raw).unwrap();
            assert!(github_raw_markdown_url(&u).is_none(), "expected None for {raw}");
        }
    }
}
