use super::audio::{chunk_pcm16_by_silence, decode_file_to_pcm16_16k};
use super::local_whisper::{
    check_asr_model_status, infer_material_lang_hint, transcribe_chunk_local_whisper,
};
use super::model::{TranscribeEvent, TranscribeJobSnapshot};
use super::remote_api::transcribe_chunk_openai_compatible;
use crate::domains::materials::model::MediaInfo;
use crate::domains::materials::MaterialStore;
use crate::domains::media::{ext_and_mime_for, MediaCache};
use crate::domains::settings::SettingsStore;
use crate::domains::youtube::{download_ytdlp_media, parse_youtube_video_id};
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::{random_hex_16, valid_hex_16};
use crate::infra::net::{assert_public_http_url, is_loopback_host, validate_asr_base_url};
use crate::normalizer::{
    NormalizeTranscriptInput, Normalizer, TranscriptCueDto, TranscriptMediaKind,
};
use crate::ports::{EventPublisher, NoopYoutubeCookies, YoutubeCookieProvider};
use futures_util::StreamExt;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Semaphore;

struct ActiveJob {
    snapshot: TranscribeJobSnapshot,
    cancelled: Arc<AtomicBool>,
}

pub struct TranscriptionService {
    runtime: tokio::runtime::Handle,
    data_dir: PathBuf,
    store: Arc<MaterialStore>,
    media_cache: MediaCache,
    normalizer: Arc<dyn Normalizer>,
    settings: Arc<SettingsStore>,
    youtube_cookies: Arc<dyn YoutubeCookieProvider>,
    events: Arc<dyn EventPublisher>,
    http: reqwest::Client,
    jobs: Arc<Mutex<HashMap<String, ActiveJob>>>,
}

