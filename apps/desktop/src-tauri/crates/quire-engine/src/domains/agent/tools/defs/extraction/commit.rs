use super::spec_builder::{build_spec_json, BlockRanges, Selectors};
use crate::domains::agent::tools::context::{quote_of, TurnExecutionContext};
use crate::domains::agent::tools::registry::{AgentTool, ToolExecError, ToolOutput};
use crate::domains::agent::tools::types::{
    BoundedText, BoundedUsize, ExtractionMode, MaterialId, NonEmptyText, PayloadFormat,
};
use crate::domains::materials::MAX_ARTIFACT_SOURCE;
use crate::ports::BoxFuture;
use schemars::JsonSchema;
use serde::Deserialize;

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ExtractionCommitArgs {
    pub id: MaterialId,
    /// Extraction mode: "recipe" (preferred), "blocks", "script_payload", or "markdown".
    pub mode: ExtractionMode,
    /// Whether to save a structurally specific "recipe" rule for future pages on the same host/sender (default true).
    pub save_domain_rule: Option<bool>,
    pub root_selectors: Option<Selectors<12>>,
    pub exclude_root_selector: Option<BoundedText<1, 240>>,
    pub remove_selectors: Option<Selectors<24>>,
    pub title_selectors: Option<Selectors<6>>,
    pub byline_selectors: Option<Selectors<6>>,
    pub published_at_selectors: Option<Selectors<6>>,
    pub subtitle_selectors: Option<Selectors<6>>,
    pub hero_figure_selectors: Option<Selectors<6>>,
    pub unwrap_selectors: Option<Selectors<12>>,
    pub callout_selector: Option<BoundedText<1, 240>>,
    pub footnote_selector: Option<BoundedText<1, 240>>,
    pub keep_ranges: Option<BlockRanges>,
    pub drop_blocks: Option<BlockRanges>,
    pub script_index: Option<BoundedUsize<0, 64>>,
    pub json_path: Option<BoundedText<1, 240>>,
    pub payload_format: Option<PayloadFormat>,
    pub markdown: Option<NonEmptyText<MAX_ARTIFACT_SOURCE>>,
    pub title_override: Option<BoundedText<1, 300>>,
    pub byline_override: Option<BoundedText<1, 200>>,
    pub published_at_override: Option<BoundedText<1, 64>>,
}

pub struct ExtractionCommitTool;

impl AgentTool for ExtractionCommitTool {
    const NAME: &'static str = "extraction_commit";
    const PROMPT: &'static str = include_str!("../../../prompts/tools/extraction_commit.md");
    type Args = ExtractionCommitArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let id = args.id.into_inner();
            let mode_str = args.mode.as_str();
            let save_rule = args.save_domain_rule.unwrap_or(true);
            let spec = build_spec_json(
                args.mode,
                args.root_selectors,
                args.exclude_root_selector,
                args.remove_selectors,
                args.title_selectors,
                args.byline_selectors,
                args.published_at_selectors,
                args.subtitle_selectors,
                args.hero_figure_selectors,
                args.unwrap_selectors,
                args.callout_selector,
                args.footnote_selector,
                args.keep_ranges,
                args.drop_blocks,
                args.script_index,
                args.json_path,
                args.payload_format,
                args.markdown,
                args.title_override,
                args.byline_override,
                args.published_at_override,
            )?;
            let (updated, saved_scope, report) = ctx
                .store
                .commit_material_extraction(&id, &spec, save_rule)
                .await
                .map_err(ToolExecError::runtime)?;
            ctx.mark_seen(&updated.id);
            ctx.events.library_changed();
            let words = report.get("words").and_then(|v| v.as_u64()).unwrap_or(0);
            let rule_note = match &saved_scope {
                Some(scope) => format!(" · saved rule ({scope})"),
                None => String::new(),
            };
            Ok(ToolOutput::new(
                serde_json::json!({
                    "id": updated.id,
                    "title": updated.title,
                    "readingMinutes": updated.reading_minutes,
                    "extraction": updated.extraction,
                    "savedDomainRule": saved_scope,
                    "report": report,
                }),
                format!(
                    "extraction_commit ({mode_str}) → {} ({words} words{rule_note})",
                    quote_of(&updated.title)
                ),
            ))
        })
    }
}
