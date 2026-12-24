use super::stored::{extracted_of, StoredRecord};
use crate::domains::feeds::{arxiv_id_of_url, parse_rfc_url, parse_scholarly_url};
pub use crate::infra::net::{
    canonical_link_of, canonical_url_of, material_id_of, stored_ids_of,
};
use std::collections::{HashMap, HashSet};
use url::Url;

fn url_names_of(record: &StoredRecord) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let iter = std::iter::once(record.url.as_str())
        .chain(std::iter::once(record.final_url.as_str()))
        .chain(
            record
                .aliases
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .map(String::as_str),
        );
    for raw in iter {
        if let Ok(u) = Url::parse(raw) {
            if u.scheme() == "http" || u.scheme() == "https" {
                let can = canonical_url_of(&u);
                if seen.insert(can.clone()) {
                    out.push(can);
                }
            }
        }
    }
    out
}

pub fn identity_keys_of(record: &StoredRecord) -> Vec<String> {
    let mut keys: Vec<String> = url_names_of(record)
        .into_iter()
        .map(|u| format!("url:{u}"))
        .collect();
    if let Some(can) = &record.canonical_url {
        keys.push(format!("canonical:{can}"));
    }
    let ext = extracted_of(record);
    if let Some(doi) = &ext.doi {
        keys.push(format!("doi:{doi}"));
    }
    if let Some(arxiv) = &ext.arxiv_id {
        keys.push(format!("arxiv:{arxiv}"));
    }
    keys
}

pub fn request_keys_of(url: &Url) -> Vec<String> {
    let named = canonical_url_of(url);
    let mut keys = vec![format!("url:{named}"), format!("canonical:{named}")];
    if let Some(arxiv) = arxiv_id_of_url(url) {
        keys.push(format!("arxiv:{arxiv}"));
    }
    if let Some(rfc) = parse_rfc_url(url) {
        keys.push(format!("doi:{}", rfc.doi()));
    }
    if let Some(scholarly) = parse_scholarly_url(url) {
        keys.push(scholarly.identity_key());
    }
    keys
}

pub fn with_aliases(mut record: StoredRecord, urls: &[String]) -> StoredRecord {
    let mut existing: HashSet<String> = url_names_of(&record).into_iter().collect();
    if let Some(can) = &record.canonical_url {
        existing.insert(can.clone());
    }
    let mut added = Vec::new();
    for raw in urls {
        if let Ok(u) = Url::parse(raw) {
            if u.scheme() == "http" || u.scheme() == "https" {
                let can = canonical_url_of(&u);
                if existing.insert(can.clone()) {
                    added.push(can);
                }
            }
        }
    }
    if !added.is_empty() {
        let mut list = record.aliases.unwrap_or_default();
        list.extend(added);
        record.aliases = Some(list);
    }
    record
}

pub fn with_names_of(previous: &StoredRecord, record: StoredRecord) -> StoredRecord {
    let mut urls = vec![previous.url.clone(), previous.final_url.clone()];
    if let Some(a) = &previous.aliases {
        urls.extend(a.clone());
    }
    with_aliases(record, &urls)
}

#[derive(Default)]
pub(super) struct IdentityIndex {
    ids: HashMap<String, Vec<String>>,
    pub(super) indexed: bool,
}

impl IdentityIndex {
    pub(super) fn add(&mut self, record: &StoredRecord) {
        for key in identity_keys_of(record) {
            let entry = self.ids.entry(key).or_default();
            if !entry.contains(&record.id) {
                entry.push(record.id.clone());
            }
        }
    }

    pub(super) fn remove(&mut self, id: &str) {
        self.ids.retain(|_, list| {
            list.retain(|x| x != id);
            !list.is_empty()
        });
    }

    pub(super) fn candidates(&self, key: &str) -> Vec<String> {
        self.ids.get(key).cloned().unwrap_or_default()
    }
}
