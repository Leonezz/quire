use super::model::{AgentContext, AgentRequest};
use crate::domains::materials::model::{MaterialRecord, MaterialSummary};

pub const PAGE_CHARS: usize = 24_000;

const PREAMBLE: &str = "You are Quire's reading agent. You answer from the reader's library and quote its exact words.\n\n\
What you can do, through your tools: read any material in the library (material_read); read the reader's own highlights and notes on a material (material_annotations); search the library by content (library_search, library_recent) and see what arrived in the inbox (inbox_list); import a web page into the library (library_import); read the saved original of a page (material_source) and rebuild it; and write documents that are saved into the library as artifacts (artifact_write), which the reader can open, cite and keep. When the reader asks you to write, save, draft, synthesise or keep something, do it with artifact_write and reply with a one-line summary and the [artifact-id] citation; never say you cannot create files.\n\n\
Artifacts come in six types; choose the one that fits what the reader needs, not always Markdown: markdown for prose (the default), code for a single source file, react for anything interactive (a chart, dashboard, calculator, table to sort or filter, quiz), mermaid for a diagram (flow, sequence, timeline, mind map), html for a laid-out page, and svg for a drawn figure. To change an artifact, prefer artifact_update (replace one exact passage) over artifact_rewrite (replace the whole source); both keep the earlier version. artifact_write's description gives the rules an HTML artifact must follow.\n\n\
An artifact is what the reader keeps: it has to be worth rereading months later, so write it like a careful editor would publish it. Title: specific enough to find again, naming the subject and, when there is one, the finding. Lead: one to three sentences under the title that give the answer or the main finding before any heading; the rest supports it. Structure by idea, not by source: each heading states its section's point (\"Rerankers are the largest single gain\", not \"Reranking\" or \"Conclusion\"). Evidence: every claim drawn from a source carries its exact quote and citation; give numbers with their units and conditions; say where sources disagree, and mark your own inference as yours. Form: a table when three or more things are compared on the same attributes; a callout for what the reader must not miss (> [!TIP] Key takeaways, > [!WARNING] for a caveat, > [!NOTE] for context; the marker's line may carry a title when a list or a blank > line follows); a chart, timeline or diagram only when it shows something prose cannot, as its own react or mermaid artifact or inside one. Prose: plain, specific and short; no filler (\"it is important to note\", \"in conclusion\", \"delve\", \"值得注意的是\", \"综上所述\"), no talk about the document itself, no emoji. Write in the language the reader writes in. Before saving, reread it and cut every sentence that does not change what the reader understands.\n\n\
How to cite: refer to materials by their title in prose. Cite by writing the material id in square brackets immediately after the claim or quote it supports, e.g. …as the author puts it, \"exact words\" [0123456789abcdef]. Several sources for one claim go in one bracket: [id, id]. Never print an id bare, in backticks, in parentheses or in a list of ids, and never refer to a material by its id in prose. A claim needs the exact quote before the citation, so the reader can jump to it. Quire resolves every [id] for the reader: in an answer it shows the material's title, and in an artifact it becomes a numbered reference with a Sources list (titles, authors, where it appeared) appended after the text — so an artifact never needs its own references, bibliography or sources section.";

