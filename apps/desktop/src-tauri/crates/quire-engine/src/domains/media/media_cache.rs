use super::model::MediaCacheProgress;
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::valid_hex_16;
use crate::infra::net::{apply_system_proxy, assert_public_http_url, is_private_host};
use futures_util::StreamExt;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use url::Url;

/// Hard ceiling for a single offline media cache file (1.5 GB).
const MAX_MEDIA_CACHE_BYTES: u64 = 1536 * 1024 * 1024;

pub const KNOWN_MEDIA_EXTS: &[(&str, &str)] = &[
    ("mp3", "audio/mpeg"),
    ("m4a", "audio/mp4"),
    ("aac", "audio/aac"),
    ("ogg", "audio/ogg"),
    ("opus", "audio/ogg"),
    ("wav", "audio/wav"),
    ("mp4", "video/mp4"),
    ("webm", "video/webm"),
    ("bin", "application/octet-stream"),
];

pub fn build_media_http_client() -> reqwest::Client {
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
    apply_system_proxy(
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .redirect(policy),
    )
    .build()
    .expect("media reqwest client")
}

pub fn ext_and_mime_for(
    content_type: Option<&str>,
    stream_url: &str,
) -> (&'static str, &'static str) {
    let ct = content_type
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match ct.as_str() {
        "audio/mpeg" | "audio/mp3" => return ("mp3", "audio/mpeg"),
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => return ("m4a", "audio/mp4"),
        "audio/aac" => return ("aac", "audio/aac"),
        "audio/ogg" | "application/ogg" => return ("ogg", "audio/ogg"),
        "audio/opus" => return ("opus", "audio/ogg"),
        "audio/wav" | "audio/x-wav" => return ("wav", "audio/wav"),
        "video/mp4" => return ("mp4", "video/mp4"),
        "video/webm" => return ("webm", "video/webm"),
        _ => {}
    }
    if let Ok(u) = Url::parse(stream_url) {
        let p = u.path().to_ascii_lowercase();
        for &(ext, mime) in KNOWN_MEDIA_EXTS {
            if ext != "bin" && p.ends_with(&format!(".{ext}")) {
                return (ext, mime);
            }
        }
    }
    ("mp3", "audio/mpeg")
}

fn is_valid_cached_container(path: &Path, ext: &str, len: u64) -> bool {
    match ext {
        "mp4" | "m4a" => {
            if len < 12 {
                return false;
            }
            let Ok(mut f) = File::open(path) else {
                return false;
            };
            let mut hdr = [0u8; 12];
            if f.read_exact(&mut hdr).is_err() {
                return false;
            }
            &hdr[4..8] == b"ftyp"
        }
        "webm" => {
            if len < 4 {
                return false;
            }
            let Ok(mut f) = File::open(path) else {
                return false;
            };
            let mut hdr = [0u8; 4];
            if f.read_exact(&mut hdr).is_err() {
                return false;
            }
            hdr == [0x1A, 0x45, 0xDF, 0xA3]
        }
        _ => true,
    }
}

pub fn cached_media_info(data_dir: &Path, material_id: &str) -> Option<(PathBuf, &'static str, u64)> {
    if !valid_hex_16(material_id) {
        return None;
    }
    let dir = data_dir.join("media");
    for &(ext, mime) in KNOWN_MEDIA_EXTS {
        let candidate = dir.join(format!("{material_id}.{ext}"));
        if let Ok(meta) = fs::metadata(&candidate) {
            if meta.is_file() && meta.len() > 0 {
                if !is_valid_cached_container(&candidate, ext, meta.len()) {
                    let hdr_hex = File::open(&candidate)
                        .ok()
                        .map(|mut f| {
                            let mut sample = [0u8; 16];
                            let n = f.read(&mut sample).unwrap_or(0);
                            hex::encode(&sample[..n])
                        })
                        .unwrap_or_default();
                    tracing::warn!(
                        material_id,
                        ext,
                        len = meta.len(),
                        header_hex = %hdr_hex,
                        path = %candidate.display(),
                        "purging unplayable cached media container (invalid header)"
                    );
                    let _ = fs::remove_file(&candidate);
                    continue;
                }
                return Some((candidate, mime, meta.len()));
            }
        }
    }
    None
}

pub fn remove_cached_media_files(data_dir: &Path, material_id: &str) -> EngineResult<u64> {
    if !valid_hex_16(material_id) {
        return Err(EngineError::code("IPC_INVALID_ID"));
    }
    let dir = data_dir.join("media");
    let mut removed = 0u64;
    for &(ext, _) in KNOWN_MEDIA_EXTS {
        let p = dir.join(format!("{material_id}.{ext}"));
        if let Ok(meta) = fs::metadata(&p) {
            if fs::remove_file(&p).is_ok() {
                removed += meta.len();
            }
        }
    }
    let _ = fs::remove_file(dir.join(format!("{material_id}.part")));
    Ok(removed)
}

#[derive(Clone)]
pub struct MediaCache {
    root: PathBuf,
    client: reqwest::Client,
}

