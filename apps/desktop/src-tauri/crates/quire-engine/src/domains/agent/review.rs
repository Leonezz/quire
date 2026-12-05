use crate::infra::text::count_words;
use regex::Regex;
use std::sync::LazyLock;

static GENERIC_TITLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(summary|notes?|synthesis|overview|report|analysis|untitled|artifact|document|draft|总结|笔记|摘要|综述|报告|分析|草稿)$",
    )
    .unwrap()
});
static LEAD_H1_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*#\s+[^\n]*\n").unwrap());
static SPLIT_BLOCKS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n\s*\n").unwrap());
static SUB_HEADING_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#{2,6}\s").unwrap());
static ANY_HEADING_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#{1,6}\s").unwrap());
static GENERIC_HEADING_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?im)^#{2,4}\s+(introduction|conclusions?|summary|overview|background|discussion|final thoughts|key points|引言|简介|结论|总结|概述|背景|讨论|小结)\s*$",
    )
    .unwrap()
});
static REF_HEADING_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?im)^#{1,6}\s+(references|sources|bibliography|works cited|citations|参考文献|参考资料|资料来源|来源|引用)\s*$",
    )
    .unwrap()
});
static CITATION_BRACKET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[[a-f0-9]{16}(?:\s*[,;]\s*[a-f0-9]{16})*\]").unwrap()
});
static QUOTED_CITATION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"["“][^"”\n]{8,}["”]\s*\[[a-f0-9]{16}"#).unwrap());
static FIXED_TAILWIND_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:bg|text|border|from|to|via|fill|stroke|ring|divide)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})\b",
    )
    .unwrap()
});
static MATERIAL_HREF_CITE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"quire:material/[a-f0-9]{16}").unwrap());
static REACT_CITE_TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<Cite\b").unwrap());

pub fn review_artifact(
    artifact_type: &str,
    title: &str,
    source: &str,
    lineage: &[String],
) -> Vec<String> {
    let mut notes = Vec::new();
    if GENERIC_TITLE_RE.is_match(title.trim()) {
        notes.push(format!(
            "\"{title}\" is not a title a reader can find again; name the subject, and the finding when there is one."
        ));
    } else if title.chars().count() > 90 {
        notes.push(
            "Shorten the title to under 90 characters; move the detail into the lead.".into(),
        );
    }

    if artifact_type == "markdown" {
        let body = LEAD_H1_RE.replace(source, "").to_string();
        let blocks: Vec<&str> = SPLIT_BLOCKS_RE
            .split(&body)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let headings: Vec<&&str> = blocks.iter().filter(|b| SUB_HEADING_RE.is_match(b)).collect();
        let total = count_words(&body);
        if !headings.is_empty() && blocks.first().is_some_and(|b| ANY_HEADING_RE.is_match(b)) {
            notes.push("Open with a lead: one to three sentences under the title that give the answer or the main finding, before the first heading.".into());
        }
        if headings.is_empty() && total > 350 {
            notes.push(format!(
                "It runs {total} words without a heading; break it into sections whose headings state each section's point."
            ));
        }
        if let Some(cap) = GENERIC_HEADING_RE.captures(&body).and_then(|c| c.get(1)) {
            notes.push(format!(
                "A heading like \"{}\" says nothing; make each heading state its section's point (e.g. \"Rerankers are the largest single gain\").",
                cap.as_str()
            ));
        }
        if REF_HEADING_RE.is_match(&body) {
            notes.push("Remove the hand-written references section: Quire numbers the citations and appends the Sources list itself.".into());
        }
        let citations = CITATION_BRACKET_RE.find_iter(&body).count();
        if !lineage.is_empty() && citations == 0 {
            notes.push("No claim carries a citation: put the exact quote and [material-id] after every claim drawn from a source.".into());
        }
        let quoted = QUOTED_CITATION_RE.find_iter(&body).count();
        if citations >= 4 && quoted * 2 < citations {
            notes.push(format!(
                "Only {quoted} of {citations} citations follow an exact quote; quote the words each claim rests on so the reader can jump to them."
            ));
        }
    } else if artifact_type == "html" || artifact_type == "react" {
        let fixed: Vec<String> = FIXED_TAILWIND_RE
            .find_iter(source)
            .map(|m| m.as_str().to_string())
            .take(4)
            .collect();
        if !fixed.is_empty() {
            notes.push(format!(
                "Fixed colours ({}) will not follow the reader's light and dark themes; use {}the --quire-* variables.",
                fixed.join(", "),
                if artifact_type == "react" {
                    "the quire components and chart colours, or "
                } else {
                    ""
                }
            ));
        }
        let has_cite = MATERIAL_HREF_CITE_RE.is_match(source)
            || (artifact_type == "react" && REACT_CITE_TAG_RE.is_match(source));
        if !lineage.is_empty() && !has_cite {
            notes.push(format!(
                "No claim links to its source; cite with {} so the reader can check it.",
                if artifact_type == "react" {
                    "<Cite id=\"ID\" quote=\"exact words\">"
                } else {
                    "<a href=\"quire:material/ID\" data-quote=\"exact words\">"
                }
            ));
        }
    }
    notes.truncate(6);
    notes
}
