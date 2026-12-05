#[cfg(not(target_os = "macos"))]
use super::audio::cues_from_plain_chunk_text;
use super::audio::{
    parse_wav_pcm16_to_16k_mono, split_pcm16_into_subwindows, AudioChunk, SAMPLE_RATE_HZ,
};
use super::model::{AsrModelDownloadProgress, AsrModelStatus};
use crate::error::{EngineError, EngineResult};
#[cfg(not(target_os = "macos"))]
use crate::infra::ids::random_hex_16;
use crate::infra::net::{assert_public_http_url, is_private_host};
use crate::normalizer::TranscriptCueDto;
use crate::ports::EventPublisher;
use futures_util::StreamExt;
#[cfg(not(target_os = "macos"))]
use serde::Deserialize;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
#[cfg(not(target_os = "macos"))]
use tokio::process::Command;

pub fn whisper_model_candidates(model_name: &str) -> (&'static [&'static str], [&'static str; 2]) {
    match model_name.trim() {
        "small" => (
            &["ggml-small.bin"],
            [
                "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
                "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
            ],
        ),
        "large-v3-turbo" => (
            &["ggml-large-v3-turbo-q5_0.bin", "ggml-large-v3-turbo.bin"],
            [
                "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
                "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
            ],
        ),
        _ => (
            &["ggml-base.bin"],
            [
                "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
                "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
            ],
        ),
    }
}

pub fn local_whisper_runtime_ready() -> bool {
    #[cfg(target_os = "macos")]
    {
        true
    }
    #[cfg(not(target_os = "macos"))]
    {
        local_whisper_binary().is_some()
    }
}

pub fn local_whisper_binary() -> Option<String> {
    for candidate in [
        "/opt/homebrew/bin/whisper-cli",
        "/usr/local/bin/whisper-cli",
        "/opt/homebrew/bin/whisper-cpp",
        "/usr/local/bin/whisper-cpp",
    ] {
        if Path::new(candidate).is_file() {
            return Some(candidate.to_string());
        }
    }
    if let Ok(path_env) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_env) {
            for bin in ["whisper-cli", "whisper-cpp"] {
                let p = dir.join(bin);
                if p.is_file() {
                    return Some(p.to_string_lossy().to_string());
                }
            }
        }
    }
    None
}

pub fn check_asr_model_status(data_dir: &Path, model_name: &str) -> AsrModelStatus {
    let normalized = match model_name.trim() {
        "small" => "small",
        "large-v3-turbo" => "large-v3-turbo",
        _ => "base",
    };
    let (file_names, _) = whisper_model_candidates(normalized);
    let models_dir = data_dir.join("models");
    let size_bytes = file_names.iter().find_map(|file_name| {
        fs::metadata(models_dir.join(file_name))
            .ok()
            .filter(|m| m.is_file() && m.len() > 1024 * 1024)
            .map(|m| m.len())
    });
    AsrModelStatus {
        model: normalized.into(),
        downloaded: size_bytes.is_some(),
        size_bytes,
        local_runtime_ready: local_whisper_runtime_ready(),
    }
}

fn build_model_download_client() -> reqwest::Client {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("Too many redirects");
        }
        let next = attempt.url();
        if next.scheme() != "https" && next.scheme() != "http" {
            return attempt.error("Redirected to unsupported scheme");
        }
        if !next.username().is_empty() || next.password().is_some() {
            return attempt.error("Redirected to URL with credentials");
        }
        let host = next.host_str().unwrap_or("");
        if host.is_empty() || is_private_host(host) {
            return attempt.error("Redirected to private network address");
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .redirect(policy)
        .build()
        .expect("model download client")
}

