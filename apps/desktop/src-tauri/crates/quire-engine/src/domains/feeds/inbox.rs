use super::arxiv::arxiv_id_of;
use super::event_store::EventStore;
use super::item_store::ItemStore;
use super::model::ItemRecord;
use crate::domains::mail::{heal_email_item, read_archived_email_for_item, EMAIL_KIND};
use crate::domains::materials::model::{MaterialMeta, MaterialRecord, OpenUrlResult};
use crate::domains::materials::{FeedMaterialInput, MaterialStore};
use crate::ports::EventPublisher;

async fn materialize_arxiv(
    item: &ItemRecord,
    store: &MaterialStore,
    meta: Option<MaterialMeta>,
) -> OpenUrlResult {
    if arxiv_id_of(&item.link).is_none() {
        return OpenUrlResult::failure(
            "ARXIV_ID_INVALID",
            format!("Not an arXiv link: {}", item.link),
        );
    }
    store.open_url(&item.link, "feed", meta).await
}

async fn materialize_feed_item(
    item: &ItemRecord,
    items: &ItemStore,
    store: &MaterialStore,
    meta: Option<MaterialMeta>,
) -> OpenUrlResult {
    let page = store.open_url(&item.link, "feed", meta.clone()).await;
    if matches!(page, OpenUrlResult::Ok { .. }) {
        return page;
    }
    let content = match items.content(&item.id) {
        Ok(Some(content)) => content,
        Ok(None) => return page,
        Err(err) => return OpenUrlResult::failure("ITEM_READ_FAILED", err.to_string()),
    };
    match store.save_from_feed(FeedMaterialInput {
        existing_id: None,
        is_email: false,
        url: item.link.clone(),
        title: item.title.clone(),
        byline: None,
        published_at: Some(item.published_at.clone()),
        lang: item.signals.lang.clone(),
        meta,
        content,
        capture_html: None,
        extraction: None,
    }) {
        Ok(mat) => OpenUrlResult::success(mat, false),
        Err(msg) => OpenUrlResult::failure("NORMALIZE_FAILED", msg.to_string()),
    }
}

/// A newsletter issue is read from the mail itself, never re-fetched: the "view in browser"
/// page is often tracked, paywalled or missing. If normalization failed during ingest,
/// re-extract from the archived `.eml.gz` on disk before materializing.
async fn materialize_email_item(
    item: &ItemRecord,
    items: &ItemStore,
    store: &MaterialStore,
    meta: Option<MaterialMeta>,
) -> OpenUrlResult {
    let mut current_content = match items.content(&item.id) {
        Ok(content) => content,
        Err(err) => return OpenUrlResult::failure("ITEM_READ_FAILED", err.to_string()),
    };
    let mut current_url = item.link.clone();
    let mut current_title = item.title.clone();
    let mut current_meta = meta;
    let archived = match read_archived_email_for_item(items.db(), &item.id) {
        Ok(parsed) => parsed,
        Err(crate::error::EngineError::Io(error))
            if current_content.as_ref().is_some_and(|c| c.has_body()) =>
        {
            tracing::warn!(%error, item_id = %item.id, "Could not attach the email archive to a readable issue");
            None
        }
        Err(error) => return OpenUrlResult::failure("ITEM_READ_FAILED", error.to_string()),
    };
    let mut extraction = item.signals.extraction.clone();

    if current_content.as_ref().is_none_or(|c| !c.has_body()) {
        if let Some(parsed) = &archived {
            let (healed, link, healed_title, healed_meta, healed_extraction) =
                match heal_email_item(item, items, store.normalizer(), parsed).await {
                    Ok(Some(value)) => value,
                    Ok(None) => return OpenUrlResult::failure(
                        "CONTENT_DOCUMENT_MISSING",
                        "Could not extract a readable document from the archived email.",
                    ),
                    Err(error) => return OpenUrlResult::failure("ITEM_SAVE_FAILED", error.to_string()),
                };
            current_content = Some(healed);
            current_url = link;
            if let Some(title) = healed_title {
                current_title = title;
            }
            if healed_meta.is_some() {
                current_meta = healed_meta;
            }
            extraction = healed_extraction;
        }
    }

    let Some(content) = current_content.filter(|c| c.has_body()) else {
        return OpenUrlResult::failure(
            "CONTENT_DOCUMENT_MISSING",
            "This issue has no readable document or archived message to extract.",
        );
    };
    let byline = current_meta
        .as_ref()
        .and_then(|m| m.creators.as_ref())
        .and_then(|c| c.first())
        .map(|c| c.name.clone());
    match store.save_from_feed(FeedMaterialInput {
        existing_id: item.material_id.clone(),
        is_email: true,
        url: current_url,
        title: current_title,
        byline,
        published_at: Some(item.published_at.clone()),
        lang: item.signals.lang.clone(),
        meta: current_meta,
        content,
        capture_html: archived.and_then(|mail| mail.html).map(String::into_bytes),
        extraction,
    }) {
        Ok(mat) => OpenUrlResult::success(mat, false),
        Err(msg) => OpenUrlResult::failure("NORMALIZE_FAILED", msg.to_string()),
    }
}

