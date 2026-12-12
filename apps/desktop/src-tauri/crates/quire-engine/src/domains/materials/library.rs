use super::annotations::AnnotationStore;
use super::model::{
    DeleteMaterialsResult, LibraryFilter, MaterialSummary, SearchHit, StorageUsage,
};
use super::store::MaterialStore;
use crate::domains::feeds::model::ItemRecord;
use crate::domains::feeds::ItemStore;
use crate::domains::media::{ImageCache, MediaStateStore};
use crate::error::EngineResult;
use crate::infra::db::DATABASE_FILE;
use crate::ports::EventPublisher;
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use url::Url;

pub fn query_library(
    summaries: Vec<MaterialSummary>,
    filter: &LibraryFilter,
) -> Vec<MaterialSummary> {
    let kind = filter.kind.as_deref().unwrap_or("all");
    let tag = filter
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let words: Vec<String> = filter
        .query
        .as_deref()
        .unwrap_or("")
        .to_lowercase()
        .split_whitespace()
        .filter(|w| !w.is_empty())
        .take(8)
        .map(String::from)
        .collect();

    let mut out: Vec<MaterialSummary> = summaries
        .into_iter()
        .filter(|m| match kind {
            "articles" => m.media_type != "application/pdf" && m.origin != "agent",
            "pdf" => m.media_type == "application/pdf",
            "artifact" => m.origin == "agent",
            "feed" => m.origin == "feed" || m.origin == "email",
            "email" => m.origin == "email",
            _ => true,
        })
        .filter(|m| {
            filter
                .material_kind
                .as_deref()
                .is_none_or(|mk| m.kind == mk)
        })
        .filter(|m| {
            tag.as_deref()
                .is_none_or(|t| m.tags.iter().any(|cand| cand.to_lowercase() == t))
        })
        .filter(|m| {
            if words.is_empty() {
                return true;
            }
            let haystack = format!(
                "{} {} {}",
                m.title,
                m.byline.as_deref().unwrap_or(""),
                m.tags.join(" ")
            )
            .to_lowercase();
            words.iter().all(|w| haystack.contains(w))
        })
        .collect();

    match filter.sort.as_deref().unwrap_or("fetched") {
        "published" => out.sort_by(|a, b| match (&a.published_at, &b.published_at) {
            (Some(pa), Some(pb)) => pb.cmp(pa).then_with(|| b.fetched_at.cmp(&a.fetched_at)),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => b.fetched_at.cmp(&a.fetched_at),
        }),
        "title" => out.sort_by(|a, b| {
            a.title
                .to_lowercase()
                .cmp(&b.title.to_lowercase())
                .then_with(|| b.fetched_at.cmp(&a.fetched_at))
        }),
        _ => out.sort_by(|a, b| b.fetched_at.cmp(&a.fetched_at)),
    }
    out
}

pub async fn delete_materials(
    ids: &[String],
    store: &MaterialStore,
    annotations: &AnnotationStore,
    items: &ItemStore,
    images: &ImageCache,
    media_states: Option<&MediaStateStore>,
    events: Option<&dyn EventPublisher>,
) -> EngineResult<(usize, usize, DeleteMaterialsResult)> {
    if ids.iter().any(|id| !crate::infra::ids::valid_hex_16(id)) {
        return Err(crate::error::EngineError::validation("Invalid material id"));
    }
    let pictures = store.image_references(Some(ids)).await;
    let mut deleted = 0;
    let mut unlinked = 0;
    let result = ids.iter().try_for_each(|id| -> EngineResult<()> {
        deleted += store.delete(std::slice::from_ref(id))?;
        if let Some(ms) = media_states {
            ms.remove(id)?;
        }
        annotations.delete_all(id)?;
        unlinked += items.unlink_material(id)?;
        Ok(())
    });
    if let Some(pub_ev) = events {
        pub_ev.library_changed();
        if unlinked > 0 {
            pub_ev.sources_changed();
        }
    }
    result?;
    let pictures_kept = match pictures {
        Ok(urls) if !urls.is_empty() => match store.image_references(None).await {
            Ok(kept) => {
                let to_forget: Vec<String> =
                    urls.into_iter().filter(|u| !kept.contains(u)).collect();
                if let Err(e) = images.forget(&to_forget).await {
                    Some(format!(
                        "The materials were deleted, but their cached pictures were kept: {e}"
                    ))
                } else {
                    None
                }
            }
            Err(e) => Some(format!(
                "The materials were deleted, but their cached pictures were kept: {e}"
            )),
        },
        Ok(_) => None,
        Err(e) => Some(format!(
            "The materials were deleted, but their cached pictures were kept: {e}"
        )),
    };
    Ok((deleted, unlinked, DeleteMaterialsResult { pictures_kept }))
}

pub fn search_hits(
    query: &str,
    materials: &[MaterialSummary],
    items: &[ItemRecord],
) -> Vec<SearchHit> {
    if query.split_whitespace().next().is_none() {
        return Vec::new();
    }
    let date_of = |iso: &str| iso.get(0..10).unwrap_or("").to_string();
    let host_of = |raw: &str| {
        Url::parse(raw)
            .ok()
            .and_then(|u| {
                u.host_str()
                    .map(|h| h.trim_start_matches("www.").to_string())
            })
            .unwrap_or_else(|| raw.to_string())
    };
    let join_sub = |a: String, b: String| match (a.is_empty(), b.is_empty()) {
        (false, false) => format!("{a} · {b}"),
        (false, true) => a,
        (true, false) => b,
        (true, true) => String::new(),
    };

    let mut out: Vec<SearchHit> = materials
        .iter()
        .map(|m| SearchHit {
            kind: "material".into(),
            id: m.id.clone(),
            title: m.title.clone(),
            subtitle: join_sub(
                m.byline.clone().unwrap_or_else(|| host_of(&m.url)),
                date_of(m.published_at.as_deref().unwrap_or(&m.fetched_at)),
            ),
        })
        .collect();

    let matched: HashSet<_> = materials.iter().map(|m| m.id.as_str()).collect();
    out.extend(
        items
            .iter()
            .filter(|i| {
                !i.material_id
                    .as_deref()
                    .is_some_and(|id| matched.contains(id))
            })
            .map(|i| SearchHit {
                kind: "item".into(),
                id: i.id.clone(),
                title: i.title.clone(),
                subtitle: join_sub(i.source_title.clone(), date_of(&i.published_at)),
            }),
    );
    out.truncate(50);
    out
}

fn dir_bytes(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    let mut sum = 0u64;
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(ft) = entry.file_type() {
            if ft.is_dir() {
                sum += dir_bytes(&p);
            } else if ft.is_file() {
                sum += fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    sum
}

pub fn storage_usage(data_dir: &Path) -> StorageUsage {
    let db_files = [
        DATABASE_FILE.to_string(),
        format!("{DATABASE_FILE}-wal"),
        format!("{DATABASE_FILE}-shm"),
    ];
    let database = db_files
        .iter()
        .map(|name| {
            fs::metadata(data_dir.join(name))
                .map(|m| m.len())
                .unwrap_or(0)
        })
        .sum();
    let media = dir_bytes(&data_dir.join("media"));
    let models = dir_bytes(&data_dir.join("models"));
    StorageUsage {
        materials: dir_bytes(&data_dir.join("materials")),
        images: dir_bytes(&data_dir.join("images")),
        figures: dir_bytes(&data_dir.join("figures")),
        database,
        media: (media > 0).then_some(media),
        models: (models > 0).then_some(models),
    }
}
