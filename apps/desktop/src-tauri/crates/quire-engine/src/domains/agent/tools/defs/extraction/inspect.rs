use crate::domains::agent::tools::context::{quote_of, TurnExecutionContext};
use crate::domains::agent::tools::registry::{AgentTool, ReadGuard, ToolExecError, ToolOutput};
use crate::domains::agent::tools::types::MaterialId;
use crate::ports::BoxFuture;
use schemars::JsonSchema;
use serde::Deserialize;

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ExtractionInspectCaptureArgs {
    pub id: MaterialId,
}

pub struct ExtractionInspectCaptureTool;

impl AgentTool for ExtractionInspectCaptureTool {
    const NAME: &'static str = "extraction_inspect_capture";
    const PROMPT: &'static str =
        include_str!("../../../prompts/tools/extraction_inspect_capture.md");
    const READ_GUARD: ReadGuard = ReadGuard::ExactArgs;
    type Args = ExtractionInspectCaptureArgs;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        _cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        Box::pin(async move {
            let id = args.id.into_inner();
            let inspected = ctx
                .store
                .inspect_material_capture(&id)
                .await
                .map_err(ToolExecError::runtime)?;
            ctx.mark_seen(&id);
            let blocks = inspected
                .get("blockCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let title = inspected
                .get("currentTitle")
                .and_then(|v| v.as_str())
                .unwrap_or(&id)
                .to_string();
            Ok(ToolOutput::new(
                inspected,
                format!(
                    "extraction_inspect_capture {id} → {} ({blocks} blocks)",
                    quote_of(&title)
                ),
            ))
        })
    }
}
