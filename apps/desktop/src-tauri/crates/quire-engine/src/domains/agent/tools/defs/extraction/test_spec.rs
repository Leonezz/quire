use super::spec_builder::{build_spec_json, BlockRanges, Selectors};
use crate::domains::agent::tools::context::TurnExecutionContext;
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
pub struct ExtractionTestSpecArgs {
    pub id: MaterialId,
    /// Extraction mode: "recipe" (preferred CSS selector contract), "blocks" (B0..Bn ranges), "script_payload" (CSR JSON), or "markdown".
    pub mode: ExtractionMode,
    /// Mode "recipe": ordered CSS selectors for the main article container.
    pub root_selectors: Option<Selectors<12>>,
    /// Mode "recipe": CSS selector for containers that must not be chosen as root (e.g. ".post-card, .comment").
    pub exclude_root_selector: Option<BoundedText<1, 240>>,
    /// Mode "recipe": CSS selectors to strip inside the matched root (comments, share buttons, ads, related cards).
    pub remove_selectors: Option<Selectors<24>>,
    /// Mode "recipe": CSS selectors for the article title.
    pub title_selectors: Option<Selectors<6>>,
    /// Mode "recipe": CSS selectors for the author/byline.
    pub byline_selectors: Option<Selectors<6>>,
    /// Mode "recipe": CSS selectors for the publication timestamp.
    pub published_at_selectors: Option<Selectors<6>>,
    /// Mode "recipe": CSS selectors for a subtitle/dek situated outside the body container.
    pub subtitle_selectors: Option<Selectors<6>>,
    /// Mode "recipe": CSS selectors for a hero figure/image situated outside the body container.
    pub hero_figure_selectors: Option<Selectors<6>>,
    /// Mode "recipe": CSS selectors for wrapper elements to unwrap while keeping their children.
    pub unwrap_selectors: Option<Selectors<12>>,
    /// Mode "recipe": CSS selector for aside/callout boxes to convert into structured callouts.
    pub callout_selector: Option<BoundedText<1, 240>>,
    /// Mode "recipe": CSS selector for inline footnote elements to convert into numbered endnotes.
    pub footnote_selector: Option<BoundedText<1, 240>>,
    /// Mode "blocks": block id ranges from `extraction_inspect_capture` (e.g. ["B4..B38", "B41"]).
    pub keep_ranges: Option<BlockRanges>,
    /// Mode "blocks": individual block ids to drop inside `keep_ranges` (e.g. ["B19"]).
    pub drop_blocks: Option<BlockRanges>,
    /// Mode "script_payload": 0-based `<script>` index reported by `extraction_inspect_capture`.
    pub script_index: Option<BoundedUsize<0, 64>>,
    /// Mode "script_payload": dot-separated JSON path to the HTML or Markdown string.
    pub json_path: Option<BoundedText<1, 240>>,
    /// Mode "script_payload": whether the string at `json_path` is "html" or "markdown".
    pub payload_format: Option<PayloadFormat>,
    /// Mode "markdown": verbatim cleaned Markdown when DOM structure is irreparably broken.
    pub markdown: Option<NonEmptyText<MAX_ARTIFACT_SOURCE>>,
    /// Optional explicit title override for modes "blocks", "script_payload", or "markdown".
    pub title_override: Option<BoundedText<1, 300>>,
    /// Optional explicit byline override.
    pub byline_override: Option<BoundedText<1, 200>>,
    /// Optional explicit ISO date override.
    pub published_at_override: Option<BoundedText<1, 64>>,
}

pub struct ExtractionTestSpecTool;

impl AgentTool for ExtractionTestSpecTool {
    const NAME: &'static str = "extraction_test_spec";
    const PROMPT: &'static str = include_str!("../../../prompts/tools/extraction_test_spec.md");
    type Args = ExtractionTestSpecArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let id = args.id.into_inner();
            let mode_str = args.mode.as_str();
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
            let report = ctx
                .store
                .test_material_extraction(&id, &spec)
                .await
                .map_err(ToolExecError::runtime)?;
            let ok = report.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let words = report.get("words").and_then(|v| v.as_u64()).unwrap_or(0);
            let summary = if ok {
                format!("extraction_test_spec ({mode_str}) → {words} words")
            } else {
                let err = report
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("failed");
                format!("extraction_test_spec ({mode_str}) → {err}")
            };
            Ok(ToolOutput::new(report, summary))
        })
    }
}
