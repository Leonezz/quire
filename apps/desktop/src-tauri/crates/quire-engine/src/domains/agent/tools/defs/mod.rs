pub mod artifacts;
pub mod library;
pub mod materials;
pub mod transcript;

use self::artifacts::{ArtifactRewriteTool, ArtifactUpdateTool, ArtifactWriteTool};
use self::library::{InboxListTool, LibraryImportTool, LibraryRecentTool, LibrarySearchTool};
use self::materials::{MaterialAnnotationsTool, MaterialReadTool, MaterialSourceTool};
use self::transcript::{TranscriptReadRawTool, TranscriptSaveRefinedTool};
use super::registry::{register_agent_tools, ToolRegistry};
use crate::domains::agent::codex::DynamicTool;
use std::sync::LazyLock;

pub(crate) const RUNTIME_MODULES: &str =
    "quire (Quire's components), react, react-dom, recharts, d3 (and d3-*), lucide-react, lodash (and lodash/*)";

pub(crate) const CITE_RULE: &str =
    "Cite by writing the material id in square brackets right after the claim or quote it supports, e.g. \"exact words\" [0123456789abcdef]; quote the material's exact words, never paraphrase inside quotation marks, and never print an id bare.";

pub(crate) const PAGING_RULE: &str =
    "The result is JSON text: in code, JSON.parse it before reading its fields. Start at offset 0 and pass each result's nextOffset as the next offset; stop when nextOffset is null. A page is answered at most twice per turn, so keep what you read.";

pub(crate) fn artifact_rules() -> String {
    format!(
        "Every artifact but markdown and code runs offline in a sandbox, sized to its content: fetch and remote URLs are blocked, and nothing can be loaded from the web. \
An html artifact is one self-contained document with inline <style> and <script>; it follows the reader's light or dark theme through the CSS variables --quire-bg, --quire-fg, --quire-muted, --quire-accent, --quire-border and --quire-font (use them instead of fixed colours), and may load Quire's own copies of libraries with <script src=\"quire-artifact://runtime/NAME.js\"></script>, NAME one of d3 (window.d3), lodash (window._), mermaid (window.mermaid) or tailwind (Tailwind utility classes). \
The reader shows the artifact's title above it, so do not open an html or react artifact with an <h1> or heading that restates the title; start with the content. \
Quire sets an html artifact's <body> in the reader's column, centred under that title: leave the body's width and margins to Quire, and write <body data-wide> only for a wide table or chart that needs the room. \
A react artifact is one component file (JSX or TSX) that `export default`s its component, which renders with no props; it may import only {RUNTIME_MODULES}, and keeps its state in React (no localStorage). \
Build it from Quire's components so it reads like the rest of the reader: import {{ Page, Lead, Section, Prose, Columns, Card, Callout, Stats, Stat, Figure, Legend, Cite, Quote, DataTable, Tabs, Timeline, Badge, ChartTooltip, chart }} from \"quire\". \
For anything else use Tailwind with the reader's colours (bg-surface, bg-bg, text-fg, text-muted, text-accent, border-line, text-positive, text-negative, bg-chart-1…8), never fixed colours such as bg-white or text-gray-900. \
A mermaid artifact is the diagram's Mermaid source alone, drawn in the reader's theme. \
To cite inside html or react, link the claim: <a href=\"quire:material/ID\" data-quote=\"exact words\">…</a> opens that material at the quote. An svg artifact is one <svg> element with a viewBox, drawn as a static image (no scripts)."
    )
}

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
    ]
});

pub fn agent_tools() -> Vec<DynamicTool> {
    AGENT_TOOLS.definitions()
}
