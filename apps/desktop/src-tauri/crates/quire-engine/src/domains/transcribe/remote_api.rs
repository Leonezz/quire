use super::audio::{
    cues_from_plain_chunk_text, encode_wav_pcm16_16k, AudioChunk, SAMPLE_RATE_HZ,
};
use super::local_whisper::check_asr_model_status;
use super::model::AsrConnectionTestResult;
use crate::domains::settings::SettingsStore;
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::random_hex_16;
use crate::infra::net::{is_loopback_host, validate_asr_base_url};
use crate::normalizer::TranscriptCueDto;
use serde::Deserialize;
use std::path::Path;
use std::time::{Duration, Instant};
use url::Url;

fn build_multipart_body(
    boundary: &str,
    wav_bytes: &[u8],
    filename: &str,
    model: &str,
    response_format: &str,
) -> Vec<u8> {
    let mut body = Vec::with_capacity(wav_bytes.len() + 512);
    let write_field = |buf: &mut Vec<u8>, name: &str, val: &str| {
        buf.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        buf.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n{val}\r\n").as_bytes(),
        );
    };
    write_field(&mut body, "model", model);
    write_field(&mut body, "response_format", response_format);

    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!("Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n")
            .as_bytes(),
    );
    body.extend_from_slice(b"Content-Type: audio/wav\r\n\r\n");
    body.extend_from_slice(wav_bytes);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

#[derive(Debug, Deserialize)]
struct OpenAiTranscriptionResponse {
    #[serde(default)]
    text: String,
    #[serde(default)]
    segments: Option<Vec<OpenAiSegment>>,
}

#[derive(Debug, Deserialize)]
struct OpenAiSegment {
    start: f64,
    end: f64,
    text: String,
}

pub async fn transcribe_chunk_openai_compatible(
    client: &reqwest::Client,
    base_url: &Url,
    api_key: Option<&str>,
    model: &str,
    chunk: &AudioChunk,
) -> EngineResult<(Vec<TranscriptCueDto>, bool)> {
    let endpoint = format!(
        "{}/audio/transcriptions",
        base_url.as_str().trim_end_matches('/')
    );
    let eff_model = if model.trim().is_empty() {
        "whisper-large-v3-turbo"
    } else {
        model.trim()
    };
    let filename = format!("chunk-{:04}.wav", chunk.index);

    let boundary = format!("----quireasr{}", random_hex_16());
    let verbose_body = build_multipart_body(
        &boundary,
        &chunk.wav_bytes,
        &filename,
        eff_model,
        "verbose_json",
    );
    let mut req = client
        .post(&endpoint)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(verbose_body);
    if let Some(k) = api_key.filter(|k| !k.trim().is_empty()) {
        req = req.bearer_auth(k.trim());
    }

    let resp = req
        .send()
        .await
        .map_err(|e| EngineError::msg(format!("ASR request failed: {e}")))?;
    let status = resp.status();

    if status.is_success() {
        let body_bytes = resp
            .bytes()
            .await
            .map_err(|e| EngineError::msg(e.to_string()))?;
        if let Ok(parsed) = serde_json::from_slice::<OpenAiTranscriptionResponse>(&body_bytes) {
            if let Some(segs) = parsed.segments.filter(|s| !s.is_empty()) {
                let cues: Vec<TranscriptCueDto> = segs
                    .into_iter()
                    .filter_map(|s| {
                        let txt = s.text.trim().to_string();
                        if txt.is_empty() {
                            return None;
                        }
                        let st = (chunk.start_sec + s.start.max(0.0)).min(chunk.end_sec);
                        let en =
                            (chunk.start_sec + s.end.max(s.start + 0.2)).min(chunk.end_sec + 1.0);
                        Some(TranscriptCueDto {
                            start_sec: (st * 100.0).round() / 100.0,
                            end_sec: (en * 100.0).round() / 100.0,
                            text: txt,
                            speaker: None,
                        })
                    })
                    .collect();
                return Ok((cues, true));
            }
            return Ok((
                cues_from_plain_chunk_text(&parsed.text, chunk.start_sec, chunk.end_sec),
                false,
            ));
        }
        let raw_txt = String::from_utf8_lossy(&body_bytes);
        return Ok((
            cues_from_plain_chunk_text(&raw_txt, chunk.start_sec, chunk.end_sec),
            false,
        ));
    }

    if status.as_u16() != 400 && status.as_u16() != 422 {
        let err_txt = resp.text().await.unwrap_or_default();
        return Err(EngineError::msg(format!(
            "ASR endpoint answered HTTP {}: {}",
            status.as_u16(),
            err_txt.chars().take(240).collect::<String>()
        )));
    }

    let boundary_fb = format!("----quireasrfb{}", random_hex_16());
    let json_body =
        build_multipart_body(&boundary_fb, &chunk.wav_bytes, &filename, eff_model, "json");
    let mut fb_req = client
        .post(&endpoint)
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary_fb}"),
        )
        .body(json_body);
    if let Some(k) = api_key.filter(|k| !k.trim().is_empty()) {
        fb_req = fb_req.bearer_auth(k.trim());
    }
    let fb_resp = fb_req
        .send()
        .await
        .map_err(|e| EngineError::msg(format!("ASR fallback request failed: {e}")))?;
    if !fb_resp.status().is_success() {
        let code = fb_resp.status().as_u16();
        let err_txt = fb_resp.text().await.unwrap_or_default();
        return Err(EngineError::msg(format!(
            "ASR endpoint answered HTTP {code}: {}",
            err_txt.chars().take(240).collect::<String>()
        )));
    }
    let fb_bytes = fb_resp
        .bytes()
        .await
        .map_err(|e| EngineError::msg(e.to_string()))?;
    let parsed: OpenAiTranscriptionResponse = serde_json::from_slice(&fb_bytes)
        .map_err(|e| EngineError::msg(format!("Invalid ASR JSON response: {e}")))?;
    Ok((
        cues_from_plain_chunk_text(&parsed.text, chunk.start_sec, chunk.end_sec),
        false,
    ))
}

