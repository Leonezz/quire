use super::parse::{collapse, strip_tags, ParsedMail};
use crate::domains::feeds::model::ItemContent;
use crate::domains::materials::model::ExtractionInfo;
use crate::normalizer::{NormalizeEmailInput, Normalizer};

pub(super) struct NormalizedIssue {
    pub content: ItemContent,
    pub reading_minutes: u32,
    pub title: Option<String>,
    pub lang: Option<String>,
    pub web_url: Option<String>,
    pub gist: String,
    pub extraction: Option<ExtractionInfo>,
}

pub(super) async fn normalize_parsed_mail(
    normalizer: &dyn Normalizer,
    source_id: &str,
    parsed: &ParsedMail,
    title: &str,
    base_url: &str,
    learned_recipes: Option<Vec<serde_json::Value>>,
) -> NormalizedIssue {
    let fallback_plain = parsed
        .text
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| parsed.html.as_deref().map(strip_tags))
        .unwrap_or_default()
        .trim()
        .to_string();

    let (content, raw_minutes, normalized_title, lang, web_url, extraction) =
        if parsed.html.is_some() || parsed.text.is_some() {
            match normalizer
                .normalize_email(NormalizeEmailInput {
                    source_id: Some(source_id.to_string()),
                    html: parsed.html.clone(),
                    text: parsed.text.clone(),
                    title: title.to_string(),
                    base_url: Some(base_url.to_string()),
                    inline_parts: parsed.inline_parts.clone(),
                    inline_part_issues: parsed.inline_part_issues.clone(),
                    learned_recipes,
                })
                .await
            {
                Ok(n) => {
                    let plain = n
                        .plain
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| (!fallback_plain.is_empty()).then(|| fallback_plain.clone()));
                    let markdown = n.markdown.filter(|s| !s.trim().is_empty()).or_else(|| {
                        if n.reader.is_none() && !fallback_plain.is_empty() {
                            Some(fallback_plain.clone())
                        } else {
                            None
                        }
                    });
                    (
                        ItemContent {
                            reader: n.reader,
                            markdown,
                            plain,
                        },
                        n.reading_minutes,
                        n.title.filter(|t| !t.trim().is_empty()),
                        n.lang,
                        n.web_url,
                        n.extraction,
                    )
                }
                Err(e) => {
                    tracing::warn!(target: "quire::mail", error = %e, "No content document. Keep the raw email and text for indexing and retry extraction on open.");
                    let md = (!fallback_plain.is_empty()).then(|| fallback_plain.clone());
                    (
                        ItemContent {
                            reader: None,
                            markdown: md,
                            plain: Some(fallback_plain.clone()),
                        },
                        0,
                        None,
                        None,
                        None,
                        None,
                    )
                }
            }
        } else {
            (
                ItemContent {
                    reader: None,
                    markdown: None,
                    plain: Some(String::new()),
                },
                0,
                None,
                None,
                None,
                None,
            )
        };

    let plain_for_gist = content
        .plain
        .as_deref()
        .or(content.markdown.as_deref())
        .unwrap_or("");
    let reading_minutes = if raw_minutes > 0 {
        raw_minutes
    } else {
        (plain_for_gist.split_whitespace().count() as u32 / 230).max(1)
    };
    NormalizedIssue {
        gist: collapse(plain_for_gist, 280),
        content,
        reading_minutes,
        title: normalized_title,
        lang,
        web_url,
        extraction,
    }
}