impl MediaCache {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            client: build_media_http_client(),
        }
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    pub fn dir(&self) -> PathBuf {
        self.root.join("media")
    }

    pub fn stored(&self, material_id: &str) -> Option<(PathBuf, &'static str, u64)> {
        cached_media_info(&self.root, material_id)
    }

    pub fn remove(&self, material_id: &str) -> EngineResult<u64> {
        remove_cached_media_files(&self.root, material_id)
    }

    pub fn clear_all(&self) -> EngineResult<u64> {
        let dir = self.dir();
        let Ok(entries) = fs::read_dir(&dir) else {
            return Ok(0);
        };
        let mut freed = 0u64;
        for entry in entries.flatten() {
            let path = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() && fs::remove_file(&path).is_ok() {
                    freed += meta.len();
                }
            }
        }
        Ok(freed)
    }

    pub async fn download(
        &self,
        material_id: &str,
        stream_url: &str,
        on_progress: impl Fn(MediaCacheProgress),
    ) -> EngineResult<u64> {
        if !valid_hex_16(material_id) {
            return Err(EngineError::code("IPC_INVALID_ID"));
        }
        if let Some((_, _, bytes)) = self.stored(material_id) {
            on_progress(MediaCacheProgress {
                material_id: material_id.to_string(),
                downloaded_bytes: bytes,
                total_bytes: Some(bytes),
                phase: "done".into(),
                error: None,
            });
            return Ok(bytes);
        }

        let valid_url = assert_public_http_url(stream_url)?;
        fs::create_dir_all(self.dir())?;

        tracing::info!(material_id, url = %valid_url, "starting offline media cache download");
        let resp = self
            .client
            .get(valid_url)
            .header(reqwest::header::USER_AGENT, "Quire/0.2 (+reading-workbench)")
            .send()
            .await
            .map_err(|e| EngineError::msg(e.to_string()))?;

        if !resp.status().is_success() {
            let msg = format!("The media stream answered HTTP {}.", resp.status().as_u16());
            tracing::warn!(
                material_id,
                status = resp.status().as_u16(),
                "offline media download failed"
            );
            on_progress(MediaCacheProgress {
                material_id: material_id.to_string(),
                downloaded_bytes: 0,
                total_bytes: None,
                phase: "error".into(),
                error: Some(msg.clone()),
            });
            return Err(EngineError::msg(msg));
        }

        let total = resp.content_length();
        if let Some(len) = total {
            if len > MAX_MEDIA_CACHE_BYTES {
                return Err(EngineError::validation(
                    "This media file is larger than 1.5 GB.",
                ));
            }
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        let (ext, _) = ext_and_mime_for(content_type.as_deref(), stream_url);

        let part_path = self.dir().join(format!("{material_id}.part"));
        let final_path = self.dir().join(format!("{material_id}.{ext}"));

        let mut file = File::create(&part_path)?;
        let mut downloaded = 0u64;
        let mut last_emit = Instant::now();
        on_progress(MediaCacheProgress {
            material_id: material_id.to_string(),
            downloaded_bytes: 0,
            total_bytes: total,
            phase: "downloading".into(),
            error: None,
        });

        let mut stream = resp.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(err) => {
                    let _ = fs::remove_file(&part_path);
                    let msg = err.to_string();
                    tracing::warn!(
                        material_id,
                        downloaded,
                        error = %msg,
                        "offline media stream interrupted"
                    );
                    on_progress(MediaCacheProgress {
                        material_id: material_id.to_string(),
                        downloaded_bytes: downloaded,
                        total_bytes: total,
                        phase: "error".into(),
                        error: Some(msg.clone()),
                    });
                    return Err(EngineError::msg(msg));
                }
            };
            downloaded += chunk.len() as u64;
            if downloaded > MAX_MEDIA_CACHE_BYTES {
                let _ = fs::remove_file(&part_path);
                return Err(EngineError::validation(
                    "This media file exceeded the 1.5 GB offline cache limit.",
                ));
            }
            if let Err(err) = file.write_all(&chunk) {
                let _ = fs::remove_file(&part_path);
                return Err(err.into());
            }
            if last_emit.elapsed() >= Duration::from_millis(150) {
                last_emit = Instant::now();
                on_progress(MediaCacheProgress {
                    material_id: material_id.to_string(),
                    downloaded_bytes: downloaded,
                    total_bytes: total,
                    phase: "downloading".into(),
                    error: None,
                });
            }
        }
        let _ = file.flush();
        drop(file);

        for &(old_ext, _) in KNOWN_MEDIA_EXTS {
            let old_path = self.dir().join(format!("{material_id}.{old_ext}"));
            if old_path != final_path {
                let _ = fs::remove_file(old_path);
            }
        }
        fs::rename(&part_path, &final_path)?;
        tracing::info!(
            material_id,
            ext,
            bytes = downloaded,
            "completed offline media cache download"
        );
        on_progress(MediaCacheProgress {
            material_id: material_id.to_string(),
            downloaded_bytes: downloaded,
            total_bytes: Some(downloaded),
            phase: "done".into(),
            error: None,
        });
        Ok(downloaded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn purges_raw_mpegts_cached_as_mp4_while_keeping_valid_isobmff_mp4() {
        let tmp = tempfile::tempdir().unwrap();
        let media_dir = tmp.path().join("media");
        fs::create_dir_all(&media_dir).unwrap();
        let id = "0123456789abcdef";

        let mut fake_ts = vec![0u8; 200];
        fake_ts[0] = 0x47;
        fake_ts[188] = 0x47;
        let mp4_path = media_dir.join(format!("{id}.mp4"));
        fs::write(&mp4_path, &fake_ts).unwrap();
        assert!(cached_media_info(tmp.path(), id).is_none());
        assert!(!mp4_path.exists(), "corrupt/raw-TS .mp4 should be auto-purged");

        let valid_mp4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2";
        fs::write(&mp4_path, valid_mp4).unwrap();
        let (_, mime, len) = cached_media_info(tmp.path(), id).unwrap();
        assert_eq!(mime, "video/mp4");
        assert_eq!(len, valid_mp4.len() as u64);
    }
}
