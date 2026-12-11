use super::model::{ItemInput, ItemSignals};
use crate::domains::materials::model::MaterialMeta;
use crate::infra::net::github_raw_markdown_url;
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

pub const WEEKLY_LOCATOR: &str = "https://github.com/ruanyf/weekly";
pub const WEEKLY_TITLE: &str = "科技爱好者周刊";
pub const WEEKLY_README_URL: &str =
    "https://raw.githubusercontent.com/ruanyf/weekly/master/README.md";

static WEEKLY_ITEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^-\s*(第\s*\d+\s*期)：\[([^\]]+)\]\(docs/issue-(\d+)\.md\)").unwrap()
});

/// Matches `https://github.com/ruanyf/weekly` (and subpaths such as `/tree/master/docs`),
/// while leaving `blob/.../*.md` links to open as individual Markdown materials.
pub fn is_weekly_url(input: &Url) -> bool {
    if !matches!(input.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = input.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    if host != "github.com" && host != "www.github.com" {
        return false;
    }
    let Some(segments) = input.path_segments() else {
        return false;
    };
    let parts: Vec<&str> = segments.collect();
    if parts.len() < 2
        || !parts[0].eq_ignore_ascii_case("ruanyf")
        || !parts[1].eq_ignore_ascii_case("weekly")
    {
        return false;
    }
    github_raw_markdown_url(input).is_none()
}

pub fn weekly_items(readme: &str, limit: usize) -> Vec<ItemInput> {
    let mut items = Vec::new();
    for caps in WEEKLY_ITEM_RE.captures_iter(readme) {
        if items.len() >= limit {
            break;
        }
        let issue_label = caps[1].trim();
        let issue_title = caps[2].trim();
        let issue_num = caps[3].trim();
        let title = format!("{issue_label}：{issue_title}");
        let link = format!("https://github.com/ruanyf/weekly/blob/master/docs/issue-{issue_num}.md");
        items.push(ItemInput {
            external_id: link.clone(),
            title: title.clone(),
            link: link.clone(),
            published_at: String::new(),
            gist: String::new(),
            reading_minutes: 0,
            signals: ItemSignals {
                lang: Some("zh".into()),
                ..Default::default()
            },
            summary_only: true,
            content: None,
            meta: Some(MaterialMeta {
                kind: Some("newsletter".into()),
                title: Some(title),
                publication: Some(WEEKLY_TITLE.into()),
                url: Some(link),
                ..Default::default()
            }),
        });
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_repo_urls_and_skips_blob_markdown() {
        assert!(is_weekly_url(
            &Url::parse("https://github.com/ruanyf/weekly").unwrap()
        ));
        assert!(is_weekly_url(
            &Url::parse("https://www.github.com/Ruanyf/Weekly/").unwrap()
        ));
        assert!(is_weekly_url(
            &Url::parse("https://github.com/ruanyf/weekly/tree/master/docs").unwrap()
        ));
        assert!(!is_weekly_url(
            &Url::parse("https://github.com/ruanyf/weekly/blob/master/docs/issue-423.md").unwrap()
        ));
        assert!(!is_weekly_url(
            &Url::parse("https://github.com/other/repo").unwrap()
        ));
    }

    #[test]
    fn parses_readme_issues_in_newest_first_order() {
        let readme = r#"
# 科技爱好者周刊

## 2026

**十二月**

- 第 423 期：[密码学发生了什么事](docs/issue-423.md)
- 第 422 期：[Anthropic 员工怎么看待 AI](docs/issue-422.md)

**十一月**

- 第 421 期：[AI 的疯狂造富](docs/issue-421.md)
"#;
        let items = weekly_items(readme, 2);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "第 423 期：密码学发生了什么事");
        assert_eq!(
            items[0].link,
            "https://github.com/ruanyf/weekly/blob/master/docs/issue-423.md"
        );
        assert_eq!(
            items[0].meta.as_ref().and_then(|m| m.kind.as_deref()),
            Some("newsletter")
        );
        assert_eq!(items[1].title, "第 422 期：Anthropic 员工怎么看待 AI");
        assert_eq!(
            items[1].link,
            "https://github.com/ruanyf/weekly/blob/master/docs/issue-422.md"
        );
    }
}
