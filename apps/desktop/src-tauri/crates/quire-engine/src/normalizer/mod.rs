mod dto;

pub use dto::*;

use crate::domains::materials::model::MaterialMeta;
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::sha256_hex;
use crate::ports::BoxFuture;
use base64::Engine;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

pub trait Normalizer: Send + Sync {
    fn normalize_html<'a>(
        &'a self,
        bytes: &'a [u8],
        media_type: &'a str,
        final_url: &'a str,
        origin: &'a str,
        fetched_at: &'a str,
        item: Option<&'a MaterialMeta>,
    ) -> BoxFuture<'a, EngineResult<NormalizedHtml>>;

    fn normalize_html_with_recipes<'a>(
        &'a self,
        bytes: &'a [u8],
        media_type: &'a str,
        final_url: &'a str,
        origin: &'a str,
        fetched_at: &'a str,
        item: Option<&'a MaterialMeta>,
        _learned_recipes: &'a [serde_json::Value],
    ) -> BoxFuture<'a, EngineResult<NormalizedHtml>> {
        self.normalize_html(bytes, media_type, final_url, origin, fetched_at, item)
    }

    fn inspect_capture<'a>(
        &'a self,
        _bytes: &'a [u8],
        _url: &'a str,
    ) -> BoxFuture<'a, EngineResult<serde_json::Value>> {
        Box::pin(async move {
            Err(EngineError::unavailable(
                "inspect_capture not implemented on mock normalizer.",
            ))
        })
    }

    fn test_extraction_spec<'a>(
        &'a self,
        _bytes: &'a [u8],
        _url: &'a str,
        _fallback_title: Option<&'a str>,
        _media_type: &'a str,
        _spec: &'a serde_json::Value,
        _siblings: &'a [SiblingCaptureInput],
    ) -> BoxFuture<'a, EngineResult<serde_json::Value>> {
        Box::pin(async move {
            Err(EngineError::unavailable(
                "test_extraction_spec not implemented on mock normalizer.",
            ))
        })
    }

    fn apply_extraction_spec<'a>(
        &'a self,
        _bytes: &'a [u8],
        _url: &'a str,
        _fallback_title: Option<&'a str>,
        _media_type: &'a str,
        _spec: &'a serde_json::Value,
        _siblings: &'a [SiblingCaptureInput],
    ) -> BoxFuture<'a, EngineResult<AppliedAgentExtraction>> {
        Box::pin(async move {
            Err(EngineError::unavailable(
                "apply_extraction_spec not implemented on mock normalizer.",
            ))
        })
    }

    fn extract_meta<'a>(&'a self, input: ExtractMetaInput) -> BoxFuture<'a, EngineResult<ExtractedPageMeta>>;

    fn normalize_markdown<'a>(
        &'a self,
        content: &'a str,
        base_uri: &'a str,
    ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>>;

    fn normalize_shownotes<'a>(
        &'a self,
        content: &'a str,
        base_uri: &'a str,
    ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
        self.normalize_markdown(content, base_uri)
    }

    fn inspect_pdf<'a>(&'a self, bytes: &'a [u8]) -> BoxFuture<'a, EngineResult<PdfInspection>>;

    fn build_text_view<'a>(
        &'a self,
        bytes: &'a [u8],
        material_id: &'a str,
        title: &'a str,
        judge: &'a str,
        typesafe_api_key: Option<String>,
    ) -> BoxFuture<'a, EngineResult<BuiltTextView>>;

    fn parse_feed<'a>(
        &'a self,
        bytes: &'a [u8],
        media_type: &'a str,
        feed_url: &'a str,
        is_arxiv: bool,
    ) -> BoxFuture<'a, EngineResult<ParsedFeedResult>>;

    fn capture_text<'a>(&'a self, html: &'a str) -> BoxFuture<'a, EngineResult<String>>;

    fn compile_react<'a>(&'a self, source: &'a str) -> BoxFuture<'a, EngineResult<CompiledReact>>;

    fn normalize_transcript<'a>(
        &'a self,
        input: NormalizeTranscriptInput,
    ) -> BoxFuture<'a, EngineResult<NormalizedTranscriptResult>>;

    fn crop_storyboard_sheet<'a>(
        &'a self,
        _bytes: &'a [u8],
        _media_type: &'a str,
        _regions: &'a [StoryboardCropInputRegion],
    ) -> BoxFuture<'a, EngineResult<Vec<CroppedStoryboardFrame>>> {
        Box::pin(async move { Ok(Vec::new()) })
    }

    fn refine_transcript<'a>(
        &'a self,
        _input: RefineTranscriptInput,
    ) -> BoxFuture<'a, EngineResult<NormalizedTranscriptResult>> {
        Box::pin(async move {
            Err(EngineError::unavailable(
                "refine_transcript not implemented on mock normalizer.",
            ))
        })
    }

    fn normalize_email<'a>(
        &'a self,
        _input: NormalizeEmailInput,
    ) -> BoxFuture<'a, EngineResult<NormalizedEmail>> {
        Box::pin(async move {
            Err(EngineError::unavailable(
                "normalize_email not implemented on mock normalizer.",
            ))
        })
    }
}

