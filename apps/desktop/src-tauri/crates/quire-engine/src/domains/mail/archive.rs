use super::normalize::normalize_parsed_mail;
use super::parse::{find_web_version, parse_mail};
use super::store::MailMessageStore;
use crate::domains::feeds::model::{ItemContent, ItemRecord};
use crate::domains::feeds::ItemStore;
use crate::domains::materials::model::{ExtractionInfo, MaterialMeta};
use crate::domains::materials::RecipeStore;
use crate::error::EngineResult;
use crate::normalizer::Normalizer;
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

/// Re-parses and normalizes an already-ingested newsletter item from its archived `.eml.gz`
/// when an earlier build left `content_reader` empty.
pub async fn heal_email_item(
    item: &ItemRecord,
    items: &ItemStore,
    normalizer: &dyn Normalizer,
) -> Option<(
    ItemContent,
    String,
    Option<MaterialMeta>,
    Option<ExtractionInfo>,
)> {
    let raw = read_raw_eml_bytes_for_item(&item.id, items)?;
    let parsed = parse_mail(&raw);
    let initial_web = parsed.html.as_deref().and_then(find_web_version);
    let base_url = initial_web.as_deref().unwrap_or(&item.link);
    let sender_domain = Url::parse(base_url)
        .ok()
        .and_then(|u| u.host_str().map(String::from))
        .unwrap_or_default();
    let learned_rows = RecipeStore::list_for_scope_on(items.db(), "email_sender", &sender_domain)
        .unwrap_or_default();
    let learned_vals =
        (!learned_rows.is_empty()).then(|| learned_rows.iter().map(|r| r.recipe.clone()).collect());
    let mut issue =
        normalize_parsed_mail(normalizer, &parsed, &item.title, base_url, learned_vals).await;
    if let Some(ref mut ext) = issue.extraction {
        if ext.origin == "learned_recipe" {
            if let Some(ref hit_id) = ext.key {
                let _ = RecipeStore::record_hit_on(items.db(), hit_id);
                if let Some(matched) = learned_rows.iter().find(|r| &r.id == hit_id) {
                    ext.provisional = matched.is_provisional();
                }
            }
        }
    }
    let resolved_web = issue.web_url.or(initial_web);
    let final_link = resolved_web.clone().unwrap_or_else(|| item.link.clone());

    let mut meta = items.meta(&item.id).ok().flatten().unwrap_or_default();
    if meta.kind.is_none() {
        meta.kind = Some("newsletter".into());
    }
    if resolved_web.is_some() {
        meta.url = resolved_web;
    }

    if let Err(error) = items.update_content(
        &item.id,
        &final_link,
        issue.reading_minutes,
        &issue.gist,
        &issue.content,
        Some(&meta),
    ) {
        tracing::warn!(target: "quire::mail", %error, "could not cache extracted email content");
    }
    Some((issue.content, final_link, Some(meta), issue.extraction))
}
