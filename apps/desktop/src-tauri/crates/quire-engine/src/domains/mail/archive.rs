use super::normalize::normalize_parsed_mail;
use super::parse::{domain_of, find_best_web_version, parse_mail};
use super::store::MailMessageStore;
use crate::domains::feeds::model::{ItemContent, ItemRecord};
use crate::domains::feeds::ItemStore;
use crate::domains::materials::model::{ExtractionInfo, MaterialMeta};
use crate::domains::materials::{LearnedRecipeRecord, RecipeStore};
use crate::error::EngineResult;
use crate::infra::db::schema::items;
use crate::infra::db::Db;
use crate::normalizer::Normalizer;
use diesel::prelude::*;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::io::{Read, Write};
use std::path::Path;
use url::Url;

pub(super) fn save_raw_eml_gz(
    data_dir: &Path,
    server_id: &str,
    raw: &[u8],
) -> EngineResult<String> {
    let dir = data_dir.join("mail");
    std::fs::create_dir_all(&dir)?;
    let safe: String = server_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let path = dir.join(format!("{safe}.eml.gz"));
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw)?;
    std::fs::write(&path, enc.finish()?)?;
    Ok(path.to_string_lossy().into_owned())
}

/// The domains a sender's learned extraction rules can be keyed by. Ingest and re-extraction both use
/// this one set: the `From:` domain (stable per sender, e.g. `rust-lang.org`) and the issue's web
/// version host (where a rule committed from the opened issue is saved, e.g. `this-week-in-rust.org`).
pub(super) fn email_recipe_domains(from_address: Option<&str>, web_url: Option<&str>) -> Vec<String> {
    let mut domains = Vec::new();
    let mut push = |raw: &str| {
        let key = RecipeStore::normalize_scope_key(raw);
        if !key.is_empty() && key != "mail" && !domains.contains(&key) {
            domains.push(key);
        }
    };
    if let Some(address) = from_address {
        push(domain_of(address));
    }
    if let Some(host) = web_url
        .and_then(|u| Url::parse(u).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .and_then(|u| u.host_str().map(String::from))
    {
        push(&host);
    }
    domains
}

/// Active learned rules for a sender across all of its recipe domains (deduplicated, first domain first).
pub(super) fn email_recipe_rows(db: &Db, domains: &[String]) -> Vec<LearnedRecipeRecord> {
    let mut rows: Vec<LearnedRecipeRecord> = Vec::new();
    for domain in domains {
        for row in RecipeStore::list_for_scope_on(db, "email_sender", domain).unwrap_or_default() {
            if !rows.iter().any(|r| r.id == row.id) {
                rows.push(row);
            }
        }
    }
    rows
}

/// Records one hit (or a miss on every domain) after an email was normalized with `rows`.
pub(super) fn record_email_recipe_outcome(
    db: &Db,
    domains: &[String],
    rows: &[LearnedRecipeRecord],
    extraction: Option<&mut ExtractionInfo>,
) {
    let Some(ext) = extraction else {
        return;
    };
    if ext.origin == "learned_recipe" {
        if let Some(ref hit_id) = ext.key {
            let _ = RecipeStore::record_hit_on(db, hit_id);
            if let Some(matched) = rows.iter().find(|r| &r.id == hit_id) {
                ext.provisional = matched.is_provisional();
            }
        }
    } else if ext.origin == "generic_fallback" && !rows.is_empty() {
        for domain in domains {
            let _ = RecipeStore::record_miss_all_on(db, "email_sender", domain);
        }
    }
}

fn read_raw_eml_bytes_for_item(item_id: &str, items: &ItemStore) -> Option<Vec<u8>> {
    let path = MailMessageStore::latest_raw_path_for_item_on(items.db(), item_id)
        .ok()
        .flatten()?;
    let gz_bytes = std::fs::read(&path).ok()?;
    let mut raw = Vec::new();
    GzDecoder::new(&gz_bytes[..]).read_to_end(&mut raw).ok()?;
    Some(raw)
}

/// Reads the HTML MIME body (as UTF-8 bytes) from an archived `.eml.gz` for `item_id`, if present.
pub fn read_archived_email_html(item_id: &str, items: &ItemStore) -> Option<Vec<u8>> {
    let raw = read_raw_eml_bytes_for_item(item_id, items)?;
    let parsed = parse_mail(&raw);
    parsed.html.map(|h| h.into_bytes())
}

/// Reads the `text/plain` MIME body from the archived `.eml.gz` linked to `material_id`, if present.
pub fn read_archived_email_text_for_material(db: &Db, material_id: &str) -> Option<String> {
    let item_id = db
        .with_conn(|conn| {
            let id = items::table
                .filter(items::material_id.eq(material_id))
                .order(items::fetched_at.desc())
                .select(items::id)
                .first::<String>(conn)
                .optional()?;
            Ok(id)
        })
        .ok()
        .flatten()?;
    let path = MailMessageStore::latest_raw_path_for_item_on(db, &item_id)
        .ok()
        .flatten()?;
    let gz_bytes = std::fs::read(&path).ok()?;
    let mut raw = Vec::new();
    GzDecoder::new(&gz_bytes[..]).read_to_end(&mut raw).ok()?;
    parse_mail(&raw).text
}

/// Re-parses and normalizes an already-ingested newsletter item from its archived `.eml.gz`
/// when an earlier build left `content_reader` empty.
pub async fn heal_email_item(
    item: &ItemRecord,
    items: &ItemStore,
    normalizer: &dyn Normalizer,
) -> Option<(
    ItemContent,
    String,
    Option<String>,
    Option<MaterialMeta>,
    Option<ExtractionInfo>,
)> {
    let raw = read_raw_eml_bytes_for_item(&item.id, items)?;
    let parsed = parse_mail(&raw);
    let initial_web = find_best_web_version(parsed.html.as_deref(), parsed.text.as_deref());
    let base_url = initial_web.as_deref().unwrap_or(&item.link);
    let domains = email_recipe_domains(parsed.from_address.as_deref(), Some(base_url));
    let learned_rows = email_recipe_rows(items.db(), &domains);
    let learned_vals =
        (!learned_rows.is_empty()).then(|| learned_rows.iter().map(|r| r.recipe.clone()).collect());
    let mut issue =
        normalize_parsed_mail(normalizer, &parsed, &item.title, base_url, learned_vals).await;
    record_email_recipe_outcome(items.db(), &domains, &learned_rows, issue.extraction.as_mut());
    let resolved_web = issue.web_url.or(initial_web);
    let final_link = resolved_web.clone().unwrap_or_else(|| item.link.clone());
    let healed_title = issue.title.clone();

    let mut meta = items.meta(&item.id).ok().flatten().unwrap_or_default();
    if meta.kind.is_none() {
        meta.kind = Some("newsletter".into());
    }
    if resolved_web.is_some() {
        meta.url = resolved_web;
    }
    if let Some(ref title) = healed_title {
        meta.title = Some(title.clone());
    }

    if let Err(error) = items.update_content(
        &item.id,
        &final_link,
        healed_title.as_deref(),
        issue.reading_minutes,
        &issue.gist,
        &issue.content,
        Some(&meta),
    ) {
        tracing::warn!(target: "quire::mail", %error, "could not cache extracted email content");
    }
    Some((
        issue.content,
        final_link,
        healed_title,
        Some(meta),
        issue.extraction,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_sender_rules_by_from_domain_and_web_version_host() {
        assert_eq!(
            email_recipe_domains(
                Some("twir@rust-lang.org"),
                Some("https://this-week-in-rust.org/blog/2026/12/16/this-week-in-rust-682/"),
            ),
            vec!["rust-lang.org".to_string(), "this-week-in-rust.org".to_string()]
        );
        // The quire-mail fallback link is not a web host; duplicates collapse.
        assert_eq!(
            email_recipe_domains(Some("news@www.example.com"), Some("quire-mail://example.com/x")),
            vec!["example.com".to_string()]
        );
        assert_eq!(
            email_recipe_domains(Some("a@example.com"), Some("https://www.example.com/p/1")),
            vec!["example.com".to_string()]
        );
    }
}
