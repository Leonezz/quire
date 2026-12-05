use crate::error::{EngineError, EngineResult};
use crate::infra::ids::random_hex_16;
use crate::normalizer::TranscriptCueDto;
use std::fs;
use std::path::Path;
use tokio::process::Command;

pub const SAMPLE_RATE_HZ: u32 = 16_000;
pub(super) const FRAME_SAMPLES: usize = 800; // 50ms at 16 kHz
const MIN_SILENCE_FRAMES: usize = 7; // 350ms natural pause
const TARGET_MIN_SEC: f64 = 30.0;
const TARGET_MAX_SEC: f64 = 60.0;
const HARD_MAX_SEC: f64 = 85.0; // ~2.7 MB WAV, well below 25 MB OpenAI limit

#[derive(Debug, Clone)]
pub struct AudioChunk {
    pub index: usize,
    pub start_sec: f64,
    pub end_sec: f64,
    pub wav_bytes: Vec<u8>,
}

/// Encodes 16 kHz mono 16-bit signed PCM samples into a standard 44-byte header RIFF `.wav`.
pub fn encode_wav_pcm16_16k(samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let riff_size = 36u32.saturating_add(data_bytes);
    let byte_rate = SAMPLE_RATE_HZ * 2;
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&SAMPLE_RATE_HZ.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    #[cfg(target_endian = "little")]
    {
        // SAFETY: `i16` has no padding or invalid bit patterns and target is little-endian.
        let raw_bytes =
            unsafe { std::slice::from_raw_parts(samples.as_ptr() as *const u8, samples.len() * 2) };
        out.extend_from_slice(raw_bytes);
    }
    #[cfg(not(target_endian = "little"))]
    {
        for &sample in samples {
            out.extend_from_slice(&sample.to_le_bytes());
        }
    }
    out
}

/// Parses a RIFF WAVE file holding 16-bit signed PCM (mono or stereo, downmixed/resampled to 16kHz mono).
pub fn parse_wav_pcm16_to_16k_mono(bytes: &[u8]) -> Option<Vec<i16>> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12usize;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut is_pcm = false;
    let mut pcm_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let chunk_id = &bytes[pos..pos + 4];
        let chunk_len = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let body_start = pos + 8;
        let body_end = body_start.saturating_add(chunk_len).min(bytes.len());
        if chunk_id == b"fmt " && body_end - body_start >= 16 {
            let fmt = &bytes[body_start..body_end];
            let audio_format = u16::from_le_bytes([fmt[0], fmt[1]]);
            channels = u16::from_le_bytes([fmt[2], fmt[3]]);
            sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]);
            bits_per_sample = u16::from_le_bytes([fmt[14], fmt[15]]);
            is_pcm = audio_format == 1
                || (audio_format == 0xFFFE
                    && fmt.len() >= 26
                    && u16::from_le_bytes([fmt[24], fmt[25]]) == 1);
        } else if chunk_id == b"data" {
            pcm_slice = Some(&bytes[body_start..body_end]);
            break;
        }
        pos = body_start.saturating_add(chunk_len);
        if chunk_len % 2 == 1 {
            pos = pos.saturating_add(1);
        }
    }

    let raw = pcm_slice?;
    if !is_pcm || bits_per_sample != 16 || channels == 0 || sample_rate == 0 {
        return None;
    }
    let ch = channels as usize;
    let frame_bytes = ch * 2;
    let total_frames = raw.len() / frame_bytes;
    let mut mono = Vec::with_capacity(total_frames);
    for i in 0..total_frames {
        let mut acc = 0i32;
        for c in 0..ch {
            let off = i * frame_bytes + c * 2;
            acc += i16::from_le_bytes([raw[off], raw[off + 1]]) as i32;
        }
        mono.push((acc / ch as i32) as i16);
    }

    if sample_rate == SAMPLE_RATE_HZ {
        return Some(mono);
    }
    let ratio = sample_rate as f64 / SAMPLE_RATE_HZ as f64;
    let out_len = ((mono.len() as f64) / ratio).floor() as usize;
    let mut resampled = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src_pos = (i as f64) * ratio;
        let idx = (src_pos.floor() as usize).min(mono.len().saturating_sub(1));
        resampled.push(mono[idx]);
    }
    Some(resampled)
}

