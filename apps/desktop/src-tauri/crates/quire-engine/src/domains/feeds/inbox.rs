use super::arxiv::arxiv_id_of;
use super::event_store::EventStore;
use super::item_store::ItemStore;
use super::model::ItemRecord;
use crate::domains::mail::{heal_email_item, EMAIL_KIND};
use crate::domains::materials::model::{
    view_label, MaterialMeta, MaterialRecord, MaterialView, OpenUrlResult,
};
use crate::domains::materials::{FeedMaterialInput, MaterialStore};
use crate::ports::EventPublisher;

fn with_arxiv_view(
    store: &MaterialStore,
    mat: MaterialRecord,
    view: MaterialView,
) -> OpenUrlResult {
    if mat.ready_views.contains(&view.id) {
        return OpenUrlResult::success(mat, false);
    }
    match store.register_view(&mat.id, view) {
        Ok(updated) => OpenUrlResult::success(updated, false),
        Err(msg) => OpenUrlResult::failure("NORMALIZE_FAILED", msg.to_string()),
    }
}

async fn materialize_arxiv(
    item: &ItemRecord,
    store: &MaterialStore,
    meta: Option<MaterialMeta>,
) -> OpenUrlResult {
    let Some(id) = arxiv_id_of(&item.link) else {
        return OpenUrlResult::failure(
            "ARXIV_ID_INVALID",
            format!("Not an arXiv link: {}", item.link),
        );
    };
    let html_url = format!("https://arxiv.org/html/{id}");
    let pdf_url = format!("https://arxiv.org/pdf/{id}");

    let html = store.open_url(&html_url, "feed", meta.clone()).await;
    let html_err = match html {
        OpenUrlResult::Ok { material, .. } => {
            return with_arxiv_view(
                store,
                *material,
                MaterialView {
                    id: "pdf".into(),
                    label: view_label("pdf").into(),
                    url: pdf_url,
                    media_type: "application/pdf".into(),
                    status: "available".into(),
                    fetched_at: None,
                    byte_length: None,
                    pdf: None,
                    error: None,
                },
            );
        }
        OpenUrlResult::Err { code, message, .. } => (code, message),
    };

    let pdf = store.open_url(&pdf_url, "feed", meta).await;
    match pdf {
        OpenUrlResult::Ok { material, .. } => {
            let no_html = html_err.0 == "HTTP_404" || html_err.0 == "HTTP_410";
            let web_view = MaterialView {
                id: "web".into(),
                label: view_label("web").into(),
                url: html_url,
                media_type: "text/html".into(),
                status: if no_html {
                    "available".into()
                } else {
                    "failed".into()
                },
                fetched_at: None,
                byte_length: None,
                pdf: None,
                error: if no_html { None } else { Some(html_err.1) },
            };
            with_arxiv_view(store, *material, web_view)
        }
        OpenUrlResult::Err { code, message, .. } => OpenUrlResult::failure(
            code,
            format!(
                "Neither the HTML rendering ({}) nor the PDF ({message}) of {id} could be read.",
                html_err.1
            ),
        ),
    }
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
    let Some(content) = items.content(&item.id).ok().flatten() else {
        return page;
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
/// page is often tracked, paywalled or missing. If an earlier ingest stored no reader AST,
/// re-extract from the archived `.eml.gz` on disk before materializing.
async fn materialize_email_item(
    item: &ItemRecord,
    items: &ItemStore,
    store: &MaterialStore,
    meta: Option<MaterialMeta>,
) -> OpenUrlResult {
    let mut current_content = items.content(&item.id).ok().flatten();
    let mut current_url = item.link.clone();
    let mut current_meta = meta;
    let capture_html = crate::domains::mail::read_archived_email_html(&item.id, items);
    let mut current_extraction = None;

    let needs_heal = capture_html.is_some()
        || current_content
            .as_ref()
            .is_none_or(|c| c.reader.is_none());
    if needs_heal {
        if let Some((healed, link, healed_meta, healed_extraction)) =
            heal_email_item(item, items, store.normalizer()).await
        {
            current_content = Some(healed);
            current_url = link;
            if healed_meta.is_some() {
                current_meta = healed_meta;
            }
            current_extraction = healed_extraction;
        }
    }

    let Some(content) = current_content else {
        return OpenUrlResult::failure(
            "ITEM_NOT_FOUND",
            "This newsletter issue has no stored content.",
        );
    };
    let byline = current_meta
        .as_ref()
        .and_then(|m| m.creators.as_ref())
        .and_then(|c| c.first())
        .map(|c| c.name.clone());
    let extraction = current_extraction.or_else(|| {
        capture_html.as_ref().map(|_| crate::domains::materials::model::ExtractionInfo {
            origin: "generic_fallback".into(),
            key: None,
            updated_at: None,
            has_previous: false,
            provisional: false,
        })
    });
    match store.save_from_feed(FeedMaterialInput {
        existing_id: item.material_id.clone(),
        is_email: true,
        url: current_url,
        title: item.title.clone(),
        byline,
        published_at: Some(item.published_at.clone()),
        lang: item.signals.lang.clone(),
        meta: current_meta,
        content,
        capture_html,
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
        if let Ok(Some(existing)) = store.get(mid) {
            let empty_email = item.source_kind == EMAIL_KIND
                && existing.reader.is_none()
                && existing.markdown.as_deref().unwrap_or("").trim().is_empty()
                && existing.plain.as_deref().unwrap_or("").trim().is_empty();
            if !empty_email {
                return Ok((existing, false));
            }
        }
    }
    let meta = items.meta(&item.id).ok().flatten();
    let res = if item.source_kind == "arxiv" {
        materialize_arxiv(item, store, meta).await
    } else if item.source_kind == "youtube" || item.signals.video_id.is_some() {
        let content = items.content(&item.id).ok().flatten();
        store.materialize_youtube_item(item, content, meta).await
    } else if item.signals.enclosure_url.is_some()
        && item.signals.media.as_deref() == Some("audio")
    {
        let content = items.content(&item.id).ok().flatten();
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

pub async fn read_item(
    id: &str,
    items: &ItemStore,
    events: &EventStore,
    store: &MaterialStore,
    publisher: &dyn EventPublisher,
) -> OpenUrlResult {
    let Some(item) = items.get(id).ok().flatten() else {
        return OpenUrlResult::failure("ITEM_NOT_FOUND", "This item is no longer in the library.");
    };
    match material_of_item(&item, items, store).await {
        Ok((material, fresh)) => {
            let _ = items.mark_opened(id, &material.id);
            let _ = events.record("opened", id);
            if fresh {
                publisher.library_changed();
                publisher.sources_changed();
            }
            OpenUrlResult::success(material, false)
        }
        Err((code, msg)) => OpenUrlResult::failure(code, msg),
    }
}

pub async fn keep_item(
    id: &str,
    items: &ItemStore,
    events: &EventStore,
    store: &MaterialStore,
    publisher: &dyn EventPublisher,
) -> OpenUrlResult {
    let Some(item) = items.get(id).ok().flatten() else {
        return OpenUrlResult::failure("ITEM_NOT_FOUND", "This item is no longer in the library.");
    };
    match material_of_item(&item, items, store).await {
        Ok((material, fresh)) => {
            let _ = items.mark_kept(id, &material.id);
            let _ = events.record("kept", &material.id);
            if fresh {
                publisher.library_changed();
            }
            publisher.sources_changed();
            OpenUrlResult::success(material, false)
        }
        Err((code, msg)) => OpenUrlResult::failure(code, msg),
    }
}
