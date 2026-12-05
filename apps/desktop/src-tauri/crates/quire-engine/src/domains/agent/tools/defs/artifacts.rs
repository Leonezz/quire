use crate::domains::agent::tools::context::{artifact_tool_value, quote_of, TurnExecutionContext};
use crate::domains::agent::tools::registry::{AgentTool, ToolExecError, ToolOutput};
use crate::domains::agent::tools::types::{
    ArtifactKind, BoundedText, MaterialId, NonEmptyText, SourceIds,
};
use crate::domains::materials::{SaveArtifactInput, UpdateArtifactChange, MAX_ARTIFACT_SOURCE};
use crate::ports::BoxFuture;
use schemars::JsonSchema;
use serde::Deserialize;

// ─── artifact_write ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ArtifactWriteArgs {
    pub title: NonEmptyText<200>,
    /// What the artifact is; markdown when omitted.
    #[serde(rename = "type")]
    pub kind: Option<ArtifactKind>,
    pub language: Option<NonEmptyText<40>>,
    #[serde(alias = "markdown")]
    pub content: NonEmptyText<MAX_ARTIFACT_SOURCE>,
    pub sources: SourceIds<1, 50>,
}

pub struct ArtifactWriteTool;

impl AgentTool for ArtifactWriteTool {
    const NAME: &'static str = "artifact_write";
    const PROMPT: &'static str = include_str!("../../prompts/tools/artifact_write.md");
    type Args = ArtifactWriteArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let lineage = ctx.verify_seen_sources(args.sources)?;
            let saved = ctx
                .store
                .save_artifact(SaveArtifactInput {
                    title: args.title.into_inner(),
                    artifact_type: Some(args.kind.unwrap_or_default().as_str().into()),
                    source: Some(args.content.into_inner()),
                    markdown: None,
                    language: args.language.map(NonEmptyText::into_inner),
                    lineage,
                })
                .await
                .map_err(ToolExecError::runtime)?;
            ctx.mark_seen(saved.id.clone());
            ctx.events.library_changed();
            Ok(ToolOutput::new(
                artifact_tool_value(&saved),
                format!("artifact_write {} → {}", quote_of(&saved.title), saved.id),
            ))
        })
    }
}

// ─── artifact_update ─────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ArtifactUpdateArgs {
    pub id: MaterialId,
    pub old_str: NonEmptyText<MAX_ARTIFACT_SOURCE>,
    pub new_str: BoundedText<0, MAX_ARTIFACT_SOURCE>,
    pub sources: Option<SourceIds<0, 50>>,
}

pub struct ArtifactUpdateTool;

impl AgentTool for ArtifactUpdateTool {
    const NAME: &'static str = "artifact_update";
    const PROMPT: &'static str = include_str!("../../prompts/tools/artifact_update.md");
    type Args = ArtifactUpdateArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let lineage = args
                .sources
                .map(|s| ctx.verify_seen_sources(s))
                .transpose()?;
            let change = UpdateArtifactChange {
                source: None,
                edit: Some((args.old_str.into_inner(), args.new_str.into_inner())),
                title: None,
                lineage,
            };
            let saved = ctx
                .store
                .update_artifact(args.id.as_str(), change)
                .await
                .map_err(ToolExecError::runtime)?;
            ctx.mark_seen(saved.id.clone());
            ctx.events.library_changed();
            let ver = saved.artifact.as_ref().map(|a| a.version).unwrap_or(1);
            Ok(ToolOutput::new(
                artifact_tool_value(&saved),
                format!(
                    "artifact_update {} → {} v{ver}",
                    quote_of(&saved.title),
                    saved.id
                ),
            ))
        })
    }
}

// ─── artifact_rewrite ────────────────────────────────────────────────────────

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ArtifactRewriteArgs {
    pub id: MaterialId,
    pub content: NonEmptyText<MAX_ARTIFACT_SOURCE>,
    pub title: Option<NonEmptyText<200>>,
    pub sources: Option<SourceIds<0, 50>>,
}

pub struct ArtifactRewriteTool;

impl AgentTool for ArtifactRewriteTool {
    const NAME: &'static str = "artifact_rewrite";
    const PROMPT: &'static str = include_str!("../../prompts/tools/artifact_rewrite.md");
    type Args = ArtifactRewriteArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let lineage = args
                .sources
                .map(|s| ctx.verify_seen_sources(s))
                .transpose()?;
            let change = UpdateArtifactChange {
                source: Some(args.content.into_inner()),
                edit: None,
                title: args.title.map(NonEmptyText::into_inner),
                lineage,
            };
            let saved = ctx
                .store
                .update_artifact(args.id.as_str(), change)
                .await
                .map_err(ToolExecError::runtime)?;
            ctx.mark_seen(saved.id.clone());
            ctx.events.library_changed();
            let ver = saved.artifact.as_ref().map(|a| a.version).unwrap_or(1);
            Ok(ToolOutput::new(
                artifact_tool_value(&saved),
                format!(
                    "artifact_rewrite {} → {} v{ver}",
                    quote_of(&saved.title),
                    saved.id
                ),
            ))
        })
    }
}
