use super::model::RenderingFeedback;
use crate::error::{EngineError, EngineResult};
use regex::Regex;
use std::path::Path;
use std::sync::LazyLock;
use url::Url;

const MAX_ISSUE_URL_LENGTH: usize = 6_000;
static NON_ALNUM_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-z0-9]+").unwrap());

pub fn slug_for_url(raw_url: &str, fallback: &str) -> String {
    let Ok(parsed) = Url::parse(raw_url) else {
        return fallback.to_string();
    };
    let host = parsed
        .host_str()
        .map(|h| h.trim_start_matches("www."))
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| parsed.scheme());
    let combined = format!("{host}{}", parsed.path()).to_lowercase();
    let slug = NON_ALNUM_RE
        .replace_all(&combined, "-")
        .trim_matches('-')
        .chars()
        .take(80)
        .collect::<String>()
        .trim_end_matches('-')
        .to_string();
    if slug.is_empty() {
        fallback.to_string()
    } else {
        slug
    }
}

pub fn valid_issue_url(value: &str) -> EngineResult<String> {
    let parsed =
        Url::parse(value).map_err(|_| EngineError::validation(format!("Not a URL: {value}")))?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("github.com") {
        return Err(EngineError::validation(format!(
            "The issue link must be an https://github.com/… URL, not {value}"
        )));
    }
    Ok(parsed.to_string())
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "missing_content" => "Body text, sections or the ending are missing",
        "extra_content" => {
            "Navigation, related posts, comments, share or subscribe blocks kept as body"
        }
        "wrong_order" => "Paragraphs or sections out of order",
        "code_or_math" => "Code blocks or formulas broken",
        "tables" => "Tables mangled or dropped",
        "images" => "Figures missing, duplicated or wrong",
        "metadata" => "Wrong or missing title, author or date",
        "layout" => "Headings, lists, quotes or footnotes wrong",
        _ => "Other",
    }
}

pub fn issue_url_for(feedback: &RenderingFeedback, owner: &str, repo: &str) -> String {
    let host = Url::parse(&feedback.url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string()))
        .unwrap_or_else(|| "unknown site".into());
    let single_title = feedback.title.split_whitespace().collect::<Vec<_>>().join(" ");
    let title_chars: Vec<char> = single_title.chars().collect();
    let trunc_title = if title_chars.len() > 60 {
        format!("{}…", title_chars[..59].iter().collect::<String>().trim_end())
    } else {
        single_title
    };
    let issue_title = format!("Rendering: {host} — {trunc_title}");

    let codes: Vec<&str> = feedback.problems.iter().map(|p| p.code.as_str()).collect();
    let cap_str = if feedback.capture.included {
        match feedback.capture.byte_length {
            Some(b) => format!(
                "included in the bundle ({b} bytes, {})",
                feedback.capture.media_type.as_deref().unwrap_or("unknown type")
            ),
            None => "included in the bundle".into(),
        }
    } else {
        "not included".into()
    };
    let versions = [
        format!("Quire {} ({})", feedback.app.version, feedback.app.platform),
        format!("normalize {}", feedback.app.normalize),
        format!("view: {}", feedback.view),
        format!(
            "quality: completeness={}, conformance={}, safety={}",
            feedback.quality.completeness, feedback.quality.conformance, feedback.quality.safety
        ),
        format!(
            "problems: {}",
            if codes.is_empty() {
                "none".into()
            } else {
                codes.join(", ")
            }
        ),
        format!("capture: {cap_str}"),
    ]
    .join("\n");

    let build_with_note = |note_body: &str| -> String {
        let kinds_block: String = feedback
            .kinds
            .iter()
            .map(|k| format!("- {}", kind_label(k)))
            .collect::<Vec<_>>()
            .join("\n");
        let attach_block = feedback.package.as_ref().map(|pack| {
            let zip_base = Path::new(&pack.zip_path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| pack.zip_path.clone());
            let mac = feedback.app.platform == "darwin";
            let paste = if mac { "⌘V" } else { "Ctrl+V" };
            let shown = if mac {
                "shown in Finder"
            } else {
                "shown in your file manager"
            };
            let steps = if pack.copied_to_clipboard {
                format!("The screenshot is on your clipboard: press {paste} here. Then drag {zip_base} ({shown}) into this box.")
            } else {
                format!("Drag {zip_base} ({shown}) into this box.")
            };
            format!("**Attachments**\n{steps}")
        });

        let note_sections: Vec<&str> = [
            if kinds_block.is_empty() {
                None
            } else {
                Some(kinds_block.as_str())
            },
            if note_body.trim().is_empty() {
                None
            } else {
                Some(note_body)
            },
            attach_block.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect();
        let full_note = note_sections.join("\n\n");

        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        ser.append_pair("template", "rendering.yml");
        ser.append_pair("title", &issue_title);
        ser.append_pair("url", &feedback.url);
        ser.append_pair("note", &full_note);
        ser.append_pair("versions", &versions);
        format!("https://github.com/{owner}/{repo}/issues/new?{}", ser.finish())
    };

    let mut note = feedback.note.clone();
    let mut url = build_with_note(&note);
    while url.len() > MAX_ISSUE_URL_LENGTH && !note.is_empty() {
        let chars: Vec<char> = feedback.note.chars().collect();
        let ratio = (MAX_ISSUE_URL_LENGTH as f64 / url.len() as f64) * 0.9;
        let keep = ((note.chars().count() as f64) * ratio).floor() as usize;
        note = if keep > 0 && keep < chars.len() {
            format!("{}…", chars[..keep].iter().collect::<String>().trim_end())
        } else {
            String::new()
        };
        url = build_with_note(&note);
    }
    url
}