pub async fn test_asr_connection(settings: &SettingsStore) -> EngineResult<AsrConnectionTestResult> {
    let cur = settings.get();
    if cur.asr_provider == "local" {
        let st = check_asr_model_status(Path::new(&cur.data_directory), &cur.local_whisper_model);
        if !st.local_runtime_ready {
            return Err(EngineError::unavailable(
                "whisper-cli was not found on this Mac (`brew install whisper-cpp`).",
            ));
        }
        if !st.downloaded {
            return Err(EngineError::not_found(format!(
                "Model ggml-{}.bin is not downloaded yet.",
                st.model
            )));
        }
        return Ok(AsrConnectionTestResult {
            latency_ms: 1,
            supports_verbose_json: true,
            model: format!("local:{}", st.model),
        });
    }

    let base_url = validate_asr_base_url(&cur.asr_base_url)?;
    let api_key = settings.optional_secret("asrApiKey")?;
    let host = base_url.host_str().unwrap_or("");
    if !is_loopback_host(host) && api_key.is_none() {
        return Err(EngineError::validation(
            "Store an ASR API key first before testing a remote endpoint.",
        ));
    }

    let silent_samples = vec![0i16; (SAMPLE_RATE_HZ as usize) / 2];
    let probe = AudioChunk {
        index: 0,
        start_sec: 0.0,
        end_sec: 0.5,
        wav_bytes: encode_wav_pcm16_16k(&silent_samples),
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| EngineError::msg(e.to_string()))?;

    let started = Instant::now();
    let (_, supports_verbose_json) = transcribe_chunk_openai_compatible(
        &client,
        &base_url,
        api_key.as_deref(),
        &cur.asr_model,
        &probe,
    )
    .await?;
    let latency_ms = started.elapsed().as_millis() as u64;
    let model = if cur.asr_model.trim().is_empty() {
        "whisper-large-v3-turbo".into()
    } else {
        cur.asr_model
    };
    Ok(AsrConnectionTestResult {
        latency_ms,
        supports_verbose_json,
        model,
    })
}
