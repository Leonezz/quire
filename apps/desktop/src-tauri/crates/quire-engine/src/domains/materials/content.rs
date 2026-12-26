//! The TS content package owns the full document grammar and semantic checks.
//! Rust keeps its serialized bytes intact and indexes just the fields consumed
//! by storage, downloads and transcript refinement. The index never goes on the wire.

use super::figures::parse_figure_url;
use crate::error::{EngineError, EngineResult};
use crate::infra::net::assert_public_http_url;
use crate::normalizer::TranscriptKeyframeDto;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const SCHEMA: &str = "content.document.v1";
const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    schema: String,
    payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(try_from = "Envelope")]
pub struct ReaderPayload {
    schema: String,
    payload: String,
    #[serde(skip)]
    index: Arc<ContentIndex>,
}

#[derive(Debug, PartialEq)]
struct ContentIndex {
    has_body: bool,
    has_timing: bool,
    images: Vec<String>,
    pdfs: Vec<String>,
    keyframes: Vec<TranscriptKeyframeDto>,
}

impl TryFrom<Envelope> for ReaderPayload {
    type Error = EngineError;

    fn try_from(wire: Envelope) -> EngineResult<Self> {
        Self::from_parts(&wire.schema, wire.payload)
    }
}

impl ReaderPayload {
    // A stored reader is disposable. Do not weaken ReaderPayload::deserialize:
    // worker replies and new writes must still fail closed at the wire boundary.
    pub(crate) fn cached(schema: Option<&str>, payload: Option<String>) -> Option<Self> {
        Self::from_parts(schema?, payload?)
            .ok()
            .filter(Self::has_body)
    }

    pub(super) fn cached_value(value: Value) -> Option<Self> {
        let wire: Envelope = serde_json::from_value(value).ok()?;
        Self::cached(Some(&wire.schema), Some(wire.payload))
    }

    // SQLite uses two columns instead of a serialized envelope. Both boundaries
    // go through this constructor so an outer label cannot bless a different AST.
    pub(crate) fn from_parts(schema: &str, payload: String) -> EngineResult<Self> {
        if schema != SCHEMA || payload.len() > MAX_BYTES {
            return Err(EngineError::validation(
                "Invalid content document envelope.",
            ));
        }
        let doc: Value = serde_json::from_str(&payload)?;
        let index = ContentIndex::read(&doc)
            .ok_or_else(|| EngineError::validation("Invalid content.document.v1 payload."))?;
        Ok(Self {
            schema: SCHEMA.to_owned(),
            payload,
            index: Arc::new(index),
        })
    }

    pub(crate) fn schema(&self) -> &str {
        &self.schema
    }

    pub(crate) fn payload(&self) -> &str {
        &self.payload
    }

    pub fn has_body(&self) -> bool {
        self.index.has_body
    }

    pub(crate) fn require_body(reader: Option<&Self>) -> EngineResult<()> {
        if reader.is_some_and(Self::has_body) {
            Ok(())
        } else {
            Err(EngineError::coded(
                "CONTENT_DOCUMENT_MISSING",
                "The source has no readable content document. Retry extraction from the original.",
            ))
        }
    }

    pub(super) fn has_transcript(&self) -> bool {
        self.index.has_body && self.index.has_timing
    }

    pub(super) fn images(&self) -> &[String] {
        &self.index.images
    }

    pub(super) fn pdfs(&self) -> &[String] {
        &self.index.pdfs
    }