async fn material_of_item(
    item: &ItemRecord,
    items: &ItemStore,
    store: &MaterialStore,
) -> Result<(MaterialRecord, bool), (String, String)> {
    if let Some(ref mid) = item.material_id {
        if let Some(existing) = store
            .get(mid)
            .map_err(|e| e.into_coded_pair("MATERIAL_READ_FAILED"))?
        {
            // An existing material belongs to the user. Its stored metadata,
            // notes and capture survive even when a projection is unavailable.
            // Only an explicit re-extraction may replace that material's body.
            return Ok((existing, false));
        }
    }
    let read_error = |e: crate::error::EngineError| e.into_coded_pair("ITEM_READ_FAILED");
    let meta = items.meta(&item.id).map_err(read_error)?;
    let res = if item.source_kind == "arxiv" {
        materialize_arxiv(item, store, meta).await
    } else if item.source_kind == "youtube" || item.signals.video_id.is_some() {
        let content = items.content(&item.id).map_err(read_error)?;
        store.materialize_youtube_item(item, content, meta).await
    } else if item.signals.enclosure_url.is_some() && item.signals.media.as_deref() == Some("audio")
    {
        let content = items.content(&item.id).map_err(read_error)?;
        store.materialize_podcast_item(item, content, meta).await
    } else if item.source_kind == EMAIL_KIND {
        materialize_email_item(item, items, store, meta).await
    } else {
        materialize_feed_item(item, items, store, meta).await
    };
    match res {
        OpenUrlResult::Ok { material, .. } => Ok((*material, true)),
        OpenUrlResult::Err { code, message, .. } => Err((code, message)),
    }
}

enum ItemAction {
    Read { restart: bool },
    Keep,
}

async fn apply_item_action(
    action: ItemAction,
    id: &str,
    items: &ItemStore,
    events: &EventStore,
    store: &MaterialStore,
    publisher: &dyn EventPublisher,
) -> OpenUrlResult {
    let item = match items.get(id) {
        Ok(Some(item)) => item,
        Ok(None) => {
            return OpenUrlResult::failure(
                "ITEM_NOT_FOUND",
                "This item is no longer in the library.",
            )
        }
        Err(err) => return OpenUrlResult::failure("ITEM_READ_FAILED", err.to_string()),
    };
    let (material, fresh) = match material_of_item(&item, items, store).await {
        Ok(pair) => pair,
        Err((code, msg)) => return OpenUrlResult::failure(code, msg),
    };
    let (saved, kind, reference) = match action {
        ItemAction::Read { restart } => {
            (items.mark_opened(id, &material.id, restart), "opened", id)
        }
        ItemAction::Keep => (
            items.mark_kept(id, &material.id),
            "kept",
            material.id.as_str(),
        ),
    };
    // The material has already been persisted even if the item disappeared during the fetch.
    if fresh {
        publisher.library_changed();
    }
    if let Err(err) = saved {
        let (code, message) = err.into_coded_pair("ITEM_SAVE_FAILED");
        return OpenUrlResult::failure(code, message);
    }
    if let Err(error) = events.record(kind, reference) {
        tracing::warn!(%error, kind, "Could not record reading activity");
    }
    publisher.sources_changed();
    OpenUrlResult::success(material, false)
}

pub async fn read_item(
    id: &str,
    restart: bool,
    items: &ItemStore,
    events: &EventStore,
    store: &MaterialStore,
    publisher: &dyn EventPublisher,
) -> OpenUrlResult {
    apply_item_action(
        ItemAction::Read { restart },
        id,
        items,
        events,
        store,
        publisher,
    )
    .await
}

pub async fn keep_item(
    id: &str,
    items: &ItemStore,
    events: &EventStore,
    store: &MaterialStore,
    publisher: &dyn EventPublisher,
) -> OpenUrlResult {
    apply_item_action(ItemAction::Keep, id, items, events, store, publisher).await
}