pub async fn download_asr_model(
    data_dir: &Path,
    model_name: &str,
    events: &dyn EventPublisher,
) -> EngineResult<AsrModelStatus> {
    let normalized = match model_name.trim() {
        "small" => "small",
        "large-v3-turbo" => "large-v3-turbo",
        _ => "base",
    };
    let existing = check_asr_model_status(data_dir, normalized);
    if existing.downloaded {
        return Ok(existing);
    }

    let (file_names, urls) = whisper_model_candidates(normalized);
    let primary_file = file_names[0];
    let models_dir = data_dir.join("models");
    fs::create_dir_all(&models_dir)?;
    let part_path = models_dir.join(format!("{primary_file}.part"));
    let final_path = models_dir.join(primary_file);

    let client = build_model_download_client();
    let resume_from = fs::metadata(&part_path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .unwrap_or(0);

    let mut connected_resp = None;
    let mut last_err = String::new();
    for url_str in urls {
        let Ok(url) = assert_public_http_url(url_str) else {
            continue;
        };
        let mut req = client
            .get(url)
            .header(reqwest::header::USER_AGENT, "Quire/0.2 (+reading-workbench)");
        if resume_from > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={resume_from}-"));
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() || resp.status().as_u16() == 206 => {
                connected_resp = Some(resp);
                break;
            }
            Ok(resp) if resp.status().as_u16() == 416 => {
                let _ = fs::remove_file(&part_path);
                if let Ok(fresh) = client
                    .get(url_str)
                    .header(reqwest::header::USER_AGENT, "Quire/0.2 (+reading-workbench)")
                    .send()
                    .await
                {
                    if fresh.status().is_success() {
                        connected_resp = Some(fresh);
                        break;
                    }
                }
                last_err = format!("Model server answered HTTP {}.", resp.status().as_u16());
            }
            Ok(resp) => {
                last_err = format!("Model server answered HTTP {}.", resp.status().as_u16());
            }
            Err(e) => {
                last_err = format!("Could not reach model host: {e}");
            }
        }
    }

    let resp = connected_resp.ok_or_else(|| {
        EngineError::unavailable(if last_err.is_empty() {
            "Could not connect to Hugging Face or mirror.".to_string()
        } else {
            last_err
        })
    })?;

    let is_partial = resp.status().as_u16() == 206 && resume_from > 0;
    let base_bytes = if is_partial { resume_from } else { 0 };
    let total_bytes = resp.content_length().map(|len| base_bytes + len);

    let mut file = if is_partial {
        fs::OpenOptions::new().append(true).open(&part_path)?
    } else {
        File::create(&part_path)?
    };

    let mut downloaded_bytes = base_bytes;
    events.asr_model_progress(&AsrModelDownloadProgress {
        model: normalized.into(),
        downloaded_bytes,
        total_bytes,
    });

    let mut last_emit = Instant::now();
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            EngineError::msg(format!(
                "Download interrupted ({downloaded_bytes} bytes saved, click Download again to resume): {e}"
            ))
        })?;
        file.write_all(&chunk)?;
        downloaded_bytes += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(200) {
            last_emit = Instant::now();
            events.asr_model_progress(&AsrModelDownloadProgress {
                model: normalized.into(),
                downloaded_bytes,
                total_bytes,
            });
        }
    }
    let _ = file.flush();
    drop(file);
    fs::rename(&part_path, &final_path)?;
    events.asr_model_progress(&AsrModelDownloadProgress {
        model: normalized.into(),
        downloaded_bytes,
        total_bytes: Some(downloaded_bytes),
    });
    Ok(check_asr_model_status(data_dir, normalized))
}

#[cfg(target_os = "macos")]
struct CachedWhisperEngine {
    model_path: PathBuf,
    _ctx: Arc<whisper_rs::WhisperContext>,
    state: Arc<Mutex<whisper_rs::WhisperState>>,
}

#[cfg(target_os = "macos")]
fn cached_whisper_state(
    model_path: &Path,
) -> EngineResult<Arc<Mutex<whisper_rs::WhisperState>>> {
    use std::sync::OnceLock;
    static LOG_ONCE: OnceLock<()> = OnceLock::new();
    static ENGINE_CACHE: OnceLock<Mutex<Option<CachedWhisperEngine>>> = OnceLock::new();

    LOG_ONCE.get_or_init(|| {
        whisper_rs::install_logging_hooks();
    });

    let cache = ENGINE_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache
        .lock()
        .map_err(|_| EngineError::LockPoisoned("WhisperModelCache"))?;
    if let Some(ref engine) = *guard {
        if engine.model_path == model_path {
            return Ok(engine.state.clone());
        }
    }

    let mut params = whisper_rs::WhisperContextParameters::default();
    params.flash_attn(true);
    let ctx = Arc::new(
        whisper_rs::WhisperContext::new_with_params(model_path, params)
            .map_err(|e| EngineError::msg(format!("Failed to load local Whisper model: {e}")))?,
    );
    let state = Arc::new(Mutex::new(ctx.create_state().map_err(|e| {
        EngineError::msg(format!("Failed to initialize Whisper Metal state: {e}"))
    })?));
    *guard = Some(CachedWhisperEngine {
        model_path: model_path.to_path_buf(),
        _ctx: ctx,
        state: state.clone(),
    });
    Ok(state)
}