    pub(super) fn keyframes(&self) -> &[TranscriptKeyframeDto] {
        &self.index.keyframes
    }
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn image_url(variant: &Value) -> Option<&str> {
    let locator = &variant["locator"];
    match locator["kind"].as_str()? {
        "remote" => {
            let url = locator["url"].as_str()?;
            assert_public_http_url(url).ok().map(|_| url)
        }
        "inline" => {
            let data = locator["data"].as_str()?;
            let mime = variant["mime"].as_str()?;
            // ImageCache checks decoded size, format and magic bytes before use.
            (mime.starts_with("image/")
                && data
                    .strip_prefix("data:")?
                    .strip_prefix(mime)?
                    .starts_with(";base64,"))
            .then_some(data)
        }
        "figure" => {
            let url = locator["url"].as_str()?;
            parse_figure_url(url).map(|_| url)
        }
        // MIME part identifiers and blob keys are not network locations.
        _ => None,
    }
}

fn pdf_url<'a>(dest: &'a Value, resources: &HashMap<&str, &'a Value>) -> Option<&'a str> {
    match dest["kind"].as_str()? {
        "url" => dest["url"].as_str(),
        "resource" => {
            let resource = resources.get(dest["target"].as_str()?)?;
            items(&resource["variants"]).iter().find_map(|variant| {
                let locator = &variant["locator"];
                (variant["mime"] == "application/pdf" && locator["kind"] == "remote")
                    .then(|| locator["url"].as_str())
                    .flatten()
            })
        }
        _ => None,
    }
}

impl ContentIndex {
    fn read(doc: &Value) -> Option<Self> {
        let body = doc["body"].as_array()?;
        let meta = &doc["meta"];
        let relations = doc["relations"].as_array()?;
        if doc["schema"] != SCHEMA
            || doc["documentId"].as_str()?.is_empty()
            || doc["revision"].as_str()?.is_empty()
            || meta["id"].as_str()?.is_empty()
            || meta["extent"].as_str()?.is_empty()
            || doc["profiles"].as_array()?.is_empty()
            || doc["sources"].as_array()?.is_empty()
            || !doc["provenance"].is_array()
            || !doc["assessments"].is_array()
            || !doc["diagnostics"].is_array()
            || body
                .iter()
                .any(|n| !n["func"].is_string() || !n["id"].is_string())
        {
            return None;
        }

        let mut resources = HashMap::new();
        for resource in doc["resources"].as_array()? {
            if resource["variants"].as_array()?.is_empty()
                || resources
                    .insert(resource["id"].as_str()?, resource)
                    .is_some()
            {
                return None;
            }
        }
        let mut uses = ContentUses::default();
        uses.visit(body)?;
        let mut images = Vec::new();
        let mut seen = HashSet::new();
        let mut indexed = HashSet::new();
        for source in uses.images {
            if !indexed.insert(source) {
                continue;
            }
            let image = resources.get(source)?;
            if image["kind"] != "image" {
                return None;
            }
            for url in items(&image["variants"]).iter().filter_map(image_url) {
                if seen.insert(url) {
                    images.push(url.to_string());
                }
            }
        }
        let pdfs = items(&meta["companions"])
            .iter()
            .filter(|c| c["kind"] == "pdf")
            .filter_map(|c| pdf_url(&c["dest"], &resources))
            .map(String::from)
            .collect();
        let mut has_timing = false;
        let mut keyframes = Vec::new();
        // Reusing one large inline resource many times must not amplify an
        // otherwise bounded document into an unbounded refinement request.
        let mut frame_budget = MAX_BYTES;
        if let Some(primary) = meta["primaryMedia"].as_str() {
            let media = resources.get(primary)?;
            if !matches!(media["kind"].as_str(), Some("audio" | "video")) {
                return None;
            }
            let duration = media["durationMs"].as_u64();
            for rel in relations.iter().filter(|r| r["media"] == primary) {
                match rel["kind"].as_str()? {
                    "depictsAt" => {
                        let ms = rel["atMs"].as_u64()?;
                        if duration.is_some_and(|end| ms > end) {
                            return None;
                        }
                        let figure = uses.nodes.get(rel["from"].as_str()?)?;
                        if figure["func"] != "figure" {
                            return None;
                        }
                        if let Some(frame) = keyframe(figure, ms, &resources) {
                            frame_budget = frame_budget.checked_sub(
                                frame.url.len() + frame.caption.as_ref().map_or(0, String::len),
                            )?;
                            keyframes.push(frame);
                        }
                    }
                    "timed" => {
                        let end = rel["endMs"].as_u64()?;
                        if rel["startMs"].as_u64()? >= end || duration.is_some_and(|d| end > d) {
                            return None;
                        }
                        uses.nodes.get(rel["from"].as_str()?)?;
                        has_timing = true;
                    }
                    _ => {}
                }
            }
        }
        keyframes.sort_by(|a, b| a.time_sec.total_cmp(&b.time_sec));
        Some(Self {
            has_body: !body.is_empty(),
            has_timing,
            images,
            pdfs,
            keyframes,
        })
    }
}

/// Only containment slots can authorize a resource fetch or a timeline anchor.
/// Never walk extension data, source metadata, or the resource table itself.
#[derive(Default)]
struct ContentUses<'a> {
    nodes: HashMap<&'a str, &'a Value>,
    images: Vec<&'a str>,
}

