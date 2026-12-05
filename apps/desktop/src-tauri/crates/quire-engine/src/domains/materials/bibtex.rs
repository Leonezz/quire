use super::model::{Creator, MaterialMeta};
use crate::infra::text::fold_ascii;
use regex::Regex;
use std::sync::LazyLock;

static BIBTEX_PAGES_DASH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\d)\s*[-–]\s*(\d)").unwrap());
static BIBTEX_ARXIV_CLASS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)arxiv:[^\n]*\[([\w.-]+)\]").unwrap());

pub fn escape_bibtex(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        if matches!(c, '{' | '}' | '&' | '%' | '#' | '_' | '$') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

pub fn bibtex_of(meta: &MaterialMeta, fallback_key: &str) -> String {
    let kind = meta.kind.as_deref().unwrap_or("webpage");
    let entry_type = match kind {
        "journalArticle" => "article",
        "conferencePaper" => "inproceedings",
        "book" => "book",
        "bookSection" => "incollection",
        "report" => "techreport",
        "thesis" => "phdthesis",
        _ => "misc",
    };

    let authors: Vec<&Creator> = meta
        .creators
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|c| c.role == "author")
        .collect();
    let first_word = meta
        .title
        .as_deref()
        .unwrap_or("")
        .split_whitespace()
        .next()
        .unwrap_or("");
    let head = if let Some(first_author) = authors.first() {
        let fam = first_author
            .family
            .as_deref()
            .or_else(|| first_author.name.split_whitespace().last())
            .unwrap_or(&first_author.name);
        fold_ascii(fam)
    } else {
        fold_ascii(first_word)
    };
    let year = meta.date.as_deref().and_then(|d| d.get(0..4)).unwrap_or("");
    let key = if head.is_empty() {
        let fb = fold_ascii(fallback_key);
        format!(
            "{}{year}",
            if fb.is_empty() { "quire" } else { fb.as_str() }
        )
    } else if !authors.is_empty() {
        format!("{head}{year}{}", fold_ascii(first_word))
    } else {
        format!("{head}{year}")
    };

    let fmt_names = |role: &str| -> Option<String> {
        let matching: Vec<String> = meta
            .creators
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|c| c.role == role)
            .map(|c| match (&c.family, &c.given) {
                (Some(f), Some(g)) if !f.is_empty() && !g.is_empty() => format!("{f}, {g}"),
                _ => c.name.clone(),
            })
            .collect();
        if matching.is_empty() {
            None
        } else {
            Some(matching.join(" and "))
        }
    };

    let pages = meta
        .pages
        .as_deref()
        .map(|p| BIBTEX_PAGES_DASH_RE.replace(p, "$1--$2").to_string());

    let mut fields: Vec<(&str, Option<String>, bool)> = vec![
        ("author", fmt_names("author"), false),
        ("editor", fmt_names("editor"), false),
        (
            "title",
            meta.title
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|t| format!("{{{}}}", escape_bibtex(t))),
            true,
        ),
    ];

    match entry_type {
        "article" => fields.extend([
            ("journal", meta.publication.clone(), false),
            ("volume", meta.volume.clone(), false),
            ("number", meta.issue.clone(), false),
            ("pages", pages, false),
            ("issn", meta.issn.clone(), false),
        ]),
        "inproceedings" => fields.extend([
            ("booktitle", meta.publication.clone(), false),
            ("pages", pages, false),
            ("publisher", meta.publisher.clone(), false),
            ("address", meta.place.clone(), false),
            ("isbn", meta.isbn.clone(), false),
        ]),
        "book" => fields.extend([
            ("publisher", meta.publisher.clone(), false),
            ("address", meta.place.clone(), false),
            ("edition", meta.edition.clone(), false),
            ("series", meta.series.clone(), false),
            ("isbn", meta.isbn.clone(), false),
        ]),
        "incollection" => fields.extend([
            ("booktitle", meta.publication.clone(), false),
            ("pages", pages, false),
            ("publisher", meta.publisher.clone(), false),
            ("address", meta.place.clone(), false),
            ("edition", meta.edition.clone(), false),
            ("isbn", meta.isbn.clone(), false),
        ]),
        "techreport" => fields.extend([
            ("institution", meta.publisher.clone(), false),
            ("address", meta.place.clone(), false),
            ("number", meta.series.clone(), false),
        ]),
        "phdthesis" => fields.extend([
            ("school", meta.publisher.clone(), false),
            ("address", meta.place.clone(), false),
        ]),
        _ => {
            if kind == "preprint" {
                let primary_class = meta.extra.as_deref().and_then(|ex| {
                    BIBTEX_ARXIV_CLASS_RE
                        .captures(ex)
                        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
                });
                fields.extend([
                    ("eprint", meta.arxiv_id.clone(), false),
                    (
                        "archivePrefix",
                        meta.arxiv_id.as_ref().map(|_| "arXiv".to_string()),
                        false,
                    ),
                    ("primaryClass", primary_class, false),
                    ("publisher", meta.publisher.clone(), false),
                ]);
            } else {
                fields.extend([
                    (
                        "howpublished",
                        meta.url
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .map(|u| format!("\\url{{{u}}}")),
                        true,
                    ),
                    ("publisher", meta.publisher.clone(), false),
                ]);
            }
        }
    }

    let months = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let month = meta
        .date
        .as_deref()
        .and_then(|d| d.get(5..7))
        .and_then(|m| m.parse::<usize>().ok())
        .filter(|m| (1..=12).contains(m))
        .map(|m| months[m - 1].to_string());
    let accessed = meta
        .accessed
        .as_deref()
        .and_then(|a| a.get(0..10))
        .map(String::from);
    let is_web_kind = matches!(
        kind,
        "webpage" | "blogPost" | "newsletter" | "newsArticle" | "document" | "note"
    );

    fields.extend([
        (
            "year",
            if year.is_empty() {
                None
            } else {
                Some(year.to_string())
            },
            false,
        ),
        ("month", month, true),
        ("doi", meta.doi.clone(), false),
        ("url", meta.url.clone(), false),
        ("urldate", accessed.clone(), false),
        (
            "note",
            if is_web_kind {
                accessed.map(|a| format!("Accessed {a}"))
            } else {
                None
            },
            false,
        ),
    ]);

    let lines: Vec<String> = fields
        .into_iter()
        .filter_map(|(name, val, raw)| {
            let v = val.filter(|s| !s.is_empty())?;
            if name == "month" {
                Some(format!("  {name} = {v}"))
            } else if raw {
                Some(format!("  {name} = {{{v}}}"))
            } else {
                Some(format!("  {name} = {{{}}}", escape_bibtex(&v)))
            }
        })
        .collect();

    format!("@{entry_type}{{{key},\n{}\n}}", lines.join(",\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::text::reading_minutes;

    #[test]
    fn bibtex_and_reading_time_match_spec() {
        assert_eq!(reading_minutes("hello world"), 1);
        assert_eq!(reading_minutes(&"word ".repeat(480)), 2);

        let meta = MaterialMeta {
            kind: Some("preprint".into()),
            title: Some("Retrieval & Generation".into()),
            creators: Some(vec![Creator {
                role: "author".into(),
                name: "Eva Lindqvist".into(),
                given: Some("Eva".into()),
                family: Some("Lindqvist".into()),
            }]),
            date: Some("2026-09-12".into()),
            arxiv_id: Some("2609.12345".into()),
            extra: Some("arXiv: 2609.12345 [cs.CL]".into()),
            ..Default::default()
        };
        let bib = bibtex_of(&meta, "0123456789abcdef");
        assert!(bib.starts_with("@misc{lindqvist2026retrieval,"));
        assert!(bib.contains("eprint = {2609.12345}"));
        assert!(bib.contains("primaryClass = {cs.CL}"));
        assert!(bib.contains("month = sep"));
    }
}
