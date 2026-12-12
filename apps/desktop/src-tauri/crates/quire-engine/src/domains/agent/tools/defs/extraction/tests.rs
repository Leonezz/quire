use super::{ExtractionCommitTool, ExtractionInspectCaptureTool, ExtractionTestSpecTool};
use crate::domains::agent::tools::context::TurnExecutionContext;
use crate::domains::agent::tools::registry::AgentTool;
use crate::domains::feeds::ItemStore;
use crate::domains::materials::ingest_web::MaterializeInput;
use crate::domains::materials::model::{
    ContentNormalizationQuality, ExtractionInfo, MaterialMeta, ReaderPayload,
};
use crate::domains::materials::{AnnotationStore, MaterialStore, MetaStore};
use crate::domains::media::ImageCache;
use crate::domains::settings::{SecretEncryptor, SettingsStore};
use crate::error::{EngineError, EngineResult};
use crate::infra::db::Db;
use crate::normalizer::{
    AppliedAgentExtraction, BuiltTextView, CompiledReact, ExtractMetaInput, ExtractedPageMeta,
    NormalizeTranscriptInput, NormalizedHtml, NormalizedMarkdown, NormalizedTranscriptResult,
    Normalizer, ParsedFeedResult, PdfInspection, SiblingCaptureInput,
};
use crate::ports::{BoxFuture, NoopEvents};
use std::collections::HashSet;
use std::sync::Arc;

struct TestEncryptor;
impl SecretEncryptor for TestEncryptor {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, plain: &str) -> EngineResult<String> {
        Ok(plain.to_string())
    }
    fn decrypt(&self, sealed: &str) -> EngineResult<String> {
        Ok(sealed.to_string())
    }
}

struct MockExtractionNormalizer;