/// Transport hook allowing a host runtime (e.g. Tauri Webview) to dispatch RPC requests
/// to the JS normalizer worker without `quire-engine` depending on `tauri`.
pub trait NormalizerTransport: Send + Sync {
    fn dispatch(&self, request: BridgeRequest) -> EngineResult<()>;
}

/// Host-agnostic normalizer RPC client handling request correlation, timeouts, and React compile caching.
pub struct RpcNormalizerBridge {
    transport: Mutex<Option<Arc<dyn NormalizerTransport>>>,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<EngineResult<serde_json::Value>>>>,
    react_cache: Mutex<HashMap<String, CompiledReact>>,
}

impl Default for RpcNormalizerBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl RpcNormalizerBridge {
    pub fn new() -> Self {
        Self {
            transport: Mutex::new(None),
            next_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            react_cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn bind_transport(&self, transport: Arc<dyn NormalizerTransport>) {
        if let Ok(mut slot) = self.transport.lock() {
            *slot = Some(transport);
        }
    }

    pub fn complete(&self, reply: BridgeReply) {
        let sender = self
            .pending
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&reply.request_id));
        if let Some(tx) = sender {
            if reply.ok {
                let _ = tx.send(Ok(reply.result.unwrap_or(serde_json::Value::Null)));
            } else {
                let _ = tx.send(Err(EngineError::msg(
                    reply
                        .error
                        .unwrap_or_else(|| "Normalizer worker failed.".into()),
                )));
            }
        }
    }

    async fn call<R: for<'de> Deserialize<'de>>(
        &self,
        op: &str,
        payload: serde_json::Value,
        timeout_secs: u64,
    ) -> EngineResult<R> {
        let transport = self
            .transport
            .lock()
            .map_err(|_| EngineError::LockPoisoned("Normalizer"))?
            .clone()
            .ok_or_else(|| EngineError::unavailable("Normalizer host is not bound yet."))?;

        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| EngineError::LockPoisoned("Normalizer"))?;
            pending.insert(request_id, tx);
        }

        let req = BridgeRequest {
            request_id,
            op: op.to_string(),
            payload,
        };
        if let Err(err) = transport.dispatch(req) {
            if let Ok(mut pending) = self.pending.lock() {
                pending.remove(&request_id);
            }
            return Err(EngineError::msg(format!(
                "Could not dispatch normalizer job ({op}): {err}"
            )));
        }

        let raw = match tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await {
            Ok(Ok(res)) => res?,
            Ok(Err(_)) => {
                return Err(EngineError::msg(format!(
                    "Normalizer channel closed during {op}."
                )))
            }
            Err(_) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(&request_id);
                }
                return Err(EngineError::msg(format!(
                    "Normalizer timed out after {timeout_secs}s during {op}."
                )));
            }
        };

        serde_json::from_value(raw)
            .map_err(|e| EngineError::msg(format!("Invalid normalizer payload for {op}: {e}")))
    }
}

