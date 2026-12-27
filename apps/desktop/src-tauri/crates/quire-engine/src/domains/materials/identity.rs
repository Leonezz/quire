use super::stored::{extracted_of, StoredRecord};
use crate::domains::feeds::{
    arxiv_rendering_version, parse_arxiv_paper_url, parse_rfc_url, parse_scholarly_url,
    ArxivPaperTarget,
};
pub use crate::infra::net::{canonical_link_of, canonical_url_of, material_id_of, stored_ids_of};
use std::collections::{HashMap, HashSet};
use url::Url;

fn arxiv_url(raw: &str) -> Option<ArxivPaperTarget> {
    parse_arxiv_paper_url(&Url::parse(raw).ok()?)
}

fn floating_request(record: &StoredRecord, id: &str) -> Option<ArxivPaperTarget> {
    arxiv_url(&record.url)
        .or_else(|| arxiv_url(&record.final_url))
        .filter(|requested| requested.version.is_none() && requested.id == id)
}

// Aliases and the canonical URL can belong to several revisions. Only the
// original request and its captured response establish what we actually saved.
pub(super) fn stored_arxiv(record: &StoredRecord) -> Option<ArxivPaperTarget> {
    let mut paper = arxiv_url(&record.final_url).or_else(|| arxiv_url(&record.url))?;
    paper.version = record.arxiv_version.or(paper.version).or_else(|| {
        arxiv_url(&record.url)
            .filter(|requested| requested.id == paper.id)?
            .version
    });
    Some(paper)
}

pub(super) fn remove_wrong_arxiv_aliases(record: &mut StoredRecord) {
    if record.aliases.is_none() {
        return;
    }
    let Some(paper) = stored_arxiv(record) else {
        return;
    };
    let floating = floating_request(record, &paper.id).is_some();
    if let Some(aliases) = record.aliases.as_mut() {
        aliases.retain(|raw| {
            arxiv_url(raw).is_none_or(|alias| {
                alias.id == paper.id
                    && (alias.version == paper.version || (floating && alias.version.is_none()))
            })
        });
        if aliases.is_empty() {
            record.aliases = None;
        }
    }
}

pub(super) fn fetched_arxiv(
    requested: &Url,
    final_url: &Url,
    text: &[u8],
) -> Result<Option<ArxivPaperTarget>, (String, String)> {
    let mut actual = parse_arxiv_paper_url(final_url);
    if let Some(paper) = &mut actual {
        if paper.version.is_none() {
            paper.version = arxiv_rendering_version(&paper.id, &[], &String::from_utf8_lossy(text));
        }
    }
    if let Some(expected) = parse_arxiv_paper_url(requested) {
        if !actual.as_ref().is_some_and(|paper| {
            paper.id == expected.id
                && (expected.version.is_none() || expected.version == paper.version)
        }) {
            return Err((
                "ARXIV_VERSION_MISMATCH".into(),
                format!(
                    "The response did not identify arXiv:{}.",
                    expected.versioned_id()
                ),
            ));
        }
    }
    Ok(actual)
}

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
    if let Some(paper) = stored_arxiv(record) {
        keys.push(paper.identity_key());
        // A saved pinned revision is not evidence that it is the latest one.
        if paper.version.is_some() {
            if let Some(requested) = floating_request(record, &paper.id) {
                keys.push(requested.identity_key());
            }
        }
    } else if let Some(arxiv) = &ext.arxiv_id {
        keys.push(format!("arxiv:{arxiv}"));
    }
    keys
}

pub fn request_keys_of(url: &Url) -> Vec<String> {
    if let Some(paper) = parse_arxiv_paper_url(url) {
        return vec![paper.identity_key()];
    }
    let named = canonical_url_of(url);
    let mut keys = vec![format!("url:{named}"), format!("canonical:{named}")];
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
    remove_wrong_arxiv_aliases(&mut record);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arxiv_redirects_must_still_identify_the_requested_revision() {
        let first = Url::parse("https://arxiv.org/html/1706.03762v1").unwrap();
        let floating = Url::parse("https://arxiv.org/html/1706.03762").unwrap();
        let latest = Url::parse("https://arxiv.org/html/1706.03762v7").unwrap();
        let other = Url::parse("https://arxiv.org/html/1706.00001v1").unwrap();
        let text = b"arXiv:1706.03762v7 [cs.CL]";
        assert_eq!(
            fetched_arxiv(&floating, &floating, text)
                .unwrap()
                .unwrap()
                .identity_key(),
            request_keys_of(&latest)[0]
        );
        for (final_url, body) in [
            (&latest, &[][..]),
            (&other, &[]),
            (&floating, text.as_slice()),
            (&floating, &[]),
        ] {
            assert_eq!(
                fetched_arxiv(&first, final_url, body).unwrap_err().0,
                "ARXIV_VERSION_MISMATCH"
            );
        }
        assert_eq!(
            fetched_arxiv(&first, &floating, b"arXiv:1706.03762v1")
                .unwrap()
                .unwrap()
                .version,
            Some(1)
        );
    }
}