impl Normalizer for MockExtractionNormalizer {
    fn normalize_html<'a>(
        &'a self,
        bytes: &'a [u8],
        media_type: &'a str,
        final_url: &'a str,
        origin: &'a str,
        fetched_at: &'a str,
        item: Option<&'a MaterialMeta>,
    ) -> BoxFuture<'a, EngineResult<NormalizedHtml>> {
        self.normalize_html_with_recipes(bytes, media_type, final_url, origin, fetched_at, item, &[])
    }

    fn normalize_html_with_recipes<'a>(
        &'a self,
        _bytes: &'a [u8],
        _media_type: &'a str,
        _final_url: &'a str,
        _origin: &'a str,
        _fetched_at: &'a str,
        _item: Option<&'a MaterialMeta>,
        learned_recipes: &'a [serde_json::Value],
    ) -> BoxFuture<'a, EngineResult<NormalizedHtml>> {
        let matched_learned = learned_recipes
            .first()
            .and_then(|r| r.get("key").and_then(|k| k.as_str()).map(String::from));
        Box::pin(async move {
            let (origin, key, markdown) = match matched_learned {
                Some(k) => (
                    "learned_recipe".to_string(),
                    Some(k),
                    "Clean deterministic body extracted by learned recipe.".to_string(),
                ),
                None => (
                    "generic_fallback".to_string(),
                    None,
                    "Provisional fallback text with leaked footer.".to_string(),
                ),
            };
            Ok(NormalizedHtml {
                title: "Initial Title".into(),
                byline: None,
                published_at: None,
                lang: Some("en".into()),
                dir: None,
                reader: Some(ReaderPayload {
                    schema: "reader.document.v2".into(),
                    payload: r#"{"version":2,"children":[]}"#.into(),
                }),
                markdown: Some(markdown.clone()),
                plain: Some(markdown),
                reading_minutes: 3,
                quality: ContentNormalizationQuality::default(),
                problems: Vec::new(),
                extracted: MaterialMeta::default(),
                extraction: Some(ExtractionInfo {
                    origin,
                    key,
                    updated_at: None,
                    has_previous: false,
                    provisional: false,
                }),
                canonical_url: None,
            })
        })
    }

    fn inspect_capture<'a>(
        &'a self,
        _bytes: &'a [u8],
        url: &'a str,
    ) -> BoxFuture<'a, EngineResult<serde_json::Value>> {
        let u = url.to_string();
        Box::pin(async move {
            Ok(serde_json::json!({
                "url": u,
                "domSkeleton": "body > main > div.essay-prose [B0..B4, w=420]",
                "blockCount": 5,
                "blocks": [],
                "scriptPayloads": [],
            }))
        })
    }

    fn test_extraction_spec<'a>(
        &'a self,
        _bytes: &'a [u8],
        _url: &'a str,
        _fallback_title: Option<&'a str>,
        _media_type: &'a str,
        spec: &'a serde_json::Value,
        siblings: &'a [SiblingCaptureInput],
    ) -> BoxFuture<'a, EngineResult<serde_json::Value>> {
        let roots = spec.get("rootSelectors").cloned().unwrap_or_default();
        let sib_reports: Vec<serde_json::Value> = siblings
            .iter()
            .map(|s| {
                serde_json::json!({
                    "id": s.id,
                    "url": s.url,
                    "ok": true,
                    "words": 400,
                    "firstBlocks": ["Sibling opening"],
                    "lastBlocks": ["Sibling closing"],
                })
            })
            .collect();
        Box::pin(async move {
            Ok(serde_json::json!({
                "ok": true,
                "origin": "agent_recipe",
                "reusableForDomain": true,
                "words": 420,
                "rootSelectors": roots,
                "mediaOutline": [],
                "diagnostics": [],
                "siblingReports": sib_reports,
                "firstBlocks": ["Opening paragraph"],
                "lastBlocks": ["Closing conclusion"],
                "notes": [],
            }))
        })
    }

    fn apply_extraction_spec<'a>(
        &'a self,
        _bytes: &'a [u8],
        _url: &'a str,
        _fallback_title: Option<&'a str>,
        _media_type: &'a str,
        spec: &'a serde_json::Value,
        siblings: &'a [SiblingCaptureInput],
    ) -> BoxFuture<'a, EngineResult<AppliedAgentExtraction>> {
        let roots = spec.get("rootSelectors").cloned().unwrap_or_default();
        let sib_reports: Vec<serde_json::Value> = siblings
            .iter()
            .map(|s| {
                serde_json::json!({
                    "id": s.id,
                    "url": s.url,
                    "ok": true,
                    "words": 400,
                    "firstBlocks": ["Sibling opening"],
                    "lastBlocks": ["Sibling closing"],
                })
            })
            .collect();
        Box::pin(async move {
            Ok(AppliedAgentExtraction {
                ok: true,
                error: None,
                origin: Some("agent_recipe".into()),
                reusable_for_domain: true,
                recipe_to_save: Some(serde_json::json!({
                    "rootSelectors": roots,
                    "skipTailPrune": true,
                })),
                title: Some("Verified Systems Essay".into()),
                byline: Some("Ada Lovelace".into()),
                published_at: Some("2026-11-20T00:00:00.000Z".into()),
                lang: Some("en".into()),
                dir: None,
                reader: Some(ReaderPayload {
                    schema: "reader.document.v2".into(),
                    payload: r#"{"version":2,"children":[{"type":"paragraph","children":[{"type":"text","value":"Verified full essay text."}]}]}"#.into(),
                }),
                markdown: Some("Verified full essay text.".into()),
                plain: Some("Verified full essay text.".into()),
                reading_minutes: 4,
                quality: ContentNormalizationQuality::default(),
                problems: Vec::new(),
                report: serde_json::json!({
                    "ok": true,
                    "words": 420,
                    "siblingReports": sib_reports,
                }),
            })
        })
    }

    fn extract_meta<'a>(
        &'a self,
        _: ExtractMetaInput,
    ) -> BoxFuture<'a, EngineResult<ExtractedPageMeta>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
    fn normalize_markdown<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
    fn inspect_pdf<'a>(&'a self, _: &'a [u8]) -> BoxFuture<'a, EngineResult<PdfInspection>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
    fn build_text_view<'a>(
        &'a self,
        _: &'a [u8],
        _: &'a str,
        _: &'a str,
        _: &'a str,
        _: Option<String>,
    ) -> BoxFuture<'a, EngineResult<BuiltTextView>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
    fn parse_feed<'a>(
        &'a self,
        _: &'a [u8],
        _: &'a str,
        _: &'a str,
        _: bool,
    ) -> BoxFuture<'a, EngineResult<ParsedFeedResult>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
    fn capture_text<'a>(&'a self, _: &'a str) -> BoxFuture<'a, EngineResult<String>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
    fn compile_react<'a>(&'a self, _: &'a str) -> BoxFuture<'a, EngineResult<CompiledReact>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
    fn normalize_transcript<'a>(
        &'a self,
        _: NormalizeTranscriptInput,
    ) -> BoxFuture<'a, EngineResult<NormalizedTranscriptResult>> {
        Box::pin(async { Err(EngineError::msg("unused")) })
    }
}

