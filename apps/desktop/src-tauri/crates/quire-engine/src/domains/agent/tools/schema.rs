use crate::domains::agent::codex::{DynamicTool, ToolProgress};
use crate::domains::agent::model::AgentToolRow;
use crate::domains::agent::prompts::PAGE_CHARS;
use crate::domains::materials::{ARTIFACT_TYPES, MAX_ARTIFACT_SOURCE};

const RUNTIME_MODULES: &str =
    "quire (Quire's components), react, react-dom, recharts, d3 (and d3-*), lucide-react, lodash (and lodash/*)";

pub fn agent_tools() -> Vec<DynamicTool> {
    let cite = "Cite by writing the material id in square brackets right after the claim or quote it supports, e.g. \"exact words\" [0123456789abcdef]; quote the material's exact words, never paraphrase inside quotation marks, and never print an id bare.";
    let paging = "The result is JSON text: in code, JSON.parse it before reading its fields. Start at offset 0 and pass each result's nextOffset as the next offset; stop when nextOffset is null. A page is answered at most twice per turn, so keep what you read.";
    let artifact_rules = format!(
        "Every artifact but markdown and code runs offline in a sandbox, sized to its content: fetch and remote URLs are blocked, and nothing can be loaded from the web. \
An html artifact is one self-contained document with inline <style> and <script>; it follows the reader's light or dark theme through the CSS variables --quire-bg, --quire-fg, --quire-muted, --quire-accent, --quire-border and --quire-font (use them instead of fixed colours), and may load Quire's own copies of libraries with <script src=\"quire-artifact://runtime/NAME.js\"></script>, NAME one of d3 (window.d3), lodash (window._), mermaid (window.mermaid) or tailwind (Tailwind utility classes). \
The reader shows the artifact's title above it, so do not open an html or react artifact with an <h1> or heading that restates the title; start with the content. \
Quire sets an html artifact's <body> in the reader's column, centred under that title: leave the body's width and margins to Quire, and write <body data-wide> only for a wide table or chart that needs the room. \
A react artifact is one component file (JSX or TSX) that `export default`s its component, which renders with no props; it may import only {RUNTIME_MODULES}, and keeps its state in React (no localStorage). \
Build it from Quire's components so it reads like the rest of the reader: import {{ Page, Lead, Section, Prose, Columns, Card, Callout, Stats, Stat, Figure, Legend, Cite, Quote, DataTable, Tabs, Timeline, Badge, ChartTooltip, chart }} from \"quire\". \
For anything else use Tailwind with the reader's colours (bg-surface, bg-bg, text-fg, text-muted, text-accent, border-line, text-positive, text-negative, bg-chart-1…8), never fixed colours such as bg-white or text-gray-900. \
A mermaid artifact is the diagram's Mermaid source alone, drawn in the reader's theme. \
To cite inside html or react, link the claim: <a href=\"quire:material/ID\" data-quote=\"exact words\">…</a> opens that material at the quote. An svg artifact is one <svg> element with a viewBox, drawn as a static image (no scripts)."
    );

    let id_schema = serde_json::json!({
        "type": "string",
        "pattern": "^[a-f0-9]{16}$",
        "description": "A material id, 16 hex characters, as returned by library_search, library_recent or the conversation."
    });

    vec![
        DynamicTool {
            name: "library_search".into(),
            description: format!("Find materials (title, byline, tags or body text) and inbox items (title, source) containing every word of the query; at most 8 words are used. Use it before claiming the library has or lacks something, and to find ids for material_read. Returns up to 20 hits with id, kind (material or item), title, subtitle, and for materials their materialKind, creators, publication, date, doi and arxivId when known. {cite}"),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "query": { "type": "string", "minLength": 1, "maxLength": 200 } },
                "required": ["query"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "library_recent".into(),
            description: "The newest materials in the library (id, title, kind, creators, publication, date, doi, arxivId, byline, publishedAt, url, readingMinutes, origin). Use it to see what the reader has been reading, or when a question is about the library as a whole.".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "How many, default 20." } },
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "material_read".into(),
            description: format!("Read a material's text as Markdown (an artifact as its source: Markdown, code, HTML, React, Mermaid or SVG), {PAGE_CHARS} characters per call. {paging} Read before you summarise, verify or quote. {cite}"),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": id_schema,
                    "offset": { "type": "integer", "minimum": 0, "description": "Character offset; use the previous call's nextOffset." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "material_annotations".into(),
            description: "The reader's own highlights and notes on a material (quote, note, kind, color, createdAt). Use it to learn what the reader marked as important or asked about before answering about the material.".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "id": id_schema },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "inbox_list".into(),
            description: "Undecided items from the reader's subscriptions (id, title, sourceTitle, gist, link, publishedAt): what arrived but has not been read, queued or dismissed. Use it for triage questions; read a full item by importing its link with library_import.".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "How many, default 20." } },
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "library_import".into(),
            description: "Fetch a public http(s) page and add it to the library as a material, returning its id, title and readingMinutes. A page already in the library is not fetched again: it comes back as stored, with existing: true. Use it only when the reader asked for an outside page or an inbox item's full text; then read it with material_read, and cite the new material as [id] after its title.".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": { "url": { "type": "string", "minLength": 8, "maxLength": 4096 } },
                "required": ["url"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "material_source".into(),
            description: format!("The captured raw page of a material as readable text with its structure (blank lines between blocks, # headings, - list items, fenced code, [text](href) links), {PAGE_CHARS} characters per call, navigation and chrome included. Use it for a rebuild when the extracted text is broken. {paging} Only materials fetched with capture on have it."),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": id_schema,
                    "offset": { "type": "integer", "minimum": 0, "description": "Character offset; use the previous call's nextOffset." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "artifact_write".into(),
            description: format!("Save a document you made into the library as an artifact the reader can open, keep and cite. `type` says what it is: \"markdown\" (the default), \"code\", \"html\", \"react\", \"mermaid\", or \"svg\". {artifact_rules} `sources` must list the id of every material you drew on; only ids you retrieved in this turn or the material the conversation is about are accepted. Returns {{ id, title, type, version }} and optional `review` notes; cite it as [id] after a one-line summary. {cite}"),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "type": { "type": "string", "enum": ARTIFACT_TYPES, "description": "What the artifact is; markdown when omitted." },
                    "language": { "type": "string", "maxLength": 40 },
                    "content": { "type": "string", "minLength": 1, "maxLength": MAX_ARTIFACT_SOURCE },
                    "sources": { "type": "array", "items": id_schema, "minItems": 1, "maxItems": 50, "uniqueItems": true }
                },
                "required": ["title", "content", "sources"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "artifact_update".into(),
            description: "Edit an artifact you or an earlier turn wrote, without writing it again: replace one exact passage of its source (old_str, which must occur exactly once; copy it from material_read, whitespace included) with new_str. Returns { id, title, type, version }.".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": id_schema,
                    "old_str": { "type": "string", "minLength": 1, "maxLength": MAX_ARTIFACT_SOURCE },
                    "new_str": { "type": "string", "maxLength": MAX_ARTIFACT_SOURCE },
                    "sources": { "type": "array", "items": id_schema, "maxItems": 50, "uniqueItems": true }
                },
                "required": ["id", "old_str", "new_str"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "artifact_rewrite".into(),
            description: format!("Replace the whole source of an artifact (same type) when most of it changes; for smaller changes use artifact_update. {artifact_rules} Returns {{ id, title, type, version }}."),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": id_schema,
                    "content": { "type": "string", "minLength": 1, "maxLength": MAX_ARTIFACT_SOURCE },
                    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "sources": { "type": "array", "items": id_schema, "maxItems": 50, "uniqueItems": true }
                },
                "required": ["id", "content"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "transcript_read_raw".into(),
            description: format!("Read the raw unrefined timed cues (`[MM:SS] text`) of a podcast or video material, {PAGE_CHARS} characters per call. {paging} Use this before calling transcript_save_refined."),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": id_schema,
                    "offset": { "type": "integer", "minimum": 0, "description": "Character offset; use the previous call's nextOffset." }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
        DynamicTool {
            name: "transcript_save_refined".into(),
            description: "Save a refined, punctuated, speaker-attributed, semantically paragraphed transcript back onto a podcast or video material while preserving its raw cues, timestamps, and highlight anchors. Every paragraph and speaker turn must begin on its own line with a monotonic `[MM:SS]` (or `[H:MM:SS]`) timestamp and optional `**Speaker**: ` label, `## Heading` lines mark topic sections, and total word count must stay within 70%–125% of the raw cues (never summarise).".into(),
            input_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "id": id_schema,
                    "markdown": { "type": "string", "minLength": 1, "maxLength": MAX_ARTIFACT_SOURCE }
                },
                "required": ["id", "markdown"],
                "additionalProperties": false
            }),
        },
    ]
}

