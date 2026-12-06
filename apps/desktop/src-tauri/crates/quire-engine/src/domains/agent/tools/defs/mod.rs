pub mod artifacts;
pub mod extraction;
pub mod library;
pub mod materials;
pub mod transcript;

use self::artifacts::{ArtifactRewriteTool, ArtifactUpdateTool, ArtifactWriteTool};
use self::extraction::{
    ExtractionCommitTool, ExtractionInspectCaptureTool, ExtractionTestSpecTool,
};
use self::library::{InboxListTool, LibraryImportTool, LibraryRecentTool, LibrarySearchTool};
use self::materials::{MaterialAnnotationsTool, MaterialReadTool, MaterialSourceTool};
use self::transcript::{TranscriptReadRawTool, TranscriptSaveRefinedTool};
use super::registry::{register_agent_tools, ToolRegistry};
use crate::domains::agent::codex::DynamicTool;
use std::sync::LazyLock;

pub static AGENT_TOOLS: LazyLock<ToolRegistry> = LazyLock::new(|| {
    register_agent_tools![
        LibrarySearchTool,
        LibraryRecentTool,
        MaterialReadTool,
        MaterialAnnotationsTool,
        InboxListTool,
        LibraryImportTool,
        MaterialSourceTool,
        ArtifactWriteTool,
        ArtifactUpdateTool,
        ArtifactRewriteTool,
        TranscriptReadRawTool,
        TranscriptSaveRefinedTool,
        ExtractionInspectCaptureTool,
        ExtractionTestSpecTool,
        ExtractionCommitTool,
    ]
});

pub fn agent_tools() -> Vec<DynamicTool> {
    AGENT_TOOLS.definitions()
}