#[tokio::test]
async fn closed_loop_agent_extraction_updates_in_place_learns_domain_rule_and_reverts() {
    let tmp = tempfile::tempdir().unwrap();
    let db = Arc::new(Db::open_in_memory().unwrap());
    let data_dir = tmp.path().to_string_lossy().to_string();
    let settings = Arc::new(
        SettingsStore::open(
            tmp.path().join("settings.json"),
            &data_dir,
            &data_dir,
            Arc::new(TestEncryptor),
        )
        .unwrap(),
    );
    let store = Arc::new(MaterialStore::new(
        tmp.path(),
        reqwest::Client::new(),
        MetaStore::new(db.clone()),
        Arc::new(MockExtractionNormalizer),
        settings,
    ));

    let id1 = "0123456789abcdef";
    let raw_html = b"<html><body><main><div class='essay-prose'><p>Essay 1</p></div></main></body></html>";
    let rec1 = store
        .materialize_any(MaterializeInput {
            bytes: raw_html,
            media_type: "text/html",
            final_url: "https://indielab.dev/posts/one",
            requested_url: "https://indielab.dev/posts/one",
            origin: "web",
            id: id1,
            item_meta: None,
        })
        .await
        .unwrap();
    store.save_stored(rec1).unwrap();
    let initial = store.get(id1).unwrap().unwrap();
    assert_eq!(
        initial.extraction.as_ref().unwrap().origin,
        "generic_fallback"
    );

    let ctx = TurnExecutionContext::new(
        HashSet::from([id1.to_string()]),
        store.clone(),
        ItemStore::new(db.clone()),
        AnnotationStore::new(tmp.path()),
        ImageCache::new(tmp.path()),
        Arc::new(NoopEvents),
    );
    let mut cache = None;

    let inspect_out = ExtractionInspectCaptureTool::execute(
        &ctx,
        &mut cache,
        serde_json::from_value(serde_json::json!({ "id": id1 })).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(inspect_out.data["blockCount"], 5);

    let test_out = ExtractionTestSpecTool::execute(
        &ctx,
        &mut cache,
        serde_json::from_value(serde_json::json!({
            "id": id1,
            "mode": "recipe",
            "root_selectors": [".essay-prose"],
            "remove_selectors": [".promo"],
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(test_out.data["ok"], true);
    assert_eq!(test_out.data["reusableForDomain"], true);

    let commit_out = ExtractionCommitTool::execute(
        &ctx,
        &mut cache,
        serde_json::from_value(serde_json::json!({
            "id": id1,
            "mode": "recipe",
            "root_selectors": [".essay-prose"],
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(commit_out.data["savedDomainRule"], "host:indielab.dev");
    assert_eq!(commit_out.data["report"]["savedRuleStatus"], "provisional");
    assert_eq!(commit_out.data["report"]["savedRuleSampleCount"], 1);

    let upgraded = store.get(id1).unwrap().unwrap();
    assert_eq!(upgraded.title, "Verified Systems Essay");
    assert_eq!(
        upgraded.markdown.as_deref(),
        Some("Verified full essay text.")
    );
    assert_eq!(upgraded.extraction.as_ref().unwrap().origin, "agent_recipe");
    assert!(upgraded.extraction.as_ref().unwrap().has_previous);

    let id2 = "fedcba9876543210";
    let rec2 = store
        .materialize_any(MaterializeInput {
            bytes: b"<html><body><main><div class='essay-prose'><p>Essay 2</p></div></main></body></html>",
            media_type: "text/html",
            final_url: "https://indielab.dev/posts/two",
            requested_url: "https://indielab.dev/posts/two",
            origin: "web",
            id: id2,
            item_meta: None,
        })
        .await
        .unwrap();
    store.save_stored(rec2).unwrap();
    let second = store.get(id2).unwrap().unwrap();
    assert_eq!(
        second.extraction.as_ref().unwrap().origin,
        "learned_recipe"
    );
    // Single-sample recipe starts provisional until cross-validated against Article #2.
    assert!(second.extraction.as_ref().unwrap().provisional);
    assert_eq!(
        second.markdown.as_deref(),
        Some("Clean deterministic body extracted by learned recipe.")
    );

    // Cross-validating on id2 automatically discovers id1 as a sibling sample and promotes the domain rule to "verified"!
    let inspect2 = ExtractionInspectCaptureTool::execute(
        &ctx,
        &mut cache,
        serde_json::from_value(serde_json::json!({ "id": id2 })).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(inspect2.data["siblingSampleCount"], 1);
    assert_eq!(
        inspect2.data["activeLearnedRecipe"]["status"],
        "provisional"
    );

    let commit2 = ExtractionCommitTool::execute(
        &ctx,
        &mut cache,
        serde_json::from_value(serde_json::json!({
            "id": id2,
            "mode": "recipe",
            "root_selectors": [".essay-prose"],
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(commit2.data["report"]["savedRuleStatus"], "verified");
    assert_eq!(commit2.data["report"]["savedRuleSampleCount"], 2);

    // Article #3 now matches the verified rule with provisional == false!
    let id3 = "1122334455667788";
    let rec3 = store
        .materialize_any(MaterializeInput {
            bytes: b"<html><body><main><div class='essay-prose'><p>Essay 3</p></div></main></body></html>",
            media_type: "text/html",
            final_url: "https://indielab.dev/posts/three",
            requested_url: "https://indielab.dev/posts/three",
            origin: "web",
            id: id3,
            item_meta: None,
        })
        .await
        .unwrap();
    store.save_stored(rec3).unwrap();
    let third = store.get(id3).unwrap().unwrap();
    assert_eq!(third.extraction.as_ref().unwrap().origin, "learned_recipe");
    assert!(!third.extraction.as_ref().unwrap().provisional);

    let reverted = store.revert_material_extraction(id1).await.unwrap();
    assert_eq!(reverted.title, "Initial Title");
    assert_eq!(
        reverted.extraction.as_ref().unwrap().origin,
        "generic_fallback"
    );
    assert!(!reverted.extraction.as_ref().unwrap().has_previous);
}