/// Decodes any audio/video file on disk into 16 kHz mono PCM16 samples:
/// 1. Direct pure-Rust parse if already PCM16 WAV;
/// 2. macOS CoreAudio `/usr/bin/afconvert` (zero external dependencies, hardware-accelerated);
/// 3. Fallback to `ffmpeg` if installed.
pub async fn decode_file_to_pcm16_16k(
    input_path: &Path,
    work_dir: &Path,
) -> EngineResult<Vec<i16>> {
    if let Ok(bytes) = fs::read(input_path) {
        if let Some(samples) = parse_wav_pcm16_to_16k_mono(&bytes) {
            return Ok(samples);
        }
    }
    fs::create_dir_all(work_dir)?;
    let temp_wav = work_dir.join(format!("decode-{}.wav", random_hex_16()));

    let mut decoded = false;
    if Path::new("/usr/bin/afconvert").is_file() {
        if let Ok(out) = Command::new("/usr/bin/afconvert")
            .arg("-f")
            .arg("WAVE")
            .arg("-d")
            .arg("LEI16@16000")
            .arg("-c")
            .arg("1")
            .arg(input_path)
            .arg(&temp_wav)
            .output()
            .await
        {
            decoded = out.status.success() && temp_wav.is_file();
        }
    }

    if !decoded {
        for bin in ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"] {
            if let Ok(out) = Command::new(bin)
                .args(["-y", "-i"])
                .arg(input_path)
                .args([
                    "-vn", "-ar", "16000", "-ac", "1", "-acodec", "pcm_s16le", "-f", "wav",
                ])
                .arg(&temp_wav)
                .output()
                .await
            {
                if out.status.success() && temp_wav.is_file() {
                    decoded = true;
                    break;
                }
            }
        }
    }

    if !decoded {
        let _ = fs::remove_file(&temp_wav);
        return Err(EngineError::msg(
            "Could not decode audio into 16 kHz PCM WAV (neither macOS afconvert nor ffmpeg succeeded).",
        ));
    }

    let wav_bytes = fs::read(&temp_wav);
    let _ = fs::remove_file(&temp_wav);
    let wav_bytes = wav_bytes?;
    parse_wav_pcm16_to_16k_mono(&wav_bytes)
        .ok_or_else(|| EngineError::msg("Decoded WAV file could not be parsed as 16-bit PCM."))
}

