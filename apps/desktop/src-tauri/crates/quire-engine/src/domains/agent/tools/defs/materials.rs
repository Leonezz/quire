use super::{CITE_RULE, PAGING_RULE};
use crate::domains::agent::prompts::PAGE_CHARS;
use crate::domains::agent::tools::context::{
    bib_fields, page_slice, quote_of, JsonMap, TurnExecutionContext,
};
use crate::domains::agent::tools::registry::{AgentTool, ReadGuard, ToolExecError, ToolOutput};
use crate::domains::agent::tools::types::{MaterialId, Offset};
use crate::ports::BoxFuture;
use schemars::JsonSchema;
use serde::Deserialize;
use std::borrow::Cow;

// ─── material_read ───────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MaterialReadArgs {
    pub id: MaterialId,
    /// Character offset; use the previous call's nextOffset.
    pub offset: Option<Offset>,
}

pub struct MaterialReadTool;

impl AgentTool for MaterialReadTool {
    const NAME: &'static str = "material_read";
    const READ_GUARD: ReadGuard = ReadGuard::PagedArgs;
    type Args = MaterialReadArgs;

    fn description() -> Cow<'static, str> {
        Cow::Owned(format!(
            "Read a material's text as Markdown (an artifact as its source: Markdown, code, HTML, React, Mermaid or SVG), {PAGE_CHARS} characters per call. {PAGING_RULE} Read before you summarise, verify or quote. {CITE_RULE}"
        ))
    }

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(std::future::ready((|| {
            let id = args.id.as_str();
            let offset = args.offset.unwrap_or_default().0;
            let mat = ctx.store.get(id).map_err(ToolExecError::runtime)?.ok_or_else(|| {
                ToolExecError::runtime(format!(
                    "Material {id} is not in the library. Find ids with library_search or library_recent."
                ))
            })?;
            let content = mat
                .artifact_source
                .as_deref()
                .or(mat.markdown.as_deref())
                .or(mat.plain.as_deref())
                .ok_or_else(|| {
                    ToolExecError::runtime(format!(
                        "Material {id} ({}) has no text to read; it is probably a scanned PDF.",
                        mat.title
                    ))
                })?;
            ctx.mark_seen(id);
            let paged = page_slice(content, offset)?;
            let mut out = JsonMap::new();
            out.insert("id".into(), serde_json::json!(id));
            out.insert("title".into(), serde_json::json!(mat.title));
            if let Some(ref b) = mat.byline {
                out.insert("byline".into(), serde_json::json!(b));
            }
            out.insert("url".into(), serde_json::json!(mat.url));
            for (k, v) in bib_fields(Some(&mat), false) {
                out.insert(k, v);
            }
            if let Some(po) = paged.as_object() {
                for (k, v) in po {
                    out.insert(k.clone(), v.clone());
                }
            }
            Ok(ToolOutput::new(
                serde_json::Value::Object(out),
                format!("material_read {id} @{offset} → {}", quote_of(&mat.title)),
            ))
        })()))
    }
}

// ─── material_source ─────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MaterialSourceArgs {
    pub id: MaterialId,
    /// Character offset; use the previous call's nextOffset.
    pub offset: Option<Offset>,
}

pub struct MaterialSourceTool;

impl AgentTool for MaterialSourceTool {
    const NAME: &'static str = "material_source";
    const READ_GUARD: ReadGuard = ReadGuard::PagedArgs;
    type Args = MaterialSourceArgs;

    fn description() -> Cow<'static, str> {
        Cow::Owned(format!(
            "The captured raw page of a material as readable text with its structure (blank lines between blocks, # headings, - list items, fenced code, [text](href) links), {PAGE_CHARS} characters per call, navigation and chrome included. Use it for a rebuild when the extracted text is broken. {PAGING_RULE} Only materials fetched with capture on have it."
        ))
    }

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let id = args.id.into_inner();
            let offset = args.offset.unwrap_or_default().0;
            let mat = ctx.store.get(&id).map_err(ToolExecError::runtime)?.ok_or_else(|| {
                ToolExecError::runtime(format!(
                    "Material {id} is not in the library. Find ids with library_search or library_recent."
                ))
            })?;
            if mat.capture.is_none() {
                return Err(ToolExecError::runtime(format!(
                    "Material {id} ({}) has no captured page: it was fetched with capture off, dropped as a file, or is a PDF or an artifact. There is nothing to rebuild from; read it with material_read instead.",
                    mat.title
                )));
            }
            ctx.mark_seen(id.clone());
            let text = match cache.as_ref() {
                Some((cid, ctext)) if cid == &id => ctext.clone(),
                _ => {
                    let t = ctx
                        .store
                        .capture_text(&id)
                        .await
                        .map_err(ToolExecError::runtime)?
                        .ok_or_else(|| {
                            ToolExecError::runtime(format!(
                                "Material {id} ({}) has a capture record but its page file is missing.",
                                mat.title
                            ))
                        })?;
                    *cache = Some((id.clone(), t.clone()));
                    t
                }
            };
            let paged = page_slice(&text, offset)?;
            let mut out = JsonMap::new();
            out.insert("id".into(), serde_json::json!(id));
            out.insert("title".into(), serde_json::json!(mat.title));
            out.insert("url".into(), serde_json::json!(mat.url));
            if let Some(po) = paged.as_object() {
                for (k, v) in po {
                    out.insert(k.clone(), v.clone());
                }
            }
            Ok(ToolOutput::new(
                serde_json::Value::Object(out),
                format!("material_source {id} @{offset} → {}", quote_of(&mat.title)),
            ))
        })
    }
}

// ─── material_annotations ────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MaterialAnnotationsArgs {
    pub id: MaterialId,
}

pub struct MaterialAnnotationsTool;

impl AgentTool for MaterialAnnotationsTool {
    const NAME: &'static str = "material_annotations";
    const READ_GUARD: ReadGuard = ReadGuard::ExactArgs;
    type Args = MaterialAnnotationsArgs;

    fn description() -> Cow<'static, str> {
        Cow::Borrowed(
            "The reader's own highlights and notes on a material (quote, note, kind, color, createdAt). Use it to learn what the reader marked as important or asked about before answering about the material.",
        )
    }

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(std::future::ready((|| {
            let id = args.id.as_str();
            if !ctx.store.has(id) {
                return Err(ToolExecError::runtime(format!(
                    "Material {id} is not in the library."
                )));
            }
            ctx.mark_seen(id);
            let list = ctx.annotations.list(id).map_err(ToolExecError::runtime)?;
            let mapped: Vec<serde_json::Value> = list
                .into_iter()
                .map(|a| {
                    let mut m = JsonMap::new();
                    m.insert("quote".into(), serde_json::json!(a.quote));
                    m.insert("kind".into(), serde_json::json!(a.kind));
                    m.insert("color".into(), serde_json::json!(a.color));
                    m.insert("createdAt".into(), serde_json::json!(a.created_at));
                    if let Some(n) = a.note {
                        m.insert("note".into(), serde_json::json!(n));
                    }
                    serde_json::Value::Object(m)
                })
                .collect();
            let count = mapped.len();
            Ok(ToolOutput::new(
                serde_json::json!({ "annotations": mapped }),
                format!("material_annotations {id} → {count}"),
            ))
        })()))
    }
}
