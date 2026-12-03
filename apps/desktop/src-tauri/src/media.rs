use crate::http::{apply_system_proxy, assert_public_http_url, is_private_host};
use crate::materials::{valid_hex_16, MaterialStore};
use crate::types::MediaCacheProgress;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::StreamExt;
use rand::RngCore;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::http::{header, Request, Response, StatusCode};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

/// Maximum bytes returned in a single open-ended `quire-media://` Range response (2 MB).
/// Keeping open-ended responses bounded lets WebKit begin playback immediately and issue
/// follow-up `Range` requests on scrub or buffer advance without buffering whole episodes in RAM.
const STREAM_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
/// Maximum bytes read per chunk from a local cached file (4 MB).
const LOCAL_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
/// Hard ceiling for a single offline media cache file (1.5 GB).
const MAX_MEDIA_CACHE_BYTES: u64 = 1536 * 1024 * 1024;

const MEDIA_CSP: &str = "default-src 'none'; media-src 'self'";

const KNOWN_MEDIA_EXTS: &[(&str, &str)] = &[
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

pub fn parse_media_url(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw).ok()?;
    let id = if parsed.scheme() == "quire-media" && parsed.host_str() == Some("stream") {
        parsed.path().trim_matches('/')
    } else if (parsed.scheme() == "http" || parsed.scheme() == "https")
        && parsed.host_str() == Some("quire-media.localhost")
    {
        parsed.path().strip_prefix("/stream/")?.trim_matches('/')
    } else {
        return None;
    };
    if valid_hex_16(id) {
        Some(id.to_string())
    } else {
        None
    }
}

pub fn parse_range_header(raw: Option<&str>) -> Option<(u64, Option<u64>)> {
    let header_val = raw?.trim();
    let spec = header_val.strip_prefix("bytes=")?;
    let first_range = spec.split(',').next()?.trim();
    let (start_str, end_str) = first_range.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = if end_str.trim().is_empty() {
        None
    } else {
        Some(end_str.trim().parse::<u64>().ok()?)
    };
    if let Some(e) = end {
        if e < start {
            return None;
        }
    }
    Some((start, end))
}