pub fn apply_tool_progress(rows: &[AgentToolRow], progress: &ToolProgress) -> Vec<AgentToolRow> {
    if progress.status == "running" {
        let mut next = rows.to_vec();
        next.push(AgentToolRow {
            name: progress.tool.clone(),
            status: "running".into(),
            summary: None,
            count: None,
        });
        return next;
    }
    let settled = AgentToolRow {
        name: progress.tool.clone(),
        status: progress.status.clone(),
        summary: progress.summary.clone(),
        count: None,
    };
    let running_idx = rows
        .iter()
        .rposition(|r| r.name == progress.tool && r.status == "running");
    let search_end = running_idx.unwrap_or(rows.len());
    let before_idx = rows[..search_end].iter().rposition(|r| r.status != "running");
    if let Some(bi) = before_idx {
        let b = &rows[bi];
        let same = b.name == settled.name
            && b.status == settled.status
            && b.summary.as_deref().unwrap_or("") == settled.summary.as_deref().unwrap_or("");
        let only_running_between = running_idx
            .is_none_or(|ri| rows[bi + 1..ri].iter().all(|r| r.status == "running"));
        if same && only_running_between {
            let mut folded = settled;
            folded.count = Some(b.count.unwrap_or(1) + 1);
            return rows
                .iter()
                .enumerate()
                .filter_map(|(i, r)| {
                    if i == bi {
                        Some(folded.clone())
                    } else if Some(i) == running_idx {
                        None
                    } else {
                        Some(r.clone())
                    }
                })
                .collect();
        }
    }
    if let Some(ri) = running_idx {
        let mut next = rows.to_vec();
        next[ri] = settled;
        next
    } else {
        let mut next = rows.to_vec();
        next.push(settled);
        next
    }
}