impl TranscriptionService {
    pub fn new(
        runtime: tokio::runtime::Handle,
        data_dir: impl Into<PathBuf>,
        store: Arc<MaterialStore>,
        media_cache: MediaCache,
        normalizer: Arc<dyn Normalizer>,
        settings: Arc<SettingsStore>,
        events: Arc<dyn EventPublisher>,
    ) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(90))
            .build()
            .expect("asr reqwest client");
        Self {
            runtime,
            data_dir: data_dir.into(),
            store,
            media_cache,
            normalizer,
            settings,
            youtube_cookies: Arc::new(NoopYoutubeCookies),
            events,
            http,
            jobs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn with_youtube_cookies(mut self, provider: Arc<dyn YoutubeCookieProvider>) -> Self {
        self.youtube_cookies = provider;
        self
    }

    pub fn list_jobs(&self) -> Vec<TranscribeJobSnapshot> {
        self.jobs
            .lock()
            .map(|m| m.values().map(|j| j.snapshot.clone()).collect())
            .unwrap_or_default()
    }

    pub fn cancel(&self, material_id: &str) {
        if let Ok(mut guard) = self.jobs.lock() {
            if let Some(job) = guard.remove(material_id) {
                job.cancelled.store(true, Ordering::Relaxed);
            }
        }
    }

    pub fn start(
        self: &Arc<Self>,
        material_id: &str,
        provider_override: Option<String>,
    ) -> EngineResult<TranscribeJobSnapshot> {
        if !valid_hex_16(material_id) {
            return Err(EngineError::code("IPC_INVALID_ID"));
        }
        if let Ok(guard) = self.jobs.lock() {
            if let Some(existing) = guard.get(material_id) {
                return Ok(existing.snapshot.clone());
            }
        }
        let record = self
            .store
            .read_stored(material_id)?
            .ok_or_else(|| EngineError::not_found("Material is not in the library."))?;
        if record.media.is_none() {
            return Err(EngineError::validation(
                "This material has no audio or video stream to transcribe.",
            ));
        }

        let cur_settings = self.settings.get();
        let provider = provider_override
            .filter(|p| p == "local" || p == "openai_compatible")
            .unwrap_or(cur_settings.asr_provider.clone());

        if provider == "openai_compatible" {
            let base = validate_asr_base_url(&cur_settings.asr_base_url)?;
            let key = self.settings.optional_secret("asrApiKey")?;
            if !is_loopback_host(base.host_str().unwrap_or("")) && key.is_none() {
                return Err(EngineError::validation(
                    "Configure your ASR API key in Settings › Transcription first.",
                ));
            }
        } else {
            let st = check_asr_model_status(&self.data_dir, &cur_settings.local_whisper_model);
            if !st.downloaded {
                return Err(EngineError::not_found(format!(
                    "Whisper model ({}) is not downloaded yet. Click Download model in Settings › Transcription first.",
                    st.model
                )));
            }
            if !st.local_runtime_ready {
                return Err(EngineError::unavailable(
                    "Local Whisper runtime is not available on this system. Configure an OpenAI-compatible ASR endpoint in Settings › Transcription.",
                ));
            }
        }

        let job_id = random_hex_16();
        let snapshot = TranscribeJobSnapshot {
            job_id: job_id.clone(),
            material_id: material_id.to_string(),
            provider: provider.clone(),
            phase: "preparing".into(),
            completed_chunks: 0,
            total_chunks: 0,
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut guard = self
                .jobs
                .lock()
                .map_err(|_| EngineError::LockPoisoned("Transcription"))?;
            guard.insert(
                material_id.to_string(),
                ActiveJob {
                    snapshot: snapshot.clone(),
                    cancelled: cancelled.clone(),
                },
            );
        }

        let svc = self.clone();
        let mid = material_id.to_string();
        self.runtime.spawn(async move {
            svc.run_job(mid, job_id, provider, cancelled).await;
        });

        Ok(snapshot)
    }

    async fn run_job(
        &self,
        material_id: String,
        job_id: String,
        provider: String,
        cancelled: Arc<AtomicBool>,
    ) {
        tracing::info!(
            job_id = %job_id,
            material_id = %material_id,
            provider = %provider,
            "starting transcription job"
        );
        self.events.transcribe_event(&TranscribeEvent::Preparing {
            job_id: job_id.clone(),
            material_id: material_id.clone(),
        });

        let outcome: Result<(), String> = async {
            let record = self
                .store
                .read_stored(&material_id)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "Material not found.".to_string())?;
            let media = record
                .media
                .clone()
                .ok_or_else(|| "Material has no media.".to_string())?;

            let work_dir = self.data_dir.join("tmp-asr");
            fs::create_dir_all(&work_dir).map_err(|e| e.to_string())?;
            let mut temp_audio: Option<PathBuf> = None;
            let audio_path = if let Some((cached_path, _, _)) = self.media_cache.stored(&material_id)
            {
                cached_path
            } else if media.provider == "youtube" {
                let vid = media
                    .video_id
                    .clone()
                    .or_else(|| parse_youtube_video_id(&media.stream_url))
                    .ok_or_else(|| "Missing YouTube video id.".to_string())?;
                let yt_cookies = self.youtube_cookies.active_cookies_json();
                let stem = format!("src-{material_id}-{job_id}");
                let (downloaded_path, _) = download_ytdlp_media(
                    &vid,
                    &work_dir,
                    &stem,
                    yt_cookies.as_deref(),
                    &work_dir,
                    true,
                    Some(&cancelled),
                )
                .await
                .map_err(|e| e.to_string())?;
                temp_audio = Some(downloaded_path.clone());
                downloaded_path
            } else {
                let stream_url = media.stream_url.clone();
                let valid = assert_public_http_url(&stream_url).map_err(|e| e.message)?;
                let resp = self
                    .media_cache
                    .client()
                    .get(valid)
                    .header(reqwest::header::USER_AGENT, "Quire/0.2 (+reading-workbench)")
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                if !resp.status().is_success() {
                    return Err(format!(
                        "Media stream answered HTTP {}.",
                        resp.status().as_u16()
                    ));
                }
                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(String::from);
                let (ext, _) = ext_and_mime_for(content_type.as_deref(), &stream_url);
                let part_path = work_dir.join(format!("src-{material_id}-{job_id}.part"));
                let mut f = File::create(&part_path).map_err(|e| e.to_string())?;
                let mut stream = resp.bytes_stream();
                while let Some(chunk) = stream.next().await {
                    if cancelled.load(Ordering::Relaxed) {
                        drop(f);
                        let _ = fs::remove_file(&part_path);
                        return Err("Cancelled.".into());
                    }
                    let data = chunk.map_err(|e| e.to_string())?;
                    f.write_all(&data).map_err(|e| e.to_string())?;
                }
                let _ = f.flush();
                drop(f);

                let media_dir = self.media_cache.dir();
                let _ = fs::create_dir_all(&media_dir);
                let cached_dest = media_dir.join(format!("{material_id}.{ext}"));
                if fs::rename(&part_path, &cached_dest).is_ok() {
                    self.events.library_changed();
                    cached_dest
                } else {
                    let fallback_path = work_dir.join(format!("src-{material_id}-{job_id}.{ext}"));
                    fs::rename(&part_path, &fallback_path).map_err(|e| e.to_string())?;
                    temp_audio = Some(fallback_path.clone());
                    fallback_path
                }
            };

            let decode_res = decode_file_to_pcm16_16k(&audio_path, &work_dir).await;
            if let Some(ref tp) = temp_audio {
                let _ = fs::remove_file(tp);
            }
            let samples = decode_res.map_err(|e| e.to_string())?;
            if cancelled.load(Ordering::Relaxed) {
                return Err("Cancelled.".into());
            }

            let chunks = chunk_pcm16_by_silence(&samples);
            if chunks.is_empty() {
                return Err("Audio stream contained no audible samples.".into());
            }
            let total_chunks = chunks.len() as u32;
            self.update_job_progress(&material_id, &job_id, 0, total_chunks);

            let cur_settings = self.settings.get();
            let origin = if provider == "local" {
                "local_asr"
            } else {
                "cloud_asr"
            };
            let mut all_cues: Vec<TranscriptCueDto> = Vec::new();

            if provider == "openai_compatible" {
                let base_url =
                    validate_asr_base_url(&cur_settings.asr_base_url).map_err(|e| e.to_string())?;
                let api_key = self
                    .settings
                    .optional_secret("asrApiKey")
                    .map_err(|e| e.to_string())?;
                let model = cur_settings.asr_model.clone();
                let sem = Arc::new(Semaphore::new(3));

                for batch in chunks.chunks(3) {
                    if cancelled.load(Ordering::Relaxed) {
                        return Err("Cancelled.".into());
                    }
                    let mut handles = Vec::with_capacity(batch.len());
                    for ch in batch {
                        let sem_c = sem.clone();
                        let client_c = self.http.clone();
                        let base_c = base_url.clone();
                        let key_c = api_key.clone();
                        let mod_c = model.clone();
                        let ch_c = ch.clone();
                        handles.push(tokio::spawn(async move {
                            let _permit = sem_c.acquire().await.ok();
                            let (cues, _) = transcribe_chunk_openai_compatible(
                                &client_c,
                                &base_c,
                                key_c.as_deref(),
                                &mod_c,
                                &ch_c,
                            )
                            .await
                            .map_err(|e| e.to_string())?;
                            Ok::<(usize, Vec<TranscriptCueDto>), String>((ch_c.index, cues))
                        }));
                    }
                    let mut batch_results = Vec::new();
                    for h in handles {
                        let res = h.await.map_err(|e| e.to_string())??;
                        batch_results.push(res);
                    }
                    batch_results.sort_by_key(|(idx, _)| *idx);
                    let mut last_idx = 0usize;
                    for (idx, cues) in batch_results {
                        last_idx = idx + 1;
                        all_cues.extend(cues);
                    }
                    if !all_cues.is_empty() {
                        self.flush_incremental_transcript(
                            &material_id,
                            &record.title,
                            &media,
                            &all_cues,
                            origin,
                        )
                        .await?;
                    }
                    self.update_job_progress(&material_id, &job_id, last_idx as u32, total_chunks);
                }
            } else {
                let lang_hint = infer_material_lang_hint(
                    record.lang.as_deref(),
                    &record.title,
                    record.byline.as_deref(),
                );
                for ch in &chunks {
                    if cancelled.load(Ordering::Relaxed) {
                        return Err("Cancelled.".into());
                    }
                    let cues = transcribe_chunk_local_whisper(
                        &self.data_dir,
                        &cur_settings.local_whisper_model,
                        ch,
                        lang_hint,
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                    all_cues.extend(cues);
                    if (ch.index == 0
                        || (ch.index + 1) % 2 == 0
                        || ch.index + 1 == chunks.len())
                        && !all_cues.is_empty()
                    {
                        self.flush_incremental_transcript(
                            &material_id,
                            &record.title,
                            &media,
                            &all_cues,
                            origin,
                        )
                        .await?;
                    }
                    self.update_job_progress(
                        &material_id,
                        &job_id,
                        (ch.index + 1) as u32,
                        total_chunks,
                    );
                }
            }

            if all_cues.is_empty() {
                return Err("ASR returned no spoken words for this audio.".into());
            }
            self.flush_incremental_transcript(
                &material_id,
                &record.title,
                &media,
                &all_cues,
                origin,
            )
            .await?;
            Ok(())
        }
        .await;

        if let Ok(mut guard) = self.jobs.lock() {
            guard.remove(&material_id);
        }

        match outcome {
            Ok(()) => {
                tracing::info!(
                    job_id = %job_id,
                    material_id = %material_id,
                    "transcription job completed"
                );
                self.events.library_changed();
                self.events.transcribe_event(&TranscribeEvent::Completed {
                    job_id,
                    material_id,
                });
            }
            Err(message) => {
                if message == "Cancelled." {
                    tracing::info!(
                        job_id = %job_id,
                        material_id = %material_id,
                        "transcription job cancelled"
                    );
                } else {
                    tracing::warn!(
                        job_id = %job_id,
                        material_id = %material_id,
                        error = %message,
                        "transcription job failed"
                    );
                    self.events.transcribe_event(&TranscribeEvent::Failed {
                        job_id,
                        material_id,
                        message,
                    });
                }
            }
        }
    }

    fn update_job_progress(
        &self,
        material_id: &str,
        job_id: &str,
        completed_chunks: u32,
        total_chunks: u32,
    ) {
        if let Ok(mut guard) = self.jobs.lock() {
            if let Some(j) = guard.get_mut(material_id) {
                j.snapshot.completed_chunks = completed_chunks;
            }
        }
        self.events.transcribe_event(&TranscribeEvent::Progress {
            job_id: job_id.to_string(),
            material_id: material_id.to_string(),
            completed_chunks,
            total_chunks,
        });
    }

    async fn flush_incremental_transcript(
        &self,
        material_id: &str,
        title: &str,
        media: &MediaInfo,
        cues: &[TranscriptCueDto],
        origin: &str,
    ) -> Result<(), String> {
        let tx = self
            .normalizer
            .normalize_transcript(NormalizeTranscriptInput {
                source_id: Some(material_id.to_string()),
                media_kind: TranscriptMediaKind::of(media),
                duration_sec: media.duration_sec,
                raw_text: None,
                media_type: None,
                cues: Some(cues.to_vec()),
                chapters: media.chapters.clone(),
                keyframes: None,
                title: Some(title.to_string()),
            })
            .await
            .map_err(|e| e.to_string())?;
        self.store
            .save_transcribed_view(material_id, tx, origin, true)
            .map_err(|e| e.to_string())?;
        self.events.library_changed();
        Ok(())
    }
}