impl<'a> ContentUses<'a> {
    fn visit(&mut self, values: &'a [Value]) -> Option<()> {
        for value in values {
            if let Some(children) = value.as_array() {
                self.visit(children)?;
                continue;
            }
            let object = value.as_object()?;
            if let Some(func) = value["func"].as_str() {
                if self.nodes.insert(value["id"].as_str()?, value).is_some() {
                    return None;
                }
                match func {
                    "image" => self.images.push(value["source"].as_str()?),
                    "q.media" if object.contains_key("poster") => {
                        self.images.push(value["poster"].as_str()?)
                    }
                    "math.equation" => {
                        for form in items(&value["forms"]) {
                            if form["format"] == "image" {
                                self.images.push(form["source"].as_str()?);
                            }
                        }
                    }
                    _ => {}
                }
            }
            for slot in [
                "title",
                "summary",
                "body",
                "items",
                "fallback",
                "reading",
                "attribution",
                "caption",
                "credit",
                "cells",
                "variants",
                "entries",
                "terms",
                "definitions",
                "fields",
                "label",
                "value",
            ] {
                if let Some(children) = object.get(slot).and_then(Value::as_array) {
                    self.visit(children)?;
                }
            }
        }
        Some(())
    }
}

fn keyframe(
    figure: &Value,
    ms: u64,
    resources: &HashMap<&str, &Value>,
) -> Option<TranscriptKeyframeDto> {
    let image = items(&figure["body"])
        .iter()
        .flat_map(|block| items(&block["body"]))
        .find(|n| n["func"] == "image")?;
    let resource = resources.get(image["source"].as_str()?)?;
    if resource["kind"] != "image" {
        return None;
    }
    let (variant, url) = items(&resource["variants"])
        .iter()
        .find_map(|variant| image_url(variant).map(|url| (variant, url)))?;
    let mut caption = String::new();
    for paragraph in items(&figure["caption"]) {
        if !caption.is_empty() {
            caption.push('\n');
        }
        caption_text(items(&paragraph["body"]), &mut caption);
    }
    Some(TranscriptKeyframeDto {
        time_sec: ms as f64 / 1000.0,
        url: url.into(),
        caption: (!caption.trim().is_empty()).then_some(caption),
        width: variant["widthPx"].as_u64().and_then(|n| n.try_into().ok()),
        height: variant["heightPx"].as_u64().and_then(|n| n.try_into().ok()),
    })
}

fn caption_text(nodes: &[Value], out: &mut String) {
    for node in nodes {
        match node["func"].as_str() {
            Some("text" | "raw") => out.push_str(node["text"].as_str().unwrap_or_default()),
            Some("linebreak") => out.push('\n'),
            _ => caption_text(items(&node["body"]), out),
        }
    }
}

#[cfg(test)]
impl ReaderPayload {
    pub(crate) fn test_document(text: &str) -> Value {
        serde_json::json!({
            "schema": SCHEMA, "documentId": "example", "revision": "rev1", "profiles": ["generic"],
            "meta": {"id":"metadata", "extent":"full"},
            "sources": [{"id":"source","kind":"plain","coverage":"full","retention":"stored"}],
            "body": [{"id":"paragraph","func":"par","body":[{"id":"word","func":"text","text":text}]}],
            "resources": [], "relations": [], "provenance": [], "assessments": [], "diagnostics": []
        })
    }

    pub(crate) fn test_from_doc(doc: Value) -> Self {
        Self::from_parts(SCHEMA, doc.to_string()).unwrap()
    }

    pub(crate) fn test_text(text: &str) -> Self {
        Self::test_from_doc(Self::test_document(text))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn checks_both_schema_labels_and_keeps_original_bytes() {
        let doc = ReaderPayload::test_document("Actual paragraph.");
        let serialized = serde_json::to_string_pretty(&doc).unwrap();
        let wire = json!({"schema":SCHEMA,"payload":serialized});
        let reader: ReaderPayload = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(&reader).unwrap(), wire);
        assert!(reader.has_body());
        for invalid in [
            json!({"schema":"other","payload":serialized}),
            json!({"schema":SCHEMA,"payload":"not JSON"}),
            json!({"schema":SCHEMA,"payload":doc}),
            json!({"schema":SCHEMA,"payload":json!({"schema":SCHEMA,"body":[]}).to_string()}),
            json!({"schema":SCHEMA,"payload":serialized.replace(SCHEMA,"other")}),
        ] {
            assert!(serde_json::from_value::<ReaderPayload>(invalid).is_err());
        }
    }

