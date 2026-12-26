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

/// No receipt or an absent file means the source is unavailable. Permission,
/// database and decompression failures must remain distinguishable from that.
pub(crate) fn read_archived_email_for_item(
    db: &Db,
    item_id: &str,
) -> EngineResult<Option<super::ParsedMail>> {
    let Some(path) = MailMessageStore::latest_raw_path_for_item_on(db, item_id)? else {
        return Ok(None);
    };
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let mut raw = Vec::new();
    GzDecoder::new(file).read_to_end(&mut raw)?;
    Ok(Some(parse_mail(&raw)))
}

/// Re-extraction needs both the plain-text alternative and the original CID bindings.
pub(crate) fn read_archived_email_for_material(
    db: &Db,
    material_id: &str,
) -> EngineResult<Option<(String, super::ParsedMail)>> {
    let mut item_ids = db.with_conn(|conn| {
        Ok(items::table
            .filter(items::material_id.eq(material_id))
            .filter(items::source_kind.eq(super::EMAIL_KIND))
            .select(items::id)
            .limit(2)
            .load::<String>(conn)?)
    })?;
    // Distinct issues can advertise the same web URL. The most recent message
    // must never silently replace an earlier issue's saved body.
    if item_ids.len() > 1 {
        return Err(crate::error::EngineError::coded(
            "MAIL_SOURCE_AMBIGUOUS",
            "Multiple email issues are linked to this material. Re-import the original issue.",
        ));
    }
    let Some(item_id) = item_ids.pop() else {
        return Ok(None);
    };
    Ok(read_archived_email_for_item(db, &item_id)?.map(|mail| (item_id, mail)))
}

/// Retry a failed initial normalization from the same MIME message used for capture.
pub(crate) async fn heal_email_item(
    item: &ItemRecord,
    items: &ItemStore,
    normalizer: &dyn Normalizer,
    parsed: &super::ParsedMail,
) -> EngineResult<
    Option<(
        ItemContent,
        String,
        Option<String>,
        Option<MaterialMeta>,
        Option<ExtractionInfo>,
    )>,
> {
    let initial_web = find_best_web_version(parsed.html.as_deref(), parsed.text.as_deref());
    let base_url = initial_web.as_deref().unwrap_or(&item.link);
    let domains = email_recipe_domains(parsed.from_address.as_deref(), Some(base_url));
    let learned_rows = email_recipe_rows(items.db(), &domains);
    let learned_vals =
        (!learned_rows.is_empty()).then(|| learned_rows.iter().map(|r| r.recipe.clone()).collect());
    let mut issue = normalize_parsed_mail(
        normalizer,
        &item.id,
        parsed,
        &item.title,
        base_url,
        learned_vals,
    )
    .await;
    // A failed retry must not overwrite a previously extracted document.
    if !issue.content.has_body() {
        return Ok(None);
    }
    record_email_recipe_outcome(items.db(), &domains, &learned_rows, issue.extraction.as_mut());
    let resolved_web = issue.web_url.or(initial_web);
    let final_link = resolved_web.clone().unwrap_or_else(|| item.link.clone());
    let healed_title = issue.title.clone();

    let mut meta = items.meta(&item.id)?.unwrap_or_default();
    if meta.kind.is_none() {
        meta.kind = Some("newsletter".into());
    }
    if resolved_web.is_some() {
        meta.url = resolved_web;
    }
    if let Some(ref title) = healed_title {
        meta.title = Some(title.clone());
    }

    let mut signals = item.signals.clone();
    signals.extraction = issue.extraction.clone();
    if issue.lang.is_some() {
        signals.lang = issue.lang;
    }
    items.update_content(
        &item.id,
        &final_link,
        healed_title.as_deref(),
        issue.reading_minutes,
        &issue.gist,
        &issue.content,
        &signals,
        Some(&meta),
    )?;
    Ok(Some((
        issue.content,
        final_link,
        healed_title,
        Some(meta),
        issue.extraction,
    )))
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