pub fn ext_and_mime_for(content_type: Option<&str>, stream_url: &str) -> (&'static str, &'static str) {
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

pub fn remove_cached_media_files(data_dir: &Path, material_id: &str) -> Result<u64, String> {
    if !valid_hex_16(material_id) {
        return Err("IPC_INVALID_ID".into());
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

const RESOLVED_STREAM_TTL: Duration = Duration::from_secs(15 * 60);
const SAFARI_MEDIA_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15";

#[derive(Clone)]
pub struct MediaCache {
    root: PathBuf,
    client: reqwest::Client,
    youtube_cookies: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    resolved_streams: Arc<Mutex<HashMap<String, (String, Instant)>>>,
    hls_playlists: Arc<Mutex<HashMap<String, (String, Url, Instant)>>>,
}

impl MediaCache {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            client: build_media_http_client(),
            youtube_cookies: Arc::new(|| None),
            resolved_streams: Arc::new(Mutex::new(HashMap::new())),
            hls_playlists: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn get_hls_playlist(&self, upstream_url: &str) -> Option<(String, Url)> {
        let mut map = self.hls_playlists.lock().ok()?;
        if let Some((text, final_url, ts)) = map.get(upstream_url) {
            if ts.elapsed() < RESOLVED_STREAM_TTL {
                return Some((text.clone(), final_url.clone()));
            }
        }
        map.remove(upstream_url);
        None
    }

    pub fn put_hls_playlist(&self, upstream_url: String, text: String, final_url: Url) {
        if let Ok(mut map) = self.hls_playlists.lock() {
            map.insert(upstream_url, (text, final_url, Instant::now()));
        }
    }

    pub fn get_resolved_stream(&self, key: &str) -> Option<String> {
        let mut map = self.resolved_streams.lock().ok()?;
        if let Some((url, ts)) = map.get(key) {
            if ts.elapsed() < RESOLVED_STREAM_TTL {
                return Some(url.clone());
            }
        }
        map.remove(key);
        None
    }

    pub fn put_resolved_stream(&self, key: String, url: String) {
        if let Ok(mut map) = self.resolved_streams.lock() {
            map.insert(key, (url, Instant::now()));
        }
    }

    pub fn invalidate_resolved_stream(&self, key: &str) {
        if let Ok(mut map) = self.resolved_streams.lock() {
            map.remove(key);
        }
    }

    pub fn with_youtube_cookies(
        mut self,
        provider: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    ) -> Self {
        self.youtube_cookies = provider;
        self
    }

    pub fn youtube_cookies_json(&self) -> Option<String> {
        (self.youtube_cookies)()
    }

    pub fn tmp_dir(&self) -> PathBuf {
        self.root.join("tmp-asr")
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

    pub fn remove(&self, material_id: &str) -> Result<u64, String> {
        remove_cached_media_files(&self.root, material_id)
    }

    pub fn clear_all(&self) -> Result<u64, String> {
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
    ) -> Result<u64, String> {
        if !valid_hex_16(material_id) {
            return Err("IPC_INVALID_ID".into());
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
        if let Some(vid) = crate::youtube::parse_youtube_video_id(stream_url) {
            let cookies = self.youtube_cookies_json();
            let tmp_dir = self.tmp_dir();
            on_progress(MediaCacheProgress {
                material_id: material_id.to_string(),
                downloaded_bytes: 0,
                total_bytes: None,
                phase: "downloading".into(),
                error: None,
            });
            match crate::youtube::download_ytdlp_media(
                &vid,
                &self.dir(),
                material_id,
                cookies.as_deref(),
                &tmp_dir,
                false,
                None,
            )
            .await
            {
                Ok((_, bytes)) => {
                    on_progress(MediaCacheProgress {
                        material_id: material_id.to_string(),
                        downloaded_bytes: bytes,
                        total_bytes: Some(bytes),
                        phase: "done".into(),
                        error: None,
                    });
                    return Ok(bytes);
                }
                Err(msg) => {
                    on_progress(MediaCacheProgress {
                        material_id: material_id.to_string(),
                        downloaded_bytes: 0,
                        total_bytes: None,
                        phase: "error".into(),
                        error: Some(msg.clone()),
                    });
                    return Err(msg);
                }
            }
        }
        let valid_url = assert_public_http_url(stream_url).map_err(|e| e.message)?;
        fs::create_dir_all(self.dir()).map_err(|e| e.to_string())?;

        let resp = self
            .client
            .get(valid_url)
            .header(reqwest::header::USER_AGENT, "Quire/0.2 (+reading-workbench)")
            .send()
            .await
            .map_err(|e| e.to_string())?;

        if !resp.status().is_success() {
            let msg = format!("The media stream answered HTTP {}.", resp.status().as_u16());
            on_progress(MediaCacheProgress {
                material_id: material_id.to_string(),
                downloaded_bytes: 0,
                total_bytes: None,
                phase: "error".into(),
                error: Some(msg.clone()),
            });
            return Err(msg);
        }

        let total = resp.content_length();
        if let Some(len) = total {
            if len > MAX_MEDIA_CACHE_BYTES {
                return Err("This media file is larger than 1.5 GB.".into());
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

        let mut file = File::create(&part_path).map_err(|e| e.to_string())?;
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
                    on_progress(MediaCacheProgress {
                        material_id: material_id.to_string(),
                        downloaded_bytes: downloaded,
                        total_bytes: total,
                        phase: "error".into(),
                        error: Some(msg.clone()),
                    });
                    return Err(msg);
                }
            };
            downloaded += chunk.len() as u64;
            if downloaded > MAX_MEDIA_CACHE_BYTES {
                let _ = fs::remove_file(&part_path);
                return Err("This media file exceeded the 1.5 GB offline cache limit.".into());
            }
            if let Err(err) = file.write_all(&chunk) {
                let _ = fs::remove_file(&part_path);
                return Err(err.to_string());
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
        fs::rename(&part_path, &final_path).map_err(|e| e.to_string())?;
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

fn plain_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("x-content-type-options", "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, MEDIA_CSP)
        .body(msg.as_bytes().to_vec())
        .unwrap()
}

fn serve_local_file(
    path: &Path,
    mime: &str,
    total_len: u64,
    range: Option<(u64, Option<u64>)>,
) -> Response<Vec<u8>> {
    if total_len == 0 {
        return plain_response(StatusCode::NOT_FOUND, "Empty media file");
    }
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return plain_response(StatusCode::NOT_FOUND, "Media file not found"),
    };

    if let Some((start, end_opt)) = range {
        if start >= total_len {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                .header("x-content-type-options", "nosniff")
                .body(Vec::new())
                .unwrap();
        }
        let end = end_opt
            .unwrap_or_else(|| start.saturating_add(LOCAL_CHUNK_BYTES - 1))
            .min(total_len - 1);
        let len = (end - start + 1) as usize;
        if file.seek(SeekFrom::Start(start)).is_err() {
            return plain_response(StatusCode::INTERNAL_SERVER_ERROR, "Seek failed");
        }
        let mut buf = vec![0u8; len];
        if file.read_exact(&mut buf).is_err() {
            return plain_response(StatusCode::INTERNAL_SERVER_ERROR, "Read failed");
        }
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total_len}"))
            .header(header::CONTENT_LENGTH, len.to_string())
            .header(header::CACHE_CONTROL, "no-store")
            .header("x-content-type-options", "nosniff")
            .header(header::CONTENT_SECURITY_POLICY, MEDIA_CSP)
            .body(buf)
            .unwrap();
    }

    // Even when no Range header is sent, if the file is larger than LOCAL_CHUNK_BYTES, read up to LOCAL_CHUNK_BYTES if Range wasn't requested?
    // Standard HTTP requires 200 OK to match Content-Length; if the file is reasonable or probed, WebKit always sends `Range: bytes=0-1` first.
    let read_len = total_len.min(32 * 1024 * 1024) as usize;
    let mut buf = vec![0u8; read_len];
    if file.read_exact(&mut buf).is_err() {
        return plain_response(StatusCode::INTERNAL_SERVER_ERROR, "Read failed");
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, read_len.to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, MEDIA_CSP)
        .body(buf)
        .unwrap()
}

pub async fn media_protocol_response<T>(
    request: &Request<T>,
    store: &MaterialStore,
    cache: &MediaCache,
) -> Response<Vec<u8>> {
    let url_str = request.uri().to_string();
    let Some(material_id) = parse_media_url(&url_str) else {
        return plain_response(StatusCode::NOT_FOUND, "Invalid media URL");
    };

    let range_raw = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());
    let range = parse_range_header(range_raw);

    // 1. Serve from local offline cache when available (zero network, instant seek)
    if let Some((path, mime, total_len)) = cache.stored(&material_id) {
        return serve_local_file(&path, mime, total_len, range);
    }

    // 2. Otherwise proxy with bounded HTTP Range via cookie-less SSRF-guarded client
    let Ok(Some(record)) = store.read_stored(&material_id) else {
        return plain_response(StatusCode::NOT_FOUND, "Material not found");
    };
    let Some(media) = record.media else {
        return plain_response(StatusCode::NOT_FOUND, "Material has no media stream");
    };
    let prefer_video = media.kind == "video";
    let stream_cache_key = format!("{material_id}:{}", media.kind);
    let effective_stream_url = if media.provider == "youtube" {
        if let Some(cached_url) = cache.get_resolved_stream(&stream_cache_key) {
            cached_url
        } else {
            let vid = media
                .video_id
                .clone()
                .or_else(|| crate::youtube::parse_youtube_video_id(&media.stream_url));
            match vid {
                Some(v) => {
                    let cookies = cache.youtube_cookies_json();
                    let tmp_dir = cache.tmp_dir();
                    match crate::youtube::resolve_ytdlp_media_url(
                        &v,
                        None,
                        cookies.as_deref(),
                        Some(&tmp_dir),
                        prefer_video,
                    )
                    .await
                    {
                        Ok(u) => {
                            cache.put_resolved_stream(stream_cache_key.clone(), u.clone());
                            u
                        }
                        Err(msg) => {
                            return plain_response(StatusCode::NOT_FOUND, &msg);
                        }
                    }
                }
                None => media.stream_url.clone(),
            }
        }
    } else {
        media.stream_url.clone()
    };
    let Ok(upstream_url) = assert_public_http_url(&effective_stream_url) else {
        return plain_response(StatusCode::FORBIDDEN, "Refusing private or invalid media stream");
    };

    let (req_start, req_end) = match range {
        Some((s, Some(e))) => (s, s.saturating_add(STREAM_CHUNK_BYTES - 1).min(e)),
        Some((s, None)) => (s, s.saturating_add(STREAM_CHUNK_BYTES - 1)),
        None => (0, STREAM_CHUNK_BYTES - 1),
    };

    let ua = if upstream_url
        .host_str()
        .is_some_and(|h| h == "googlevideo.com" || h.ends_with(".googlevideo.com"))
    {
        SAFARI_MEDIA_UA
    } else {
        "Quire/0.2 (+reading-workbench)"
    };

    let upstream_resp = match cache
        .client()
        .get(upstream_url)
        .header(reqwest::header::USER_AGENT, ua)
        .header(reqwest::header::RANGE, format!("bytes={req_start}-{req_end}"))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            cache.invalidate_resolved_stream(&stream_cache_key);
            return plain_response(StatusCode::BAD_GATEWAY, &format!("Media stream error: {err}"));
        }
    };

    let status = upstream_resp.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let cr = upstream_resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("bytes */*")
            .to_string();
        return Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, cr)
            .header("x-content-type-options", "nosniff")
            .body(Vec::new())
            .unwrap();
    }
    if !status.is_success() {
        cache.invalidate_resolved_stream(&stream_cache_key);
        return plain_response(
            StatusCode::BAD_GATEWAY,
            &format!("Media stream answered HTTP {}", status.as_u16()),
        );
    }

    let (_, guessed_mime) = ext_and_mime_for(None, &media.stream_url);
    let fallback_mime = if guessed_mime == "application/octet-stream" {
        if prefer_video {
            "video/mp4"
        } else if media.provider == "youtube" {
            "audio/mp4"
        } else {
            guessed_mime
        }
    } else {
        guessed_mime
    };
    let content_type = upstream_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .filter(|ct| !ct.starts_with("application/octet-stream"))
        .unwrap_or(fallback_mime)
        .to_string();
    let content_range = upstream_resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(String::from);

    let max_read = (STREAM_CHUNK_BYTES as usize) + 64 * 1024;
    let mut body = Vec::new();
    let mut stream = upstream_resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        match chunk_res {
            Ok(chunk) => {
                if body.len() + chunk.len() > max_read {
                    let take = max_read.saturating_sub(body.len());
                    body.extend_from_slice(&chunk[..take]);
                    break;
                }
                body.extend_from_slice(&chunk);
            }
            Err(err) => {
                return plain_response(StatusCode::BAD_GATEWAY, &format!("Stream interrupted: {err}"));
            }
        }
    }

    let mut builder = Response::builder()
        .status(if content_range.is_some() {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        })
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, MEDIA_CSP);

    if let Some(cr) = content_range {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }
    builder.body(body).unwrap()
}