/// RMS energy-valley Voice Activity Detection (VAD) chunker.
pub fn chunk_pcm16_by_silence(samples: &[i16]) -> Vec<AudioChunk> {
    if samples.is_empty() {
        return Vec::new();
    }
    let total_frames = samples.len().div_ceil(FRAME_SAMPLES);
    let mut rms = Vec::with_capacity(total_frames);
    for f in 0..total_frames {
        let start = f * FRAME_SAMPLES;
        let end = (start + FRAME_SAMPLES).min(samples.len());
        let mut sum_sq = 0.0_f64;
        for &s in &samples[start..end] {
            let v = s as f64;
            sum_sq += v * v;
        }
        rms.push((sum_sq / ((end - start).max(1) as f64)).sqrt());
    }

    let mut sorted_rms: Vec<f64> = rms.iter().copied().filter(|&v| v > 20.0).collect();
    sorted_rms.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median_rms = if sorted_rms.is_empty() {
        200.0
    } else {
        sorted_rms[sorted_rms.len() / 2]
    };
    let silence_thresh = (median_rms * 0.22).max(120.0);

    let min_frames =
        ((TARGET_MIN_SEC * SAMPLE_RATE_HZ as f64) / FRAME_SAMPLES as f64).round() as usize;
    let target_max_frames =
        ((TARGET_MAX_SEC * SAMPLE_RATE_HZ as f64) / FRAME_SAMPLES as f64).round() as usize;
    let hard_max_frames =
        ((HARD_MAX_SEC * SAMPLE_RATE_HZ as f64) / FRAME_SAMPLES as f64).round() as usize;

    let mut chunks = Vec::new();
    let mut chunk_start_frame = 0usize;

    while chunk_start_frame < total_frames {
        let remaining_frames = total_frames - chunk_start_frame;
        if remaining_frames <= target_max_frames {
            let s_idx = chunk_start_frame * FRAME_SAMPLES;
            let slice = &samples[s_idx..];
            if !slice.is_empty() {
                chunks.push(AudioChunk {
                    index: chunks.len(),
                    start_sec: (s_idx as f64) / (SAMPLE_RATE_HZ as f64),
                    end_sec: (samples.len() as f64) / (SAMPLE_RATE_HZ as f64),
                    wav_bytes: encode_wav_pcm16_16k(slice),
                });
            }
            break;
        }

        let search_from = chunk_start_frame + min_frames;
        let search_to = (chunk_start_frame + hard_max_frames).min(total_frames);

        let mut best_cut_frame: Option<usize> = None;
        let mut best_valley_score = f64::INFINITY;
        let mut quiet_run = 0usize;

        for (f, &cur_rms) in rms.iter().enumerate().take(search_to).skip(search_from) {
            if cur_rms <= silence_thresh {
                quiet_run += 1;
                if quiet_run >= MIN_SILENCE_FRAMES {
                    let center = f - quiet_run / 2;
                    let penalty = if center > chunk_start_frame + target_max_frames {
                        1.35
                    } else {
                        1.0
                    };
                    let score = (rms[center] + 1.0) * penalty;
                    if score < best_valley_score {
                        best_valley_score = score;
                        best_cut_frame = Some(center);
                    }
                    if center <= chunk_start_frame + target_max_frames
                        && quiet_run >= MIN_SILENCE_FRAMES + 2
                    {
                        break;
                    }
                }
            } else {
                quiet_run = 0;
            }
        }

        let cut_frame = best_cut_frame.unwrap_or_else(|| {
            let fb_from = (chunk_start_frame + target_max_frames).min(search_to.saturating_sub(1));
            (fb_from..search_to)
                .min_by(|&a, &b| rms[a].partial_cmp(&rms[b]).unwrap_or(std::cmp::Ordering::Equal))
                .unwrap_or(search_to)
        });

        let s_idx = chunk_start_frame * FRAME_SAMPLES;
        let e_idx = (cut_frame * FRAME_SAMPLES).min(samples.len());
        if e_idx > s_idx {
            chunks.push(AudioChunk {
                index: chunks.len(),
                start_sec: (s_idx as f64) / (SAMPLE_RATE_HZ as f64),
                end_sec: (e_idx as f64) / (SAMPLE_RATE_HZ as f64),
                wav_bytes: encode_wav_pcm16_16k(&samples[s_idx..e_idx]),
            });
        }
        chunk_start_frame = cut_frame.max(chunk_start_frame + 1);
    }

    chunks
}