#[cfg(target_os = "macos")]
fn is_non_speech_hallucination(txt: &str) -> bool {
    if txt.is_empty() {
        return true;
    }
    let lower = txt.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "[blank_audio]"
            | "(blank audio)"
            | "[music]"
            | "(music)"
            | "[applause]"
            | "(applause)"
            | "[silence]"
            | "(silence)"
    )
}

pub fn infer_material_lang_hint(
    declared_lang: Option<&str>,
    title: &str,
    byline: Option<&str>,
) -> Option<&'static str> {
    let mut han_count = 0usize;
    let mut kana_count = 0usize;
    let mut hangul_count = 0usize;

    for s in [Some(title), byline].into_iter().flatten() {
        for ch in s.chars() {
            let code = ch as u32;
            if matches!(code, 0x3040..=0x30FF | 0x31F0..=0x31FF) {
                kana_count += 1;
            } else if matches!(code, 0xAC00..=0xD7AF | 0x1100..=0x11FF) {
                hangul_count += 1;
            } else if matches!(code, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF) {
                han_count += 1;
            }
        }
    }

    if kana_count >= 1 {
        return Some("ja");
    }
    if hangul_count >= 2 {
        return Some("ko");
    }
    if han_count >= 2 {
        if let Some(dl) = declared_lang {
            if dl.trim().to_ascii_lowercase().starts_with("yue") {
                return Some("yue");
            }
        }
        return Some("zh");
    }

    let raw = declared_lang?.trim().to_ascii_lowercase();
    let primary = raw.split(['-', '_']).next().unwrap_or("");
    match primary {
        "zh" | "cmn" => Some("zh"),
        "yue" => Some("yue"),
        "ja" => Some("ja"),
        "ko" => Some("ko"),
        "en" => Some("en"),
        "fr" => Some("fr"),
        "de" => Some("de"),
        "es" => Some("es"),
        "pt" => Some("pt"),
        "ru" => Some("ru"),
        "it" => Some("it"),
        _ => None,
    }
}

pub fn choose_whisper_lang_from_probs<'a>(
    detected_lang: &'a str,
    zh_prob: f32,
    yue_prob: f32,
    en_prob: f32,
    hint_prob: f32,
    lang_hint: Option<&'static str>,
) -> (&'a str, Option<&'static str>) {
    const ZH_SIMPLIFIED_PROMPT: &str = "以下是普通话的句子。";

    if let Some(hint) = lang_hint {
        match hint {
            "zh" | "yue" => {
                let cjk_prob = zh_prob + yue_prob;
                if detected_lang == "en" && en_prob >= 0.82 && cjk_prob < 0.08 {
                    return ("en", None);
                }
                if cjk_prob >= 0.06
                    || en_prob < 0.78
                    || detected_lang == "zh"
                    || detected_lang == "yue"
                {
                    if yue_prob > zh_prob * 2.0 || (hint == "yue" && yue_prob >= 0.15) {
                        return ("yue", None);
                    }
                    return ("zh", Some(ZH_SIMPLIFIED_PROMPT));
                }
            }
            "ja" | "ko" => {
                if detected_lang == "en" && en_prob >= 0.82 && hint_prob < 0.08 {
                    return ("en", None);
                }
                if hint_prob >= 0.06 || en_prob < 0.78 || detected_lang == hint {
                    return (hint, None);
                }
            }
            _ => {}
        }
    }

    if detected_lang == "zh" || (zh_prob >= 0.35 && zh_prob >= en_prob * 0.8) {
        return ("zh", Some(ZH_SIMPLIFIED_PROMPT));
    }

    (detected_lang, None)
}