const MAX_HLS_SEGMENT_BYTES: usize = 64 * 1024 * 1024;

pub fn is_hls_manifest_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    let p = parsed.path().to_ascii_lowercase();
    p.ends_with(".m3u8") || p.contains("/api/manifest/hls_")
}

pub fn is_allowed_hls_upstream_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "googlevideo.com"
        || h.ends_with(".googlevideo.com")
        || h == "youtube.com"
        || h.ends_with(".youtube.com")
}

fn sanitize_hls_leaf(raw_leaf: &str, is_manifest: bool) -> String {
    let clean: String = raw_leaf
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .take(48)
        .collect();
    if clean.is_empty() {
        return if is_manifest {
            "index.m3u8".into()
        } else {
            "seg.ts".into()
        };
    }
    if is_manifest && !clean.to_ascii_lowercase().ends_with(".m3u8") {
        format!("{clean}.m3u8")
    } else {
        clean
    }
}

fn proxy_hls_target(raw_ref: &str, upstream_url: &Url, self_base: &str) -> Option<String> {
    let joined = upstream_url.join(raw_ref.trim()).ok()?;
    let host = joined.host_str()?;
    if !is_allowed_hls_upstream_host(host) {
        return None;
    }
    let is_manifest = is_hls_manifest_url(joined.as_str());
    let raw_leaf = joined
        .path_segments()
        .and_then(|mut s| s.next_back())
        .unwrap_or("");
    let leaf = sanitize_hls_leaf(raw_leaf, is_manifest);
    let b64 = URL_SAFE_NO_PAD.encode(joined.as_str().as_bytes());
    Some(format!("{self_base}/hls-seg/{leaf}?u={b64}"))
}

pub fn rewrite_hls_playlist(playlist: &str, upstream_url: &Url, self_base: &str) -> String {
    let mut out = String::with_capacity(playlist.len() + 512);
    for line in playlist.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if trimmed.starts_with('#') {
            let mut rest = trimmed;
            while let Some(idx) = rest.find("URI=\"") {
                out.push_str(&rest[..idx + 5]);
                let after_open = &rest[idx + 5..];
                if let Some(end_q) = after_open.find('"') {
                    let raw_uri = &after_open[..end_q];
                    if let Some(proxied) = proxy_hls_target(raw_uri, upstream_url, self_base) {
                        out.push_str(&proxied);
                    } else {
                        out.push_str(raw_uri);
                    }
                    out.push('"');
                    rest = &after_open[end_q + 1..];
                } else {
                    rest = after_open;
                    break;
                }
            }
            out.push_str(rest);
            out.push('\n');
            continue;
        }
        if let Some(proxied) = proxy_hls_target(trimmed, upstream_url, self_base) {
            out.push_str(&proxied);
        } else {
            out.push_str(trimmed);
        }
        out.push('\n');
    }
    out
}

fn summarize_hls_manifest(playlist: &str) -> String {
    let mut lines = 0usize;
    let mut uris = 0usize;
    let mut stream_inf = 0usize;
    let mut map_tags = 0usize;
    let mut byterange = 0usize;
    let mut key_tags = 0usize;
    let mut endlist = false;
    let mut max_line = 0usize;
    let mut sample_tags: Vec<String> = Vec::new();
    let mut first_uri_len = 0usize;

    for line in playlist.lines() {
        lines += 1;
        let t = line.trim();
        if t.len() > max_line {
            max_line = t.len();
        }
        if t.is_empty() {
            continue;
        }
        if t.starts_with('#') {
            if t.starts_with("#EXT-X-STREAM-INF") {
                stream_inf += 1;
            } else if t.starts_with("#EXT-X-MAP") {
                map_tags += 1;
            } else if t.starts_with("#EXT-X-BYTERANGE") {
                byterange += 1;
            } else if t.starts_with("#EXT-X-KEY") {
                key_tags += 1;
            } else if t.starts_with("#EXT-X-ENDLIST") {
                endlist = true;
            }
            if sample_tags.len() < 8 {
                let tag_preview = if let Some(u_idx) = t.find("URI=\"") {
                    format!("{}URI=\"<len={}>\"", &t[..u_idx], t.len().saturating_sub(u_idx))
                } else {
                    t.chars().take(64).collect()
                };
                sample_tags.push(tag_preview);
            }
        } else {
            uris += 1;
            if first_uri_len == 0 {
                first_uri_len = t.len();
            }
        }
    }

    format!(
        "lines={lines} uris={uris} stream_inf={stream_inf} map={map_tags} byterange={byterange} key={key_tags} endlist={endlist} max_line={max_line} first_uri_len={first_uri_len} tags=[{}]",
        sample_tags.join(" | ")
    )
}