/// Splits a 16 kHz mono PCM16 chunk into `[8s, 22s]` utterance sub-windows (hard max `27s`)
/// at natural speech pauses (`>= 250ms`) so each sub-window fits inside a single 30s Whisper
/// encoder window and gets its own per-turn language detection.
pub fn split_pcm16_into_subwindows(samples: &[i16]) -> Vec<(f64, f64, Vec<i16>)> {
    if samples.is_empty() {
        return Vec::new();
    }
    const SUB_MIN_SEC: f64 = 8.0;
    const SUB_TARGET_MAX_SEC: f64 = 22.0;
    const SUB_HARD_MAX_SEC: f64 = 27.0;
    const SUB_SILENCE_FRAMES: usize = 5;

    let total_frames = samples.len().div_ceil(FRAME_SAMPLES);
    let target_max_frames =
        ((SUB_TARGET_MAX_SEC * SAMPLE_RATE_HZ as f64) / FRAME_SAMPLES as f64).round() as usize;
    if total_frames <= target_max_frames {
        return vec![(
            0.0,
            (samples.len() as f64) / (SAMPLE_RATE_HZ as f64),
            samples.to_vec(),
        )];
    }

    let mut rms = Vec::with_capacity(total_frames);
    for f in 0..total_frames {
        let start = f * FRAME_SAMPLES;
        let end = (start + FRAME_SAMPLES).min(samples.len());
        let mut sum_sq = 0.0_f64;
        for &s in &samples[start..end] {
            let v = s as f64;
            sum_sq += v * v;
        }
        rms.push((sum_sq / ((end - start).max(1) as f64)).sqrt());
    }

    let mut sorted_rms: Vec<f64> = rms.iter().copied().filter(|&v| v > 20.0).collect();
    sorted_rms.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median_rms = if sorted_rms.is_empty() {
        200.0
    } else {
        sorted_rms[sorted_rms.len() / 2]
    };
    let silence_thresh = (median_rms * 0.25).max(130.0);

    let min_frames =
        ((SUB_MIN_SEC * SAMPLE_RATE_HZ as f64) / FRAME_SAMPLES as f64).round() as usize;
    let hard_max_frames =
        ((SUB_HARD_MAX_SEC * SAMPLE_RATE_HZ as f64) / FRAME_SAMPLES as f64).round() as usize;

    let mut out = Vec::new();
    let mut start_frame = 0usize;

    while start_frame < total_frames {
        let rem = total_frames - start_frame;
        if rem <= target_max_frames {
            let s_idx = start_frame * FRAME_SAMPLES;
            if s_idx < samples.len() {
                out.push((
                    (s_idx as f64) / (SAMPLE_RATE_HZ as f64),
                    (samples.len() as f64) / (SAMPLE_RATE_HZ as f64),
                    samples[s_idx..].to_vec(),
                ));
            }
            break;
        }

        let search_from = start_frame + min_frames;
        let search_to = (start_frame + hard_max_frames).min(total_frames);
        let mut best_cut: Option<usize> = None;
        let mut best_score = f64::INFINITY;
        let mut quiet_run = 0usize;

        for (f, &cur_rms) in rms.iter().enumerate().take(search_to).skip(search_from) {
            if cur_rms <= silence_thresh {
                quiet_run += 1;
                if quiet_run >= SUB_SILENCE_FRAMES {
                    let center = f - quiet_run / 2;
                    let penalty = if center > start_frame + target_max_frames {
                        1.3
                    } else {
                        1.0
                    };
                    let score = (rms[center] + 1.0) * penalty;
                    if score < best_score {
                        best_score = score;
                        best_cut = Some(center);
                    }
                }
            } else {
                quiet_run = 0;
            }
        }

        let cut_frame = best_cut.unwrap_or_else(|| {
            let mut min_f = (start_frame + target_max_frames).min(search_to.saturating_sub(1));
            let mut min_v = f64::INFINITY;
            for (f, &cur_rms) in rms.iter().enumerate().take(search_to).skip(search_from) {
                if cur_rms < min_v {
                    min_v = cur_rms;
                    min_f = f;
                }
            }
            min_f
        });

        let s_idx = start_frame * FRAME_SAMPLES;
        let e_idx = (cut_frame * FRAME_SAMPLES).min(samples.len());
        if e_idx > s_idx {
            out.push((
                (s_idx as f64) / (SAMPLE_RATE_HZ as f64),
                (e_idx as f64) / (SAMPLE_RATE_HZ as f64),
                samples[s_idx..e_idx].to_vec(),
            ));
        }
        start_frame = cut_frame.max(start_frame + 1);
    }

    out
}

