use crate::domains::agent::tools::context::{bib_fields, quote_of, JsonMap, TurnExecutionContext};
use crate::domains::agent::tools::registry::{AgentTool, ReadGuard, ToolExecError, ToolOutput};
use crate::domains::agent::tools::types::{BoundedText, BoundedUsize, NonEmptyText};
use crate::domains::materials::model::OpenUrlResult;
use crate::domains::materials::{image_urls_of_record, search_hits};
use crate::ports::BoxFuture;
use schemars::JsonSchema;
use serde::Deserialize;

// ─── library_search ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct LibrarySearchArgs {
    pub query: NonEmptyText<200>,
}

pub struct LibrarySearchTool;

impl AgentTool for LibrarySearchTool {
    const NAME: &'static str = "library_search";
    const PROMPT: &'static str = include_str!("../../prompts/tools/library_search.md");
    const READ_GUARD: ReadGuard = ReadGuard::ExactArgs;
    type Args = LibrarySearchArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(std::future::ready((|| {
            let query = args.query.as_str();
            let mat_hits = ctx.store.search(query).map_err(ToolExecError::runtime)?;
            let item_hits = ctx.items.search(query).map_err(ToolExecError::runtime)?;
            let merged = search_hits(query, &mat_hits, &item_hits);
            let mut hits_json = Vec::new();
            for hit in merged.into_iter().take(20) {
                let mut val = serde_json::to_value(&hit).unwrap();
                if hit.kind == "material" {
                    ctx.mark_seen(hit.id.clone());
                    if let Ok(Some(rec)) = ctx.store.get(&hit.id) {
                        if let Some(m) = val.as_object_mut() {
                            for (k, v) in bib_fields(Some(&rec), true) {
                                m.insert(k, v);
                            }
                        }
                    }
                }
                hits_json.push(val);
            }
            let count = hits_json.len();
            let total_words = query.split_whitespace().count();
            let mut out = serde_json::json!({ "hits": hits_json });
            if total_words > 8 {
                out["note"] = serde_json::Value::String(
                    "Only the first 8 words of the query were used.".into(),
                );
            }
            Ok(ToolOutput::new(
                out,
                format!(
                    "library_search {} → {count} hit{}",
                    quote_of(query),
                    if count == 1 { "" } else { "s" }
                ),
            ))
        })()))
    }
}

// ─── library_recent ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct LibraryRecentArgs {
    /// How many, default 20.
    pub limit: Option<BoundedUsize<1, 100>>,
}

pub struct LibraryRecentTool;

impl AgentTool for LibraryRecentTool {
    const NAME: &'static str = "library_recent";
    const PROMPT: &'static str = include_str!("../../prompts/tools/library_recent.md");
    const READ_GUARD: ReadGuard = ReadGuard::ExactArgs;
    type Args = LibraryRecentArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(std::future::ready((|| {
            let limit = args.limit.map_or(20, |n| n.0);
            let list = ctx.store.list().map_err(ToolExecError::runtime)?;
            let mut materials = Vec::new();
            for summary in list.into_iter().take(limit) {
                ctx.mark_seen(summary.id.clone());
                let rec = ctx.store.get(&summary.id).ok().flatten();
                let mut m = JsonMap::new();
                m.insert("id".into(), serde_json::json!(summary.id));
                m.insert("title".into(), serde_json::json!(summary.title));
                m.insert("url".into(), serde_json::json!(summary.url));
                m.insert(
                    "readingMinutes".into(),
                    serde_json::json!(summary.reading_minutes),
                );
                m.insert("origin".into(), serde_json::json!(summary.origin));
                m.insert("kind".into(), serde_json::json!(summary.kind));
                if let Some(b) = summary.byline {
                    m.insert("byline".into(), serde_json::json!(b));
                }
                if let Some(p) = summary.published_at {
                    m.insert("publishedAt".into(), serde_json::json!(p));
                }
                for (k, v) in bib_fields(rec.as_ref(), false) {
                    m.insert(k, v);
                }
                materials.push(serde_json::Value::Object(m));
            }
            let count = materials.len();
            Ok(ToolOutput::new(
                serde_json::json!({ "materials": materials }),
                format!(
                    "library_recent → {count} material{}",
                    if count == 1 { "" } else { "s" }
                ),
            ))
        })()))
    }
}

// ─── inbox_list ──────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct InboxListArgs {
    /// How many, default 20.
    pub limit: Option<BoundedUsize<1, 100>>,
}

pub struct InboxListTool;

impl AgentTool for InboxListTool {
    const NAME: &'static str = "inbox_list";
    const PROMPT: &'static str = include_str!("../../prompts/tools/inbox_list.md");
    const READ_GUARD: ReadGuard = ReadGuard::ExactArgs;
    type Args = InboxListArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(std::future::ready((|| {
            let limit = args.limit.map_or(20, |n| n.0);
            let items: Vec<serde_json::Value> = ctx
                .items
                .inbox()
                .map_err(ToolExecError::runtime)?
                .into_iter()
                .take(limit)
                .map(|i| {
                    serde_json::json!({
                        "id": i.id,
                        "title": i.title,
                        "sourceTitle": i.source_title,
                        "gist": i.gist,
                        "link": i.link,
                        "publishedAt": i.published_at,
                    })
                })
                .collect();
            let count = items.len();
            Ok(ToolOutput::new(
                serde_json::json!({ "items": items }),
                format!(
                    "inbox_list → {count} item{}",
                    if count == 1 { "" } else { "s" }
                ),
            ))
        })()))
    }
}

// ─── library_import ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct LibraryImportArgs {
    pub url: BoundedText<8, 4096>,
}

pub struct LibraryImportTool;

impl AgentTool for LibraryImportTool {
    const NAME: &'static str = "library_import";
    const PROMPT: &'static str = include_str!("../../prompts/tools/library_import.md");
    type Args = LibraryImportArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let url = args.url.as_str();
            match ctx.store.open_url(url, "web", None).await {
                OpenUrlResult::Ok {
                    material, existing, ..
                } => {
                    ctx.mark_seen(material.id.clone());
                    if existing == Some(true) {
                        return Ok(ToolOutput::new(
                            serde_json::json!({
                                "id": material.id,
                                "title": material.title,
                                "readingMinutes": material.reading_minutes,
                                "existing": true,
                            }),
                            format!(
                                "library_import → {} (already in the library)",
                                quote_of(&material.title)
                            ),
                        ));
                    }
                    let urls = image_urls_of_record(&material);
                    let cache = ctx.images.clone();
                    tokio::spawn(async move {
                        let _ = cache.prefetch(urls, 3).await;
                    });
                    ctx.events.library_changed();
                    Ok(ToolOutput::new(
                        serde_json::json!({
                            "id": material.id,
                            "title": material.title,
                            "readingMinutes": material.reading_minutes,
                        }),
                        format!("library_import → {}", quote_of(&material.title)),
                    ))
                }
                OpenUrlResult::Err { code, message, .. } => Err(ToolExecError::runtime(format!(
                    "Could not import {url}: {message} ({code})"
                ))),
            }
        })
    }
}