async fn resolve_material_upstream_url(
    material_id: &str,
    prefer_video_override: Option<bool>,
    force_refresh: bool,
    store: &MaterialStore,
    cache: &MediaCache,
) -> Result<(String, bool, String), (u16, String)> {
    let Ok(Some(record)) = store.read_stored(material_id) else {
        return Err((404, "Material not found".into()));
    };
    let Some(media) = record.media else {
        return Err((404, "Material has no media stream".into()));
    };
    let prefer_video = prefer_video_override.unwrap_or(media.kind == "video");
    let kind_label = if prefer_video { "video" } else { "audio" };
    let cache_key = format!("{material_id}:{kind_label}");
    if force_refresh {
        cache.invalidate_resolved_stream(&cache_key);
    }

    if media.provider == "youtube" {
        if !force_refresh {
            if let Some(cached_url) = cache.get_resolved_stream(&cache_key) {
                return Ok((cached_url, prefer_video, media.stream_url));
            }
        }
        let vid = media
            .video_id
            .clone()
            .or_else(|| crate::youtube::parse_youtube_video_id(&media.stream_url));
        match vid {
            Some(v) => {
                let cookies = cache.youtube_cookies_json();
                let tmp_dir = cache.tmp_dir();
                match crate::youtube::resolve_ytdlp_media_url(
                    &v,
                    None,
                    cookies.as_deref(),
                    Some(&tmp_dir),
                    prefer_video,
                )
                .await
                {
                    Ok(u) => {
                        tracing::info!(
                            material_id,
                            video_id = %v,
                            kind = kind_label,
                            hls = is_hls_manifest_url(&u),
                            authed = cookies.is_some(),
                            "resolved upstream YouTube stream URL"
                        );
                        cache.put_resolved_stream(cache_key, u.clone());
                        Ok((u, prefer_video, media.stream_url))
                    }
                    Err(msg) => {
                        tracing::warn!(
                            material_id,
                            video_id = %v,
                            kind = kind_label,
                            error = %msg,
                            "failed to resolve upstream YouTube stream URL"
                        );
                        Err((404, msg))
                    }
                }
            }
            None => Ok((media.stream_url.clone(), prefer_video, media.stream_url)),
        }
    } else {
        Ok((media.stream_url.clone(), prefer_video, media.stream_url))
    }
}

fn query_param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    for kv in query.split('&') {
        if let Some((k, v)) = kv.split_once('=') {
            if k == name {
                return Some(v);
            }
        }
    }
    None
}

async fn finish_http_stream(stream: &mut tokio::net::TcpStream) {
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
}

async fn write_simple_http(
    stream: &mut tokio::net::TcpStream,
    status_line: &str,
    content_type: &str,
    body: &[u8],
    is_head: bool,
) {
    let hdr = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    );
    if let Err(err) = stream.write_all(hdr.as_bytes()).await {
        tracing::warn!(
            status = status_line,
            content_type,
            body_bytes = body.len(),
            error = %err,
            "loopback HTTP header write failed"
        );
        return;
    }
    if !is_head && !body.is_empty() {
        if let Err(err) = stream.write_all(body).await {
            tracing::warn!(
                status = status_line,
                content_type,
                body_bytes = body.len(),
                error = %err,
                "loopback HTTP body write failed"
            );
            return;
        }
    }
    finish_http_stream(stream).await;
    tracing::debug!(
        status = status_line,
        content_type,
        body_bytes = body.len(),
        is_head,
        "loopback HTTP response written"
    );
}