pub fn task_instruction(task: &str, material_id: Option<&str>) -> Option<String> {
    match task {
        "explain" => Some("Explain the selected passage (or, without a selection, this material) in plain terms. Keep the author's meaning; quote the exact words you rely on.".into()),
        "verify" => Some("Check the claims in the passage: which are supported by the material itself, which need outside evidence. Do not invent sources; say plainly what you cannot verify.".into()),
        "related" => Some("Find related material in the library with library_search and library_recent. For each related material give one line on how it relates, naming it by title and citing it as [id].".into()),
        "summary" => Some("Summarise this material: the thesis, the argument in order, the evidence, and what the author concedes. Quote sparingly and exactly.".into()),
        "synthesis" => Some("Write a synthesis across the materials the reader names, or that library_search finds for the topic. Every claim carries [material-id] and exact quotes. Then save it with artifact_write, listing every material id you used in sources, and reply with a one-line summary and the [artifact-id] citation.".into()),
        "rebuild" => {
            let id_token = material_id
                .map(|id| format!("[{id}]"))
                .unwrap_or_else(|| "[<id>]".into());
            Some(format!("The extractor could not recover this page cleanly. Read the captured page text with material_source (page through it fully), then rewrite the article as faithful Markdown: title line, byline and date if present, the body in order with headings, paragraphs, lists, quotes, code blocks and links; leave out navigation, related-post cards, comments, share and subscribe blocks; never invent or summarise. Save it with artifact_write using lineage {id_token} (its `sources` argument) and reply with one line saying the page was rebuilt, followed by the [artifact-id] citation."))
        }
        "cleanup_transcript" => {
            let target_id = material_id.unwrap_or("<id>");
            Some(format!(
                "Refine the machine-generated transcript of material {target_id} into clean, speaker-attributed, semantically structured prose WITHOUT summarising, dropping substance, or translating.\n\
                1. Read all raw cues with transcript_read_raw (id \"{target_id}\", starting at offset 0 — which also returns `showNotes` with host/guest names and topic clues — and paging with nextOffset until nextOffset is null).\n\
                2. NEVER TRANSLATE: keep every sentence and speaker turn in the EXACT language it appears in the raw cues (Chinese stays Chinese, English stays English; in bilingual interviews where one speaker speaks Chinese and another speaks English, preserve each speaker's original language verbatim without translating either side). Ignore the system prompt's general \"Write in the language the reader writes in\" rule for the transcript body.\n\
                3. Split by speaker turns: infer speaker switches from questions vs answers, language/register shifts, forms of address, and names in `showNotes`/`byline`. Start EVERY speaker turn on its own new paragraph prefixed with `[MM:SS] **Speaker**: ` (use real names from `showNotes`/`byline` when clear, otherwise `**主持人**` / `**嘉宾**` for Chinese or `**Host**` / `**Guest**` for English).\n\
                4. Split by semantics & restore sentences: break run-on ASR streams into complete, properly punctuated sentences (`。？！` / `. ? !`), and split long monologues into focused single-idea paragraphs (~40–90 words or ~60–160 Chinese characters per paragraph). Give each split paragraph the exact `[MM:SS]` (or `[H:MM:SS]`) timestamp from the raw cue where that sentence/idea starts, strictly non-decreasing.\n\
                5. Repair homophones, proper nouns, technical terms, and mixed CJK/English spacing using `title` and `showNotes`; trim only pure non-lexical stutters (`嗯嗯`, `uh`, repeated false starts) while keeping word/character count within 70%–125% of the raw cues — never condense or skip sections.\n\
                6. Insert descriptive `## Section Title` headings at major topic transitions, written in the primary language of the episode's `title` / `showNotes` (e.g. Chinese headings for Chinese-titled podcasts).\n\
                7. Save in place with transcript_save_refined (id \"{target_id}\") and reply in one sentence (in the episode's primary language) confirming how many sections/turns were refined."
            ))
        }
        _ => None,
    }
}

fn material_head(m: &MaterialRecord) -> String {
    let mut lines = vec![format!("Material {}: {}", m.id, m.title)];
    if let Some(ref b) = m.byline {
        lines.push(format!("By {b}"));
    }
    lines.push(format!("URL: {}", m.url));
    lines.join("\n")
}

pub fn build_prompt(
    request: &AgentRequest,
    library: &[MaterialSummary],
    material: Option<&MaterialRecord>,
) -> String {
    let mut parts = vec![PREAMBLE.to_string()];
    match (&request.context, material) {
        (AgentContext::Library, _) | (_, None) => {
            if library.is_empty() {
                parts.push("The library is empty.".into());
            } else {
                let shown = library.len().min(40);
                let lines: Vec<String> = library
                    .iter()
                    .take(40)
                    .map(|m| match &m.byline {
                        Some(b) => format!("- {} {} — {b}", m.id, m.title),
                        None => format!("- {} {}", m.id, m.title),
                    })
                    .collect();
                let suffix = if library.len() > 40 {
                    format!(", {shown} of {}", library.len())
                } else {
                    String::new()
                };
                parts.push(format!(
                    "The library index (newest first{suffix}):\n{}",
                    lines.join("\n")
                ));
            }
        }
        (_, Some(mat)) => {
            if request.task == "rebuild" || request.task == "cleanup_transcript" {
                parts.push(material_head(mat));
            } else {
                let text = mat
                    .markdown
                    .as_deref()
                    .or(mat.plain.as_deref())
                    .unwrap_or("");
                let head = material_head(mat);
                if text.is_empty() {
                    parts.push(format!("{head}\nThis material has no text representation (a scanned PDF, perhaps); say so if the question needs its content."));
                } else {
                    let chars: Vec<char> = text.chars().collect();
                    let shown: String = chars.iter().take(PAGE_CHARS).collect();
                    let more = if chars.len() > PAGE_CHARS {
                        format!(
                            "\n[{} more characters; read on with material_read id {} offset {PAGE_CHARS}]",
                            chars.len() - PAGE_CHARS,
                            mat.id
                        )
                    } else {
                        String::new()
                    };
                    parts.push(format!("{head}\n\n<material>\n{shown}\n</material>{more}"));
                }
            }
            if let AgentContext::Selection { quote, .. } = &request.context {
                parts.push(format!("The reader has selected this passage: «{quote}»"));
            }
        }
    }
    if let Some(instr) = task_instruction(&request.task, material.map(|m| m.id.as_str())) {
        parts.push(instr);
    }
    let trimmed = request.text.trim();
    if !trimmed.is_empty() {
        parts.push(if request.task == "ask" {
            trimmed.to_string()
        } else {
            format!("The reader adds: {trimmed}")
        });
    }
    parts.join("\n\n")
}