/// Splits text-only ASR output into proportional cues anchored inside `[start_sec, end_sec]`.
pub fn cues_from_plain_chunk_text(
    text: &str,
    start_sec: f64,
    end_sec: f64,
) -> Vec<TranscriptCueDto> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut sentences: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in trimmed.chars() {
        current.push(ch);
        if matches!(ch, '.' | '?' | '!' | '。' | '？' | '！' | '\n')
            && current.trim().chars().count() >= 12
        {
            sentences.push(current.trim().to_string());
            current.clear();
        }
    }
    if !current.trim().is_empty() {
        sentences.push(current.trim().to_string());
    }
    if sentences.is_empty() {
        return Vec::new();
    }

    let total_chars: usize = sentences.iter().map(|s| s.chars().count().max(1)).sum();
    let span = (end_sec - start_sec).max(0.5);
    let mut cursor = start_sec;
    let mut out = Vec::with_capacity(sentences.len());

    for (idx, sent) in sentences.iter().enumerate() {
        let weight = sent.chars().count().max(1) as f64 / (total_chars as f64);
        let next_end = if idx + 1 == sentences.len() {
            end_sec
        } else {
            (cursor + span * weight).min(end_sec)
        };
        out.push(TranscriptCueDto {
            start_sec: (cursor * 100.0).round() / 100.0,
            end_sec: (next_end.max(cursor + 0.2) * 100.0).round() / 100.0,
            text: sent.clone(),
            speaker: None,
        });
        cursor = next_end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_parses_and_vad_chunks_16khz_pcm_at_silence_valley() {
        let sr = SAMPLE_RATE_HZ as usize;
        let mut samples = Vec::with_capacity(75 * sr);
        for i in 0..(42 * sr) {
            let v = if i % 40 < 20 { 3500i16 } else { -3500i16 };
            samples.push(v);
        }
        samples.extend(std::iter::repeat_n(0i16, (sr * 6) / 10));
        for i in 0..((324 * sr) / 10) {
            let v = if i % 40 < 20 { 3200i16 } else { -3200i16 };
            samples.push(v);
        }

        let wav = encode_wav_pcm16_16k(&samples);
        let parsed = parse_wav_pcm16_to_16k_mono(&wav).expect("valid wav");
        assert_eq!(parsed.len(), samples.len());

        let chunks = chunk_pcm16_by_silence(&parsed);
        assert_eq!(chunks.len(), 2);
        assert!(chunks[0].end_sec >= 41.9 && chunks[0].end_sec <= 42.7);
        assert_eq!(chunks[1].start_sec, chunks[0].end_sec);
        assert!((chunks[1].end_sec - 75.0).abs() < 0.05);

        let cues = cues_from_plain_chunk_text(
            "First sentence from a text-only ASR model. Second sentence right after.",
            chunks[1].start_sec,
            chunks[1].end_sec,
        );
        assert_eq!(cues.len(), 2);
        assert!((cues[0].start_sec - chunks[1].start_sec).abs() < 0.05);
        assert!((cues[1].end_sec - chunks[1].end_sec).abs() < 0.05);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn decodes_aac_m4a_via_coreaudio_afconvert() {
        let tmp = tempfile::tempdir().unwrap();
        let sr = SAMPLE_RATE_HZ as usize;
        let samples: Vec<i16> = (0..(sr * 2))
            .map(|i| ((i as f64 * 440.0 * std::f64::consts::TAU / sr as f64).sin() * 6000.0) as i16)
            .collect();
        let wav_path = tmp.path().join("tone.wav");
        let m4a_path = tmp.path().join("tone.m4a");
        fs::write(&wav_path, encode_wav_pcm16_16k(&samples)).unwrap();

        let status = Command::new("/usr/bin/afconvert")
            .args(["-f", "m4af", "-d", "aac"])
            .arg(&wav_path)
            .arg(&m4a_path)
            .status()
            .await
            .unwrap();
        assert!(status.success());

        let decoded = decode_file_to_pcm16_16k(&m4a_path, tmp.path())
            .await
            .unwrap();
        assert!(decoded.len() >= sr && decoded.len() <= sr * 3);
    }
}