impl Normalizer for RpcNormalizerBridge {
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
        bytes: &'a [u8],
        media_type: &'a str,
        final_url: &'a str,
        origin: &'a str,
        fetched_at: &'a str,
        item: Option<&'a MaterialMeta>,
        learned_recipes: &'a [serde_json::Value],
    ) -> BoxFuture<'a, EngineResult<NormalizedHtml>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "mediaType": media_type,
            "finalUrl": final_url,
            "origin": origin,
            "fetchedAt": fetched_at,
            "item": item,
            "learnedRecipes": learned_recipes,
        });
        Box::pin(async move { self.call("normalizeHtml", payload, 45).await })
    }

    fn inspect_capture<'a>(
        &'a self,
        bytes: &'a [u8],
        url: &'a str,
    ) -> BoxFuture<'a, EngineResult<serde_json::Value>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "url": url,
        });
        Box::pin(async move { self.call("inspectCapture", payload, 30).await })
    }

    fn test_extraction_spec<'a>(
        &'a self,
        bytes: &'a [u8],
        url: &'a str,
        fallback_title: Option<&'a str>,
        media_type: &'a str,
        spec: &'a serde_json::Value,
        siblings: &'a [SiblingCaptureInput],
    ) -> BoxFuture<'a, EngineResult<serde_json::Value>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "url": url,
            "fallbackTitle": fallback_title,
            "mediaType": media_type,
            "spec": spec,
            "siblings": siblings,
        });
        Box::pin(async move { self.call("testExtractionSpec", payload, 40).await })
    }

    fn apply_extraction_spec<'a>(
        &'a self,
        bytes: &'a [u8],
        url: &'a str,
        fallback_title: Option<&'a str>,
        media_type: &'a str,
        spec: &'a serde_json::Value,
        siblings: &'a [SiblingCaptureInput],
    ) -> BoxFuture<'a, EngineResult<AppliedAgentExtraction>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "url": url,
            "fallbackTitle": fallback_title,
            "mediaType": media_type,
            "spec": spec,
            "siblings": siblings,
        });
        Box::pin(async move { self.call("applyExtractionSpec", payload, 45).await })
    }

    fn extract_meta<'a>(&'a self, input: ExtractMetaInput) -> BoxFuture<'a, EngineResult<ExtractedPageMeta>> {
        let payload = serde_json::to_value(&input).unwrap_or(serde_json::Value::Null);
        Box::pin(async move { self.call("extractMeta", payload, 20).await })
    }

    fn normalize_markdown<'a>(
        &'a self,
        content: &'a str,
        base_uri: &'a str,
    ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
        let payload = serde_json::json!({
            "content": content,
            "baseUri": base_uri,
        });
        Box::pin(async move { self.call("normalizeMarkdown", payload, 20).await })
    }

    fn normalize_shownotes<'a>(
        &'a self,
        content: &'a str,
        base_uri: &'a str,
    ) -> BoxFuture<'a, EngineResult<NormalizedMarkdown>> {
        let payload = serde_json::json!({
            "content": content,
            "baseUri": base_uri,
            "showNotes": true,
        });
        Box::pin(async move { self.call("normalizeMarkdown", payload, 20).await })
    }

    fn inspect_pdf<'a>(&'a self, bytes: &'a [u8]) -> BoxFuture<'a, EngineResult<PdfInspection>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
        });
        Box::pin(async move { self.call("inspectPdf", payload, 60).await })
    }

    fn build_text_view<'a>(
        &'a self,
        bytes: &'a [u8],
        material_id: &'a str,
        title: &'a str,
        judge: &'a str,
        typesafe_api_key: Option<String>,
    ) -> BoxFuture<'a, EngineResult<BuiltTextView>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "materialId": material_id,
            "title": title,
            "judge": judge,
            "typesafeApiKey": typesafe_api_key,
        });
        Box::pin(async move { self.call("buildTextView", payload, 180).await })
    }

    fn parse_feed<'a>(
        &'a self,
        bytes: &'a [u8],
        media_type: &'a str,
        feed_url: &'a str,
        is_arxiv: bool,
    ) -> BoxFuture<'a, EngineResult<ParsedFeedResult>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "mediaType": media_type,
            "feedUrl": feed_url,
            "isArxiv": is_arxiv,
        });
        Box::pin(async move { self.call("parseFeed", payload, 30).await })
    }

    fn capture_text<'a>(&'a self, html: &'a str) -> BoxFuture<'a, EngineResult<String>> {
        let payload = serde_json::json!({ "html": html });
        Box::pin(async move { self.call("captureText", payload, 30).await })
    }

    fn compile_react<'a>(&'a self, source: &'a str) -> BoxFuture<'a, EngineResult<CompiledReact>> {
        let key = sha256_hex(source.as_bytes());
        if let Ok(cache) = self.react_cache.lock() {
            if let Some(hit) = cache.get(&key) {
                let cloned = hit.clone();
                return Box::pin(async move { Ok(cloned) });
            }
        }
        let payload = serde_json::json!({ "source": source });
        Box::pin(async move {
            let compiled: CompiledReact = self.call("compileReact", payload, 15).await?;
            if let Ok(mut cache) = self.react_cache.lock() {
                cache.insert(key, compiled.clone());
            }
            Ok(compiled)
        })
    }

    fn normalize_transcript<'a>(
        &'a self,
        input: NormalizeTranscriptInput,
    ) -> BoxFuture<'a, EngineResult<NormalizedTranscriptResult>> {
        let payload = serde_json::to_value(&input).unwrap_or(serde_json::Value::Null);
        Box::pin(async move { self.call("normalizeTranscript", payload, 30).await })
    }

    fn crop_storyboard_sheet<'a>(
        &'a self,
        bytes: &'a [u8],
        media_type: &'a str,
        regions: &'a [StoryboardCropInputRegion],
    ) -> BoxFuture<'a, EngineResult<Vec<CroppedStoryboardFrame>>> {
        let payload = serde_json::json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            "mediaType": media_type,
            "regions": regions,
        });
        Box::pin(async move { self.call("cropStoryboardSheet", payload, 25).await })
    }

    fn refine_transcript<'a>(
        &'a self,
        input: RefineTranscriptInput,
    ) -> BoxFuture<'a, EngineResult<NormalizedTranscriptResult>> {
        let payload = serde_json::to_value(&input).unwrap_or(serde_json::Value::Null);
        Box::pin(async move { self.call("refineTranscript", payload, 30).await })
    }

    fn normalize_email<'a>(
        &'a self,
        input: NormalizeEmailInput,
    ) -> BoxFuture<'a, EngineResult<NormalizedEmail>> {
        let payload = serde_json::to_value(&input).unwrap_or(serde_json::Value::Null);
        Box::pin(async move { self.call("normalizeEmail", payload, 30).await })
    }
}