async fn handle_loopback_media_conn(
    mut stream: tokio::net::TcpStream,
    token: Arc<String>,
    default_base: Arc<String>,
    store: Arc<MaterialStore>,
    cache: MediaCache,
    is_connected: Arc<dyn Fn() -> bool + Send + Sync>,
) {
    let mut buf = vec![0u8; 32768];
    let mut read_len = 0usize;
    let read_res = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if read_len >= buf.len() {
                break;
            }
            let n = stream.read(&mut buf[read_len..]).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            read_len += n;
            if buf[..read_len].windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
    })
    .await;
    if read_res.is_err() {
        tracing::warn!(read_len, "loopback HTTP request header read timed out");
        return;
    }
    if read_len == 0 {
        return;
    }
    if read_len == buf.len() && !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        tracing::warn!(read_len, "loopback HTTP request exceeded 16 KiB header buffer");
    }

    let req_text = String::from_utf8_lossy(&buf[..read_len]);
    let mut lines = req_text.lines();
    let first_line = lines.next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("");

    if method == "OPTIONS" {
        tracing::debug!(raw_target_len = raw_target.len(), "loopback CORS preflight OPTIONS");
        let resp = b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range, Content-Type\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(resp).await;
        return;
    }

    let is_head = method == "HEAD";
    if (method != "GET" && !is_head) || !raw_target.starts_with('/') {
        tracing::warn!(method, "loopback 405 unsupported HTTP method");
        write_simple_http(&mut stream, "405 Method Not Allowed", "text/plain; charset=utf-8", b"", true).await;
        return;
    }

    let mut host_hdr: Option<String> = None;
    let mut range_hdr: Option<String> = None;
    let mut ua_hdr: Option<String> = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            if key.eq_ignore_ascii_case("host") {
                host_hdr = Some(v.trim().to_string());
            } else if key.eq_ignore_ascii_case("range") {
                range_hdr = Some(v.trim().to_string());
            } else if key.eq_ignore_ascii_case("user-agent") {
                ua_hdr = Some(v.trim().chars().take(80).collect());
            }
        }
    }

    let (full_path, query) = raw_target.split_once('?').unwrap_or((raw_target, ""));
    let expected_prefix = format!("/{}/", token.as_str());
    let Some(subpath_no_lead) = full_path.strip_prefix(&expected_prefix) else {
        tracing::warn!(path = %full_path, "loopback 403 capability token mismatch");
        write_simple_http(&mut stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden", is_head).await;
        return;
    };
    let subpath = format!("/{subpath_no_lead}");

    if !subpath.starts_with("/hls-seg/") {
        tracing::debug!(
            method,
            subpath = %subpath,
            query_len = query.len(),
            range = ?range_hdr,
            host = ?host_hdr,
            ua = ?ua_hdr,
            "loopback media request"
        );
    }

    let self_base = host_hdr
        .as_deref()
        .filter(|h| {
            h.starts_with("localhost:")
                || h.starts_with("127.0.0.1:")
                || h.starts_with("[::1]:")
        })
        .map(|h| format!("http://{h}/{}", token.as_str()))
        .unwrap_or_else(|| default_base.as_ref().clone());

    if subpath == "/diag" {
        tracing::warn!(query = %query, "renderer media diagnostic ping");
        write_simple_http(&mut stream, "200 OK", "application/json", b"{\"ok\":true}", is_head).await;
        return;
    }

    if subpath.starts_with("/youtube/") {
        tracing::info!(method, subpath = %subpath, "serving YouTube iframe bridge HTML");
        let synth = if query.is_empty() {
            format!("{method} {subpath} HTTP/1.1\r\nHost: localhost\r\n\r\n")
        } else {
            format!("{method} {subpath}?{query} HTTP/1.1\r\nHost: localhost\r\n\r\n")
        };
        let resp = crate::youtube::build_player_http_response(synth.as_bytes(), is_connected.as_ref());
        if let Err(err) = stream.write_all(&resp).await {
            tracing::warn!(subpath = %subpath, error = %err, "failed writing YouTube bridge HTML");
        }
        finish_http_stream(&mut stream).await;
        return;
    }

    let prefer_video_override = match query_param(query, "kind") {
        Some("video") => Some(true),
        Some("audio") => Some(false),
        _ => None,
    };
    let bypass_cache = query_param(query, "nocache") == Some("1");

    if let Some(id_raw) = subpath.strip_prefix("/prewarm/") {
        let material_id = id_raw.trim_matches('/');
        if !valid_hex_16(material_id) {
            write_simple_http(&mut stream, "400 Bad Request", "application/json", b"{\"ok\":false}", is_head).await;
            return;
        }
        if !bypass_cache {
            if let Some((path, _, len)) = cache.stored(material_id) {
                let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("mp4");
                tracing::info!(material_id, ext, bytes = len, "prewarm resolved to local cached container");
                let body = serde_json::json!({ "ok": true, "cached": true, "ext": ext }).to_string();
                write_simple_http(&mut stream, "200 OK", "application/json", body.as_bytes(), is_head).await;
                return;
            }
        }
        match resolve_material_upstream_url(material_id, prefer_video_override, false, &store, &cache).await {
            Ok((u, _, _)) => {
                let is_hls = is_hls_manifest_url(&u);
                if is_hls {
                    if let Some((cached_txt, _)) = cache.get_hls_playlist(&u) {
                        tracing::info!(
                            material_id,
                            manifest_bytes = cached_txt.len(),
                            summary = %summarize_hls_manifest(&cached_txt),
                            "prewarm resolved to cached HLS manifest"
                        );
                    } else if let Ok(parsed_u) = assert_public_http_url(&u) {
                        match cache
                            .client()
                            .get(parsed_u)
                            .header(reqwest::header::USER_AGENT, SAFARI_MEDIA_UA)
                            .send()
                            .await
                        {
                            Ok(r) if r.status().is_success() => {
                                let final_u = r.url().clone();
                                let txt = r.text().await.unwrap_or_default();
                                tracing::info!(
                                    material_id,
                                    manifest_bytes = txt.len(),
                                    summary = %summarize_hls_manifest(&txt),
                                    "prewarm fetched upstream HLS manifest"
                                );
                                if !txt.is_empty() {
                                    cache.put_hls_playlist(u.clone(), txt, final_u);
                                }
                            }
                            Ok(r) => {
                                tracing::warn!(
                                    material_id,
                                    status = r.status().as_u16(),
                                    "prewarm upstream HLS manifest returned non-2xx"
                                );
                            }
                            Err(err) => {
                                tracing::warn!(
                                    material_id,
                                    error = %err,
                                    "prewarm upstream HLS manifest fetch failed"
                                );
                            }
                        }
                    }
                } else {
                    tracing::info!(material_id, "prewarm resolved to direct HTTP Range stream");
                }
                let body = serde_json::json!({ "ok": true, "hls": is_hls }).to_string();
                write_simple_http(&mut stream, "200 OK", "application/json", body.as_bytes(), is_head).await;
            }
            Err((code, msg)) => {
                tracing::warn!(material_id, code, error = %msg, "prewarm failed");
                let status = if code == 404 { "404 Not Found" } else { "502 Bad Gateway" };
                let body = serde_json::json!({ "ok": false, "error": msg }).to_string();
                write_simple_http(&mut stream, status, "application/json", body.as_bytes(), is_head).await;
            }
        }
        return;
    }

    if let Some(id_raw) = subpath.strip_prefix("/media/") {
        let raw_stem = id_raw.trim_matches('/');
        let material_id = raw_stem.split('.').next().unwrap_or(raw_stem);
        if !valid_hex_16(material_id) {
            write_simple_http(&mut stream, "404 Not Found", "text/plain; charset=utf-8", b"Not found", is_head).await;
            return;
        }
        let parsed_range = parse_range_header(range_hdr.as_deref());

        if !bypass_cache {
            if let Some((path, mime, total_len)) = cache.stored(material_id) {
                let local_resp = serve_local_file(&path, mime, total_len, parsed_range);
                let status_code = local_resp.status().as_u16();
                let status_str = if status_code == 206 {
                    "206 Partial Content"
                } else if status_code == 416 {
                    "416 Range Not Satisfiable"
                } else {
                    "200 OK"
                };
                let ct = local_resp
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or(mime);
                let cr_hdr = local_resp
                    .headers()
                    .get(header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .map(|v| format!("Content-Range: {v}\r\n"))
                    .unwrap_or_default();
                let body = local_resp.body();
                tracing::info!(
                    material_id,
                    mime = ct,
                    total_len,
                    range = ?range_hdr,
                    status = status_code,
                    chunk_bytes = body.len(),
                    "serving local cached media range"
                );
                let hdr = format!(
                    "HTTP/1.1 {status_str}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\n{cr_hdr}Access-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                if let Err(err) = stream.write_all(hdr.as_bytes()).await {
                    tracing::warn!(material_id, error = %err, "failed writing cached media header");
                    return;
                }
                if !is_head && !body.is_empty() {
                    if let Err(err) = stream.write_all(body).await {
                        tracing::warn!(material_id, error = %err, "failed writing cached media body");
                    }
                }
                finish_http_stream(&mut stream).await;
                return;
            }
        }

        let (upstream_str, prefer_video, orig_stream_url) =
            match resolve_material_upstream_url(material_id, prefer_video_override, false, &store, &cache).await {
                Ok(v) => v,
                Err((_, msg)) => {
                    write_simple_http(&mut stream, "404 Not Found", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
                    return;
                }
            };

        if is_hls_manifest_url(&upstream_str) {
            let kind_q = if prefer_video { "video" } else { "audio" };
            let loc = format!("{self_base}/hls/{material_id}/index.m3u8?kind={kind_q}");
            tracing::info!(material_id, kind = kind_q, "redirecting /media/ to /hls/ manifest");
            let hdr = format!(
                "HTTP/1.1 302 Found\r\nLocation: {loc}\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(hdr.as_bytes()).await;
            finish_http_stream(&mut stream).await;
            return;
        }

        let Ok(upstream_url) = assert_public_http_url(&upstream_str) else {
            write_simple_http(&mut stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden", is_head).await;
            return;
        };
        let (req_start, req_end) = match parsed_range {
            Some((s, Some(e))) => (s, s.saturating_add(STREAM_CHUNK_BYTES - 1).min(e)),
            Some((s, None)) => (s, s.saturating_add(STREAM_CHUNK_BYTES - 1)),
            None => (0, STREAM_CHUNK_BYTES - 1),
        };
        let ua = if upstream_url
            .host_str()
            .is_some_and(is_allowed_hls_upstream_host)
        {
            SAFARI_MEDIA_UA
        } else {
            "Quire/0.2 (+reading-workbench)"
        };
        let cache_key = format!("{material_id}:{}", if prefer_video { "video" } else { "audio" });
        let upstream_resp = match cache
            .client()
            .get(upstream_url)
            .header(reqwest::header::USER_AGENT, ua)
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .header(reqwest::header::RANGE, format!("bytes={req_start}-{req_end}"))
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                cache.invalidate_resolved_stream(&cache_key);
                let msg = format!("Media stream error: {err}");
                tracing::warn!(material_id, error = %err, "upstream Range request failed");
                write_simple_http(&mut stream, "502 Bad Gateway", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
                return;
            }
        };

        let status = upstream_resp.status();
        if !status.is_success() && status != reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            cache.invalidate_resolved_stream(&cache_key);
            let msg = format!("Upstream answered HTTP {}", status.as_u16());
            tracing::warn!(material_id, status = status.as_u16(), "upstream Range request returned non-2xx");
            write_simple_http(&mut stream, "502 Bad Gateway", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
            return;
        }
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            let cr = upstream_resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("bytes */*");
            let hdr = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: {cr}\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(hdr.as_bytes()).await;
            return;
        }

        let (_, guessed_mime) = ext_and_mime_for(None, &orig_stream_url);
        let fallback_mime = if guessed_mime == "application/octet-stream" {
            if prefer_video {
                "video/mp4"
            } else {
                "audio/mp4"
            }
        } else {
            guessed_mime
        };
        let ct = upstream_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.starts_with("application/octet-stream"))
            .unwrap_or(fallback_mime)
            .to_string();
        let cr = upstream_resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|v| format!("Content-Range: {v}\r\n"))
            .unwrap_or_default();
        let status_str = if cr.is_empty() { "200 OK" } else { "206 Partial Content" };

        let max_read = (STREAM_CHUNK_BYTES as usize) + 64 * 1024;
        let mut body = Vec::new();
        if !is_head {
            let mut s = upstream_resp.bytes_stream();
            while let Some(Ok(chunk)) = s.next().await {
                if body.len() + chunk.len() > max_read {
                    let take = max_read.saturating_sub(body.len());
                    body.extend_from_slice(&chunk[..take]);
                    break;
                }
                body.extend_from_slice(&chunk);
            }
        }
        tracing::info!(
            material_id,
            status = status_str,
            mime = %ct,
            range = ?range_hdr,
            bytes = body.len(),
            "proxied live HTTP Range chunk"
        );
        let hdr = format!(
            "HTTP/1.1 {status_str}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\n{cr}Access-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(hdr.as_bytes()).await;
        if !is_head && !body.is_empty() {
            let _ = stream.write_all(&body).await;
        }
        finish_http_stream(&mut stream).await;
        return;
    }

    if let Some(rest) = subpath.strip_prefix("/hls/") {
        let Some((material_id, _)) = rest.split_once('/') else {
            write_simple_http(&mut stream, "404 Not Found", "text/plain; charset=utf-8", b"Not found", is_head).await;
            return;
        };
        if !valid_hex_16(material_id) {
            write_simple_http(&mut stream, "404 Not Found", "text/plain; charset=utf-8", b"Not found", is_head).await;
            return;
        }

        let mut resolved = resolve_material_upstream_url(material_id, prefer_video_override, false, &store, &cache).await;
        for attempt in 0..2 {
            let (upstream_str, _, _) = match resolved {
                Ok(v) => v,
                Err((_, msg)) => {
                    write_simple_http(&mut stream, "404 Not Found", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
                    return;
                }
            };
            if attempt == 0 {
                if let Some((cached_txt, cached_final)) = cache.get_hls_playlist(&upstream_str) {
                    let rewritten = rewrite_hls_playlist(&cached_txt, &cached_final, &self_base);
                    tracing::info!(
                        material_id,
                        method,
                        range = ?range_hdr,
                        raw_bytes = cached_txt.len(),
                        rewritten_bytes = rewritten.len(),
                        rewritten_summary = %summarize_hls_manifest(&rewritten),
                        "serving HLS manifest from RAM cache"
                    );
                    write_simple_http(
                        &mut stream,
                        "200 OK",
                        "application/vnd.apple.mpegurl",
                        rewritten.as_bytes(),
                        is_head,
                    )
                    .await;
                    return;
                }
            }
            let Ok(upstream_url) = assert_public_http_url(&upstream_str) else {
                write_simple_http(&mut stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden", is_head).await;
                return;
            };
            match cache
                .client()
                .get(upstream_url.clone())
                .header(reqwest::header::USER_AGENT, SAFARI_MEDIA_UA)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    let final_url = resp.url().clone();
                    let text = resp.text().await.unwrap_or_default();
                    if !text.is_empty() {
                        cache.put_hls_playlist(upstream_str.clone(), text.clone(), final_url.clone());
                    }
                    let rewritten = rewrite_hls_playlist(&text, &final_url, &self_base);
                    tracing::info!(
                        material_id,
                        method,
                        range = ?range_hdr,
                        raw_bytes = text.len(),
                        rewritten_bytes = rewritten.len(),
                        rewritten_summary = %summarize_hls_manifest(&rewritten),
                        "serving HLS manifest from upstream network"
                    );
                    write_simple_http(
                        &mut stream,
                        "200 OK",
                        "application/vnd.apple.mpegurl",
                        rewritten.as_bytes(),
                        is_head,
                    )
                    .await;
                    return;
                }
                Ok(resp) if attempt == 0 && matches!(resp.status().as_u16(), 401 | 403 | 404 | 410) => {
                    tracing::warn!(
                        material_id,
                        status = resp.status().as_u16(),
                        "HLS manifest upstream expired/rejected on attempt 0; refreshing stream URL"
                    );
                    resolved = resolve_material_upstream_url(material_id, prefer_video_override, true, &store, &cache).await;
                    continue;
                }
                Ok(resp) => {
                    let msg = format!("HLS playlist answered HTTP {}", resp.status().as_u16());
                    tracing::warn!(material_id, status = resp.status().as_u16(), "HLS playlist non-2xx");
                    write_simple_http(&mut stream, "502 Bad Gateway", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
                    return;
                }
                Err(err) => {
                    let msg = format!("HLS playlist fetch error: {err}");
                    tracing::warn!(material_id, error = %err, "HLS playlist fetch error");
                    write_simple_http(&mut stream, "502 Bad Gateway", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
                    return;
                }
            }
        }
        return;
    }

    if let Some(leaf_raw) = subpath.strip_prefix("/hls-seg/") {
        static SEG_LOG_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let seg_seq = SEG_LOG_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let log_info = seg_seq < 12;
        let Some(b64) = query_param(query, "u") else {
            tracing::warn!(leaf = leaf_raw, "hls-seg 400 missing u query param");
            write_simple_http(&mut stream, "400 Bad Request", "text/plain; charset=utf-8", b"Missing u", is_head).await;
            return;
        };
        let Ok(decoded_bytes) = URL_SAFE_NO_PAD.decode(b64) else {
            tracing::warn!(leaf = leaf_raw, b64_len = b64.len(), "hls-seg 400 invalid base64");
            write_simple_http(&mut stream, "400 Bad Request", "text/plain; charset=utf-8", b"Invalid u", is_head).await;
            return;
        };
        let Ok(decoded_str) = String::from_utf8(decoded_bytes) else {
            tracing::warn!(leaf = leaf_raw, "hls-seg 400 invalid utf8");
            write_simple_http(&mut stream, "400 Bad Request", "text/plain; charset=utf-8", b"Invalid u", is_head).await;
            return;
        };
        let Ok(upstream_url) = assert_public_http_url(&decoded_str) else {
            tracing::warn!(leaf = leaf_raw, "hls-seg 403 invalid public URL");
            write_simple_http(&mut stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden", is_head).await;
            return;
        };
        if !upstream_url.host_str().is_some_and(is_allowed_hls_upstream_host) {
            tracing::warn!(leaf = leaf_raw, host = ?upstream_url.host_str(), "hls-seg 403 disallowed host");
            write_simple_http(&mut stream, "403 Forbidden", "text/plain; charset=utf-8", b"Forbidden host", is_head).await;
            return;
        }
        if log_info {
            tracing::info!(
                seq = seg_seq,
                method,
                leaf = leaf_raw,
                host = ?upstream_url.host_str(),
                range = ?range_hdr,
                "hls-seg request started"
            );
        } else {
            tracing::debug!(
                seq = seg_seq,
                method,
                leaf = leaf_raw,
                range = ?range_hdr,
                "hls-seg request started"
            );
        }

        let is_sub_manifest = leaf_raw.to_ascii_lowercase().ends_with(".m3u8")
            || is_hls_manifest_url(upstream_url.as_str());
        let mut req = cache
            .client()
            .get(upstream_url)
            .header(reqwest::header::USER_AGENT, SAFARI_MEDIA_UA);
        if !is_sub_manifest {
            req = req.header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(ref rng) = range_hdr {
                req = req.header(reqwest::header::RANGE, rng.as_str());
            }
        }

        let upstream_resp = match req.send().await {
            Ok(r) => r,
            Err(err) => {
                let msg = format!("HLS segment fetch error: {err}");
                tracing::warn!(seq = seg_seq, leaf = leaf_raw, error = %err, "hls-seg upstream fetch failed");
                write_simple_http(&mut stream, "502 Bad Gateway", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
                return;
            }
        };

        let status = upstream_resp.status();
        if !status.is_success() {
            let msg = format!("HLS segment answered HTTP {}", status.as_u16());
            tracing::warn!(seq = seg_seq, leaf = leaf_raw, status = status.as_u16(), "hls-seg upstream non-2xx");
            write_simple_http(&mut stream, "502 Bad Gateway", "text/plain; charset=utf-8", msg.as_bytes(), is_head).await;
            return;
        }

        let ct_raw = upstream_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        if is_sub_manifest || ct_raw.to_ascii_lowercase().contains("mpegurl") {
            let final_url = upstream_resp.url().clone();
            let text = upstream_resp.text().await.unwrap_or_default();
            let rewritten = rewrite_hls_playlist(&text, &final_url, &self_base);
            tracing::info!(
                seq = seg_seq,
                leaf = leaf_raw,
                raw_bytes = text.len(),
                rewritten_bytes = rewritten.len(),
                summary = %summarize_hls_manifest(&rewritten),
                "serving HLS sub-manifest"
            );
            write_simple_http(
                &mut stream,
                "200 OK",
                "application/vnd.apple.mpegurl",
                rewritten.as_bytes(),
                is_head,
            )
            .await;
            return;
        }

        let ct = if ct_raw.is_empty() || ct_raw.starts_with("application/octet-stream") {
            if leaf_raw.to_ascii_lowercase().ends_with(".ts") {
                "video/mp2t".to_string()
            } else {
                "video/mp4".to_string()
            }
        } else {
            ct_raw
        };
        let cr = upstream_resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|v| format!("Content-Range: {v}\r\n"))
            .unwrap_or_default();
        let status_str = if status == reqwest::StatusCode::PARTIAL_CONTENT || !cr.is_empty() {
            "206 Partial Content"
        } else {
            "200 OK"
        };

        if let Some(content_len) = upstream_resp.content_length() {
            if log_info {
                tracing::info!(
                    seq = seg_seq,
                    leaf = leaf_raw,
                    status = status_str,
                    mime = %ct,
                    content_len,
                    "hls-seg streaming response"
                );
            }
            let hdr = format!(
                "HTTP/1.1 {status_str}\r\nContent-Type: {ct}\r\nContent-Length: {content_len}\r\nAccept-Ranges: bytes\r\n{cr}Access-Control-Allow-Origin: *\r\nCache-Control: max-age=300\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
            );
            if let Err(err) = stream.write_all(hdr.as_bytes()).await {
                tracing::warn!(seq = seg_seq, leaf = leaf_raw, error = %err, "hls-seg header write failed");
                return;
            }
            if is_head {
                finish_http_stream(&mut stream).await;
                return;
            }
            let mut body_stream = upstream_resp.bytes_stream();
            let mut written_total = 0u64;
            while let Some(chunk_res) = body_stream.next().await {
                match chunk_res {
                    Ok(chunk) => {
                        if let Err(err) = stream.write_all(&chunk).await {
                            tracing::debug!(
                                seq = seg_seq,
                                leaf = leaf_raw,
                                written_total,
                                content_len,
                                error = %err,
                                "hls-seg client closed socket mid-stream"
                            );
                            break;
                        }
                        written_total += chunk.len() as u64;
                    }
                    Err(err) => {
                        tracing::warn!(seq = seg_seq, leaf = leaf_raw, error = %err, "hls-seg upstream stream interrupted");
                        break;
                    }
                }
            }
            finish_http_stream(&mut stream).await;
        } else {
            let mut body = Vec::new();
            if !is_head {
                let mut body_stream = upstream_resp.bytes_stream();
                while let Some(Ok(chunk)) = body_stream.next().await {
                    if body.len() + chunk.len() > MAX_HLS_SEGMENT_BYTES {
                        break;
                    }
                    body.extend_from_slice(&chunk);
                }
            }
            if log_info {
                tracing::info!(
                    seq = seg_seq,
                    leaf = leaf_raw,
                    status = status_str,
                    mime = %ct,
                    buffered_bytes = body.len(),
                    "hls-seg buffered response"
                );
            }
            let hdr = format!(
                "HTTP/1.1 {status_str}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\n{cr}Access-Control-Allow-Origin: *\r\nCache-Control: max-age=300\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(hdr.as_bytes()).await;
            if !is_head && !body.is_empty() {
                let _ = stream.write_all(&body).await;
            }
            finish_http_stream(&mut stream).await;
        }
        return;
    }

    tracing::warn!(method, subpath = %subpath, "loopback 404 unknown route");
    write_simple_http(&mut stream, "404 Not Found", "text/plain; charset=utf-8", b"Not found", is_head).await;
}

pub fn start_loopback_media_server(
    store: Arc<MaterialStore>,
    cache: MediaCache,
    is_connected: Arc<dyn Fn() -> bool + Send + Sync>,
) -> Option<String> {
    let (std_listeners, host_origin) = crate::youtube::bind_loopback_player_listeners()?;
    tracing::info!(origin = %host_origin, listeners = std_listeners.len(), "loopback media server bound");
    let mut raw_tok = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut raw_tok);
    let token = Arc::new(hex::encode(raw_tok));
    let base_with_token = Arc::new(format!("{host_origin}/{}", token.as_str()));

    for std_listener in std_listeners {
        let tok = token.clone();
        let base = base_with_token.clone();
        let st = store.clone();
        let mc = cache.clone();
        let conn_fn = is_connected.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(std_listener) else {
                return;
            };
            while let Ok((stream, _)) = listener.accept().await {
                let t = tok.clone();
                let b = base.clone();
                let s = st.clone();
                let c = mc.clone();
                let f = conn_fn.clone();
                tauri::async_runtime::spawn(async move {
                    handle_loopback_media_conn(stream, t, b, s, c, f).await;
                });
            }
        });
    }
    Some(base_with_token.as_ref().clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_media_urls_and_http_ranges() {
        assert_eq!(
            parse_media_url("quire-media://stream/0123456789abcdef").as_deref(),
            Some("0123456789abcdef")
        );
        assert_eq!(
            parse_media_url("http://quire-media.localhost/stream/fedcba9876543210").as_deref(),
            Some("fedcba9876543210")
        );
        assert_eq!(parse_media_url("quire-media://stream/not-valid"), None);

        assert_eq!(parse_range_header(Some("bytes=0-1")), Some((0, Some(1))));
        assert_eq!(parse_range_header(Some("bytes=4096-")), Some((4096, None)));
        assert_eq!(parse_range_header(Some("bytes=500-100")), None);
    }

    #[test]
    fn serves_partial_content_from_cached_file() {
        let tmp = tempfile::tempdir().unwrap();
        let media_dir = tmp.path().join("media");
        fs::create_dir_all(&media_dir).unwrap();
        let id = "0123456789abcdef";
        let payload: Vec<u8> = (0..=255u8).collect();
        fs::write(media_dir.join(format!("{id}.mp3")), &payload).unwrap();

        let (path, mime, total) = cached_media_info(tmp.path(), id).unwrap();
        assert_eq!(mime, "audio/mpeg");
        assert_eq!(total, 256);

        let resp = serve_local_file(&path, mime, total, Some((10, Some(19))));
        assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            resp.headers().get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
            "bytes 10-19/256"
        );
        assert_eq!(resp.body(), &(10..=19u8).collect::<Vec<u8>>());
    }

    #[test]
    fn caches_and_invalidates_resolved_youtube_streams() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = MediaCache::new(tmp.path());
        assert_eq!(cache.get_resolved_stream("0123456789abcdef:video"), None);

        cache.put_resolved_stream(
            "0123456789abcdef:video".into(),
            "https://rr1---sn-example.googlevideo.com/videoplayback?itag=18".into(),
        );
        assert_eq!(
            cache.get_resolved_stream("0123456789abcdef:video").as_deref(),
            Some("https://rr1---sn-example.googlevideo.com/videoplayback?itag=18"),
        );
        assert_eq!(cache.get_resolved_stream("0123456789abcdef:audio"), None);

        cache.invalidate_resolved_stream("0123456789abcdef:video");
        assert_eq!(cache.get_resolved_stream("0123456789abcdef:video"), None);
    }

    #[test]
    fn rewrites_youtube_sabr_hls_playlists_through_loopback_proxy() {
        let upstream = Url::parse(
            "https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/1999999999/itag/95/file/index.m3u8",
        )
        .unwrap();
        assert!(is_hls_manifest_url(upstream.as_str()));

        let raw = concat!(
            "#EXTM3U\n",
            "#EXT-X-VERSION:6\n",
            "#EXT-X-MAP:URI=\"https://rr2---sn-abc.googlevideo.com/videoplayback/id/xyz/range/0-715\"\n",
            "#EXTINF:5.005,\n",
            "https://rr2---sn-abc.googlevideo.com/videoplayback/id/xyz/seg/0/file/seg.ts\n",
            "#EXT-X-ENDLIST\n"
        );
        let rewritten = rewrite_hls_playlist(raw, &upstream, "http://localhost:55018/deadbeef");
        assert!(rewritten.contains("URI=\"http://localhost:55018/deadbeef/hls-seg/0-715?u="));
        assert!(rewritten.contains("\nhttp://localhost:55018/deadbeef/hls-seg/seg.ts?u="));
        assert!(!rewritten.contains("\nhttps://rr2---sn-abc.googlevideo.com"));
    }

    #[test]
    fn purges_raw_mpegts_cached_as_mp4_while_keeping_valid_isobmff_mp4() {
        let tmp = tempfile::tempdir().unwrap();
        let media_dir = tmp.path().join("media");
        fs::create_dir_all(&media_dir).unwrap();
        let id = "0123456789abcdef";

        // Raw MPEG-TS packets (0x47 sync byte, missing ISO BMFF `ftyp` atom) saved with `.mp4` extension
        let mut fake_ts = vec![0u8; 200];
        fake_ts[0] = 0x47;
        fake_ts[188] = 0x47;
        let mp4_path = media_dir.join(format!("{id}.mp4"));
        fs::write(&mp4_path, &fake_ts).unwrap();
        assert!(cached_media_info(tmp.path(), id).is_none());
        assert!(!mp4_path.exists(), "corrupt/raw-TS .mp4 should be auto-purged");

        // Genuine ISO BMFF `.mp4` header (`00 00 00 18 f t y p i s o m ...`)
        let valid_mp4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2";
        fs::write(&mp4_path, valid_mp4).unwrap();
        let (_, mime, len) = cached_media_info(tmp.path(), id).unwrap();
        assert_eq!(mime, "video/mp4");
        assert_eq!(len, valid_mp4.len() as u64);
    }

    #[tokio::test]
    async fn streams_large_hls_manifest_over_loopback_without_truncation() {
        let mut playlist = String::from("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:5\n");
        for i in 0..900 {
            playlist.push_str("#EXTINF:5.005,\n");
            playlist.push_str(&format!(
                "http://127.0.0.1:55018/deadbeef/hls-seg/seg.ts?u={:01500}\n",
                i
            ));
        }
        playlist.push_str("#EXT-X-ENDLIST\n");
        assert!(playlist.len() > 1_350_000);

        let summary = summarize_hls_manifest(&playlist);
        assert!(summary.contains("uris=900"));
        assert!(summary.contains("endlist=true"));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let expected_body = playlist.clone();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 512];
            let _ = stream.read(&mut req_buf).await;
            write_simple_http(
                &mut stream,
                "200 OK",
                "application/vnd.apple.mpegurl",
                expected_body.as_bytes(),
                false,
            )
            .await;
        });

        let mut client = tokio::net::TcpStream::connect(addr).await.unwrap();
        client
            .write_all(b"GET /hls/index.m3u8 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut received = Vec::new();
        client.read_to_end(&mut received).await.unwrap();
        server.await.unwrap();

        let resp_str = String::from_utf8(received).unwrap();
        let (hdr, body) = resp_str.split_once("\r\n\r\n").unwrap();
        assert!(hdr.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(body.len(), playlist.len());
        assert!(body.ends_with("#EXT-X-ENDLIST\n"));
    }
}
