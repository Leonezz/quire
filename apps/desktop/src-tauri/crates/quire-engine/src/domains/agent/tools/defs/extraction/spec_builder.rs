use crate::domains::agent::tools::context::JsonMap;
use crate::domains::agent::tools::registry::ToolExecError;
use crate::domains::agent::tools::types::{
    BoundedStrings, BoundedText, BoundedUsize, ExtractionMode, NonEmptyText, PayloadFormat,
};
use crate::domains::materials::MAX_ARTIFACT_SOURCE;

pub(super) type Selectors<const MAX: usize> = BoundedStrings<1, MAX, 240>;
pub(super) type BlockRanges = BoundedStrings<1, 32, 32>;

#[allow(clippy::too_many_arguments)]
pub(super) fn build_spec_json(
    mode: ExtractionMode,
    root_selectors: Option<Selectors<12>>,
    exclude_root_selector: Option<BoundedText<1, 240>>,
    remove_selectors: Option<Selectors<24>>,
    title_selectors: Option<Selectors<6>>,
    byline_selectors: Option<Selectors<6>>,
    published_at_selectors: Option<Selectors<6>>,
    subtitle_selectors: Option<Selectors<6>>,
    hero_figure_selectors: Option<Selectors<6>>,
    unwrap_selectors: Option<Selectors<12>>,
    callout_selector: Option<BoundedText<1, 240>>,
    footnote_selector: Option<BoundedText<1, 240>>,
    keep_ranges: Option<BlockRanges>,
    drop_blocks: Option<BlockRanges>,
    script_index: Option<BoundedUsize<0, 64>>,
    json_path: Option<BoundedText<1, 240>>,
    payload_format: Option<PayloadFormat>,
    markdown: Option<NonEmptyText<MAX_ARTIFACT_SOURCE>>,
    title_override: Option<BoundedText<1, 300>>,
    byline_override: Option<BoundedText<1, 200>>,
    published_at_override: Option<BoundedText<1, 64>>,
) -> Result<serde_json::Value, ToolExecError> {
    let mut meta = JsonMap::new();
    if let Some(t) = title_override {
        meta.insert("title".into(), serde_json::json!(t.as_str()));
    }
    if let Some(b) = byline_override {
        meta.insert("byline".into(), serde_json::json!(b.as_str()));
    }
    if let Some(p) = published_at_override {
        meta.insert("publishedAt".into(), serde_json::json!(p.as_str()));
    }

    match mode {
        ExtractionMode::Recipe => {
            let roots = root_selectors.ok_or_else(|| {
                ToolExecError::invalid_args(
                    "\"root_selectors\" is required when mode is \"recipe\".",
                )
            })?;
            let mut obj = JsonMap::new();
            obj.insert("mode".into(), serde_json::json!("recipe"));
            obj.insert("rootSelectors".into(), serde_json::json!(roots.as_slice()));
            if let Some(ex) = exclude_root_selector {
                obj.insert("excludeRootSelector".into(), serde_json::json!(ex.as_str()));
            }
            if let Some(rem) = remove_selectors {
                obj.insert("removeSelectors".into(), serde_json::json!(rem.as_slice()));
            }
            let mut meta_sels = JsonMap::new();
            if let Some(ts) = title_selectors {
                meta_sels.insert("title".into(), serde_json::json!(ts.as_slice()));
            }
            if let Some(bs) = byline_selectors {
                meta_sels.insert("byline".into(), serde_json::json!(bs.as_slice()));
            }
            if let Some(ps) = published_at_selectors {
                meta_sels.insert("publishedAt".into(), serde_json::json!(ps.as_slice()));
            }
            if !meta_sels.is_empty() {
                obj.insert(
                    "metadataSelectors".into(),
                    serde_json::Value::Object(meta_sels),
                );
            }
            let mut lead_sels = JsonMap::new();
            if let Some(sub) = subtitle_selectors {
                lead_sels.insert("subtitle".into(), serde_json::json!(sub.as_slice()));
            }
            if let Some(hero) = hero_figure_selectors {
                lead_sels.insert("heroFigure".into(), serde_json::json!(hero.as_slice()));
            }
            if !lead_sels.is_empty() {
                obj.insert("leadSelectors".into(), serde_json::Value::Object(lead_sels));
            }
            let mut transforms = Vec::new();
            if let Some(unwraps) = unwrap_selectors {
                for sel in unwraps.as_slice() {
                    transforms.push(serde_json::json!({ "op": "unwrap", "selector": sel }));
                }
            }
            if let Some(callout) = callout_selector {
                transforms.push(serde_json::json!({
                    "op": "to_callout",
                    "selector": callout.as_str(),
                    "kind": "note",
                }));
            }
            if let Some(fn_sel) = footnote_selector {
                transforms.push(serde_json::json!({
                    "op": "to_footnotes",
                    "inlineSelector": fn_sel.as_str(),
                }));
            }
            if !transforms.is_empty() {
                obj.insert("transforms".into(), serde_json::Value::Array(transforms));
            }
            obj.insert("skipTailPrune".into(), serde_json::json!(true));
            Ok(serde_json::Value::Object(obj))
        }
        ExtractionMode::Blocks => {
            let keep = keep_ranges.ok_or_else(|| {
                ToolExecError::invalid_args(
                    "\"keep_ranges\" (e.g. [\"B4..B38\"]) is required when mode is \"blocks\".",
                )
            })?;
            let mut obj = JsonMap::new();
            obj.insert("mode".into(), serde_json::json!("blocks"));
            obj.insert("keepRanges".into(), serde_json::json!(keep.as_slice()));
            if let Some(drop) = drop_blocks {
                obj.insert("dropBlocks".into(), serde_json::json!(drop.as_slice()));
            }
            if !meta.is_empty() {
                obj.insert("metadata".into(), serde_json::Value::Object(meta));
            }
            Ok(serde_json::Value::Object(obj))
        }
        ExtractionMode::ScriptPayload => {
            let idx = script_index.ok_or_else(|| {
                ToolExecError::invalid_args(
                    "\"script_index\" is required when mode is \"script_payload\".",
                )
            })?;
            let path = json_path.ok_or_else(|| {
                ToolExecError::invalid_args(
                    "\"json_path\" is required when mode is \"script_payload\".",
                )
            })?;
            let mut obj = JsonMap::new();
            obj.insert("mode".into(), serde_json::json!("script_payload"));
            obj.insert("scriptIndex".into(), serde_json::json!(idx.0));
            obj.insert("jsonPath".into(), serde_json::json!(path.as_str()));
            if let Some(fmt) = payload_format {
                obj.insert("format".into(), serde_json::json!(fmt.as_str()));
            }
            if !meta.is_empty() {
                obj.insert("metadata".into(), serde_json::Value::Object(meta));
            }
            Ok(serde_json::Value::Object(obj))
        }
        ExtractionMode::Markdown => {
            let md = markdown.ok_or_else(|| {
                ToolExecError::invalid_args("\"markdown\" is required when mode is \"markdown\".")
            })?;
            let mut obj = JsonMap::new();
            obj.insert("mode".into(), serde_json::json!("markdown"));
            obj.insert("markdown".into(), serde_json::json!(md.as_str()));
            if !meta.is_empty() {
                obj.insert("metadata".into(), serde_json::Value::Object(meta));
            }
            Ok(serde_json::Value::Object(obj))
        }
    }
}
