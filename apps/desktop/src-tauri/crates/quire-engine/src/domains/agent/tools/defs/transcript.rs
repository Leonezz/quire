use super::PAGING_RULE;
use crate::domains::agent::prompts::PAGE_CHARS;
use crate::domains::agent::tools::context::{page_slice, quote_of, JsonMap, TurnExecutionContext};
use crate::domains::agent::tools::registry::{AgentTool, ReadGuard, ToolExecError, ToolOutput};
use crate::domains::agent::tools::types::{MaterialId, NonEmptyText, Offset};
use crate::domains::materials::MAX_ARTIFACT_SOURCE;
use crate::infra::time::format_clock;
use crate::ports::BoxFuture;
use schemars::JsonSchema;
use serde::Deserialize;
use std::borrow::Cow;

// ─── transcript_read_raw ─────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TranscriptReadRawArgs {
    pub id: MaterialId,
    /// Character offset; use the previous call's nextOffset.
    pub offset: Option<Offset>,
}

pub struct TranscriptReadRawTool;

impl AgentTool for TranscriptReadRawTool {
    const NAME: &'static str = "transcript_read_raw";
    const READ_GUARD: ReadGuard = ReadGuard::PagedArgs;
    type Args = TranscriptReadRawArgs;

    fn description() -> Cow<'static, str> {
        Cow::Owned(format!(
            "Read the raw unrefined timed cues (`[MM:SS] text`) of a podcast or video material, {PAGE_CHARS} characters per call. {PAGING_RULE} Use this before calling transcript_save_refined."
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
            let mat = ctx
                .store
                .get(id)
                .map_err(ToolExecError::runtime)?
                .ok_or_else(|| {
                    ToolExecError::runtime(format!("Material {id} is not in the library."))
                })?;
            let raw_cues = ctx
                .store
                .read_raw_transcript(id)
                .map_err(ToolExecError::runtime)?
                .ok_or_else(|| {
                    ToolExecError::runtime(format!(
                        "Material {id} ({}) has no raw transcript cues stored.",
                        mat.title
                    ))
                })?;
            ctx.mark_seen(id);
            let formatted = raw_cues
                .iter()
                .map(|c| {
                    let clock = format_clock(c.start_sec);
                    match &c.speaker {
                        Some(sp) if !sp.trim().is_empty() => {
                            format!("[{clock}] {}: {}", sp.trim(), c.text)
                        }
                        _ => format!("[{clock}] {}", c.text),
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            let paged = page_slice(&formatted, offset)?;
            let mut out = JsonMap::new();
            out.insert("id".into(), serde_json::json!(id));
            out.insert("title".into(), serde_json::json!(mat.title));
            if let Some(ref b) = mat.byline {
                out.insert("byline".into(), serde_json::json!(b));
            }
            if let Some(ref pub_name) = mat.publication {
                out.insert("publication".into(), serde_json::json!(pub_name));
            }
            out.insert("cueCount".into(), serde_json::json!(raw_cues.len()));
            if offset == 0 {
                if let Ok(Some(notes_view)) = ctx.store.get_view(id, "shownotes") {
                    if let Some(notes_txt) = notes_view.markdown.or(notes_view.plain) {
                        let snippet: String = notes_txt.chars().take(6000).collect();
                        if !snippet.trim().is_empty() {
                            out.insert("showNotes".into(), serde_json::json!(snippet));
                        }
                    }
                }
            }
            if let Some(po) = paged.as_object() {
                for (k, v) in po {
                    out.insert(k.clone(), v.clone());
                }
            }
            Ok(ToolOutput::new(
                serde_json::Value::Object(out),
                format!(
                    "transcript_read_raw {id} @{offset} → {} cues",
                    raw_cues.len()
                ),
            ))
        })()))
    }
}

// ─── transcript_save_refined ─────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TranscriptSaveRefinedArgs {
    pub id: MaterialId,
    pub markdown: NonEmptyText<MAX_ARTIFACT_SOURCE>,
}

pub struct TranscriptSaveRefinedTool;

impl AgentTool for TranscriptSaveRefinedTool {
    const NAME: &'static str = "transcript_save_refined";
    type Args = TranscriptSaveRefinedArgs;

    fn description() -> Cow<'static, str> {
        Cow::Borrowed(
            "Save a refined, punctuated, speaker-attributed, semantically paragraphed transcript back onto a podcast or video material while preserving its raw cues, timestamps, and highlight anchors. Every paragraph and speaker turn must begin on its own line with a monotonic `[MM:SS]` (or `[H:MM:SS]`) timestamp and optional `**Speaker**: ` label, `## Heading` lines mark topic sections, and total word count must stay within 70%–125% of the raw cues (never summarise).",
        )
    }

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let updated = ctx
                .store
                .refine_material_transcript(args.id.as_str(), args.markdown.as_str())
                .await
                .map_err(ToolExecError::runtime)?;
            ctx.mark_seen(updated.id.clone());
            ctx.events.library_changed();
            let para_count = updated.time_anchors.as_ref().map(|a| a.len()).unwrap_or(0);
            Ok(ToolOutput::new(
                serde_json::json!({
                    "id": updated.id,
                    "title": updated.title,
                    "paragraphs": para_count,
                    "transcriptOrigin": "agent_refined",
                }),
                format!(
                    "transcript_save_refined {} → {para_count} paragraphs",
                    quote_of(&updated.title)
                ),
            ))
        })
    }
}