pub(super) async fn transcribe_chunk_local_whisper(
    data_dir: &Path,
    model_name: &str,
    chunk: &AudioChunk,
    lang_hint: Option<&'static str>,
) -> EngineResult<Vec<TranscriptCueDto>> {
    let (file_names, _) = whisper_model_candidates(model_name);
    let models_dir = data_dir.join("models");
    let Some(model_path) = file_names
        .iter()
        .map(|f| models_dir.join(f))
        .find(|p| p.is_file())
    else {
        return Err(EngineError::not_found(format!(
            "Local Whisper model ({}) is not downloaded yet. Click Download model in Settings › Transcription first.",
            file_names[0]
        )));
    };

    #[cfg(target_os = "macos")]
    {
        let pcm_i16 = parse_wav_pcm16_to_16k_mono(&chunk.wav_bytes)
            .ok_or_else(|| EngineError::msg("Invalid PCM16 WAV chunk."))?;
        if pcm_i16.is_empty() {
            return Ok(Vec::new());
        }
        let subwindows = split_pcm16_into_subwindows(&pcm_i16);
        let chunk_start = chunk.start_sec;
        let chunk_end = chunk.end_sec;

        tokio::task::spawn_blocking(move || {
            let state_arc = cached_whisper_state(&model_path)?;
            let mut state = state_arc
                .lock()
                .map_err(|_| EngineError::LockPoisoned("WhisperState"))?;

            let n_threads = std::thread::available_parallelism()
                .map(|n| n.get().clamp(2, 8) as i32)
                .unwrap_or(4);
            let zh_id = whisper_rs::get_lang_id("zh");
            let yue_id = whisper_rs::get_lang_id("yue");
            let en_id = whisper_rs::get_lang_id("en");
            let hint_id = lang_hint.and_then(whisper_rs::get_lang_id);

            let mut cues = Vec::new();
            for (sub_rel_start, sub_rel_end, sub_i16) in subwindows {
                if sub_i16.len() < (SAMPLE_RATE_HZ as usize) / 5 {
                    continue;
                }
                let pcm_f32: Vec<f32> = sub_i16.into_iter().map(|s| (s as f32) / 32768.0).collect();

                let (resolved_lang, initial_prompt): (&str, Option<&'static str>) =
                    if state.pcm_to_mel(&pcm_f32, n_threads as usize).is_ok() {
                        if let Ok((det_id, probs)) = state.lang_detect(0, n_threads as usize) {
                            let det_str = whisper_rs::get_lang_str(det_id).unwrap_or("en");
                            let prob_at = |opt_id: Option<i32>| -> f32 {
                                opt_id
                                    .and_then(|id| probs.get(id as usize).copied())
                                    .unwrap_or(0.0)
                            };
                            choose_whisper_lang_from_probs(
                                det_str,
                                prob_at(zh_id),
                                prob_at(yue_id),
                                prob_at(en_id),
                                prob_at(hint_id),
                                lang_hint,
                            )
                        } else {
                            (lang_hint.unwrap_or("auto"), None)
                        }
                    } else {
                        (lang_hint.unwrap_or("auto"), None)
                    };

                let mut params =
                    whisper_rs::FullParams::new(whisper_rs::SamplingStrategy::Greedy {
                        best_of: 1,
                    });
                params.set_n_threads(n_threads);
                params.set_language(Some(resolved_lang));
                params.set_detect_language(false);
                params.set_translate(false);
                params.set_no_context(true);
                if let Some(prompt) = initial_prompt {
                    params.set_initial_prompt(prompt);
                }
                params.set_print_special(false);
                params.set_print_progress(false);
                params.set_print_realtime(false);
                params.set_print_timestamps(false);
                params.set_suppress_blank(true);
                params.set_suppress_nst(false);

                state
                    .full(params, &pcm_f32)
                    .map_err(|e| EngineError::msg(format!("Built-in Whisper inference failed: {e}")))?;

                let sub_abs_start = chunk_start + sub_rel_start;
                let sub_abs_end = (chunk_start + sub_rel_end).min(chunk_end);
                for seg in state.as_iter() {
                    let raw = seg.to_str_lossy().unwrap_or_default();
                    let txt = raw.trim().to_string();
                    if is_non_speech_hallucination(&txt) {
                        continue;
                    }
                    let t0_sec = (seg.start_timestamp().max(0) as f64) / 100.0;
                    let t1_sec = (seg.end_timestamp().max(0) as f64) / 100.0;
                    let st = (sub_abs_start + t0_sec).min(sub_abs_end);
                    let en = (sub_abs_start + t1_sec.max(t0_sec + 0.2)).min(sub_abs_end + 1.0);
                    cues.push(TranscriptCueDto {
                        start_sec: (st * 100.0).round() / 100.0,
                        end_sec: (en * 100.0).round() / 100.0,
                        text: txt,
                        speaker: None,
                    });
                }
            }
            Ok(cues)
        })
        .await
        .map_err(|e| EngineError::msg(format!("Whisper worker panicked: {e}")))?
    }

    #[cfg(not(target_os = "macos"))]
    {
        let Some(bin) = local_whisper_binary() else {
            return Err(EngineError::unavailable(
                "Local Whisper CLI is not installed, or switch Settings › Transcription to an OpenAI-compatible ASR endpoint.",
            ));
        };
        let tmp_dir = data_dir.join("tmp-asr");
        fs::create_dir_all(&tmp_dir)?;
        let token = random_hex_16();
        let wav_path = tmp_dir.join(format!("{token}.wav"));
        let out_prefix = tmp_dir.join(&token);
        let json_path = tmp_dir.join(format!("{token}.json"));
        fs::write(&wav_path, &chunk.wav_bytes)?;

        let mut cmd = Command::new(&bin);
        cmd.arg("-m")
            .arg(&model_path)
            .arg("-f")
            .arg(&wav_path)
            .arg("-oj")
            .arg("-of")
            .arg(&out_prefix)
            .arg("-l")
            .arg(lang_hint.unwrap_or("auto"));
        if lang_hint == Some("zh") {
            cmd.args(["--prompt", "以下是普通话的句子。"]);
        }
        let output = cmd
            .output()
            .await
            .map_err(|e| EngineError::msg(format!("Failed to run local whisper: {e}")));

        let _ = fs::remove_file(&wav_path);
        let output = output?;
        if !output.status.success() {
            let _ = fs::remove_file(&json_path);
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(EngineError::msg(format!(
                "Local Whisper failed: {}",
                stderr.chars().take(200).collect::<String>()
            )));
        }

        let raw_json = fs::read_to_string(&json_path).unwrap_or_default();
        let _ = fs::remove_file(&json_path);

        #[derive(Deserialize)]
        struct WhisperCppJson {
            #[serde(default)]
            transcription: Vec<WhisperCppItem>,
        }
        #[derive(Deserialize)]
        struct WhisperCppOffsets {
            from: u64,
            to: u64,
        }
        #[derive(Deserialize)]
        struct WhisperCppItem {
            offsets: Option<WhisperCppOffsets>,
            text: String,
        }

        if let Ok(parsed) = serde_json::from_str::<WhisperCppJson>(&raw_json) {
            let cues: Vec<TranscriptCueDto> = parsed
                .transcription
                .into_iter()
                .filter_map(|item| {
                    let txt = item.text.trim().to_string();
                    if txt.is_empty() {
                        return None;
                    }
                    let (from_ms, to_ms) = item
                        .offsets
                        .map(|o| (o.from as f64, o.to as f64))
                        .unwrap_or((0.0, (chunk.end_sec - chunk.start_sec) * 1000.0));
                    Some(TranscriptCueDto {
                        start_sec: ((chunk.start_sec + from_ms / 1000.0) * 100.0).round() / 100.0,
                        end_sec: ((chunk.start_sec
                            + (to_ms / 1000.0).max(from_ms / 1000.0 + 0.2))
                            * 100.0)
                            .round()
                            / 100.0,
                        text: txt,
                        speaker: None,
                    })
                })
                .collect();
            return Ok(cues);
        }

        let fallback_txt = String::from_utf8_lossy(&output.stdout);
        Ok(cues_from_plain_chunk_text(
            &fallback_txt,
            chunk.start_sec,
            chunk.end_sec,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_chinese_turns_and_bilingual_english_guests_without_auto_translating() {
        assert_eq!(
            infer_material_lang_hint(
                Some("en-us"),
                "vol.62 | 播客到底怎么赚钱？这次把问题问到了苹果副总裁面前",
                Some("赛博对话"),
            ),
            Some("zh")
        );
        assert_eq!(
            infer_material_lang_hint(
                Some("en"),
                "Intro to Large Language Models",
                Some("Andrej Karpathy")
            ),
            Some("en")
        );

        let (lang_host, prompt_host) =
            choose_whisper_lang_from_probs("en", 0.28, 0.01, 0.58, 0.28, Some("zh"));
        assert_eq!(lang_host, "zh");
        assert_eq!(prompt_host, Some("以下是普通话的句子。"));

        let (lang_guest, prompt_guest) =
            choose_whisper_lang_from_probs("en", 0.01, 0.0, 0.94, 0.01, Some("zh"));
        assert_eq!(lang_guest, "en");
        assert!(prompt_guest.is_none());

        let sr = SAMPLE_RATE_HZ as usize;
        let mut samples = Vec::with_capacity(45 * sr);
        for i in 0..(16 * sr) {
            samples.push(if i % 32 < 16 { 3000i16 } else { -3000i16 });
        }
        samples.extend(std::iter::repeat_n(0i16, sr / 2));
        for i in 0..((285 * sr) / 10) {
            samples.push(if i % 32 < 16 { 3000i16 } else { -3000i16 });
        }
        let subs = split_pcm16_into_subwindows(&samples);
        assert!(subs.len() >= 2);
        assert!(subs[0].1 >= 15.9 && subs[0].1 <= 16.6);
        for (st, en, _) in &subs {
            assert!(en - st <= 27.5);
        }
    }
}