    #[test]
    fn image_inventory_respects_resource_kind_and_locator_and_deduplicates() {
        let mut doc = ReaderPayload::test_document("Photo");
        doc["sources"][0]["kind"] = json!("mime");
        let remote = "https://example.org/photo.jpeg";
        let data = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let local = "quire-figure://0123456789abcdef/2.png";
        doc["body"][0]["body"].as_array_mut().unwrap().push(json!({
            "id":"photo","func":"image","role":"photo","source":"img"
        }));
        doc["resources"] = json!([
            {"id":"img","kind":"image","variants":[
                {"id":"thumb","mime":"image/jpeg","locator":{"kind":"remote","url":remote}},
                {"id":"inline","mime":"image/png","locator":{"kind":"inline","data":data}},
                {"id":"local","mime":"image/png","locator":{"kind":"figure","url":local}},
                {"id":"dup","mime":"image/jpeg","locator":{"kind":"remote","url":remote}},
                {"id":"cached","mime":"image/jpeg","locator":{"kind":"blob","key":"blob-id"}},
                {"id":"part","mime":"image/png","locator":{"kind":"part","source":"source","part":"1.2"}}
            ]},
            {"id":"unused","kind":"image","variants":[
                {"id":"tracker","mime":"image/gif","locator":{"kind":"remote","url":"https://example.org/never.gif"}}
            ]},
            {"id":"pdf","kind":"document","variants":[
                {"id":"full","mime":"application/pdf","locator":{"kind":"remote","url":"https://example.org/paper.pdf"}}
            ]}
        ]);
        doc["body"].as_array_mut().unwrap().push(json!({
            "id":"ext","func":"q.ext","name":"test","version":1,
            "data":{"func":"image","id":"opaque","source":"unused"},
            "fallback":[{"id":"p2","func":"par","body":[{"id":"txt2","func":"text","text":"No remote image."}]}]
        }));
        doc["meta"]["companions"] =
            json!([{"kind":"pdf","name":"Full text","dest":{"kind":"resource","target":"pdf"}}]);
        let reader = ReaderPayload::test_from_doc(doc);
        assert_eq!(reader.images(), [remote, data, local]);
        assert_eq!(reader.pdfs(), ["https://example.org/paper.pdf"]);
        assert_eq!(
            crate::materials::reader_image_urls(Some(&reader), 2).unwrap(),
            [remote, data]
        );
    }

    #[test]
    fn timing_is_independent_of_caption_language_and_visible_clock_text() {
        let mut doc = ReaderPayload::test_document("Lecture");
        let url = "quire-figure://0123456789abcdef/8.png";
        doc["profiles"] = json!(["transcript"]);
        doc["sources"][0]["kind"] = json!("transcript");
        doc["meta"]["primaryMedia"] = json!("clip");
        doc["body"] = json!([{"func":"q.section","id":"section","role":"body","body":[
            {"func":"figure","id":"frame","kind":"keyframe","body":[
                {"func":"par","id":"picture","body":[{"func":"image","id":"image","source":"still","role":"keyframe"}]}
            ], "caption":[{"func":"par","id":"caption","body":[
                {"func":"text","id":"clock","text":"09:23 "},
                {"func":"emph","id":"label","body":[{"func":"text","id":"desc","text":"总线接线"}]}
            ]}]}
        ]}]);
        doc["resources"] = json!([
            {"id":"still","kind":"image","variants":[{"id":"png","mime":"image/png","widthPx":320,"heightPx":180,
                "locator":{"kind":"figure","url":url}}]},
            {"id":"clip","kind":"video","durationMs":60000,"variants":[{"id":"movie","mime":"video/mp4",
                "locator":{"kind":"remote","url":"https://example.org/lecture.mp4"}}]}
        ]);
        assert!(ReaderPayload::test_from_doc(doc.clone())
            .keyframes()
            .is_empty());
        doc["relations"] = json!([
            {"kind":"depictsAt","from":"frame","media":"clip","atMs":17375},
            {"kind":"timed","from":"desc","media":"clip","startMs":17000,"endMs":19000}
        ]);
        let reader = ReaderPayload::test_from_doc(doc.clone());
        assert!(reader.has_transcript());
        assert_eq!(
            reader.keyframes(),
            &[TranscriptKeyframeDto {
                time_sec: 17.375,
                width: Some(320),
                height: Some(180),
                url: url.into(),
                caption: Some("09:23 总线接线".into())
            }]
        );
        let mut invalid = doc.clone();
        invalid["relations"][0]["from"] = json!("image");
        assert!(ReaderPayload::from_parts(SCHEMA, invalid.to_string()).is_err());
        let mut dangling = doc.clone();
        dangling["relations"][1]["from"] = json!("missing");
        assert!(ReaderPayload::from_parts(SCHEMA, dangling.to_string()).is_err());
        doc["meta"].as_object_mut().unwrap().remove("primaryMedia");
        let unbound = ReaderPayload::test_from_doc(doc);
        assert!(!unbound.has_transcript());
        assert!(unbound.keyframes().is_empty());
    }
}
