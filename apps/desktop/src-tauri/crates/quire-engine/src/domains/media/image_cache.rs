use crate::domains::materials::figures::{parse_figure_url, FigureRef, FigureStore};
use crate::error::{EngineError, EngineResult};
use crate::infra::ids::{sha256_hex, valid_image_key, IMAGE_SCHEME};
use crate::infra::net::{apply_system_proxy, assert_public_http_url, is_private_host};
use crate::infra::time::now_iso;
use base64::Engine;
use futures_util::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::sync::Mutex;
use url::Url;

const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_GIF_BYTES: usize = 32 * 1024 * 1024;
const MAX_INLINE_IMAGE_URL_CHARS: usize = 3 * 1024 * 1024;
const IMAGE_TIMEOUT: Duration = Duration::from_secs(15);

static DATA_IMAGE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^data:(image/(?:png|jpeg|gif|webp|avif|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$")
        .unwrap()
});

#[derive(Debug, Clone)]
pub struct StoredImage {
    pub media_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageTarget {
    Cache { key: String },
    Figure { figure: FigureRef },
}

pub fn is_supported_image_type(media_type: &str) -> bool {
    matches!(
        media_type,
        "image/avif" | "image/gif" | "image/jpeg" | "image/png" | "image/webp" | "image/svg+xml"
    )
}

pub fn image_url(key: &str) -> EngineResult<String> {
    if !valid_image_key(key) {
        return Err(EngineError::validation(format!(
            "\"{key}\" is not an image cache key"
        )));
    }
    Ok(format!("{IMAGE_SCHEME}://cache/{key}"))
}

pub fn figure_image_url(r: &FigureRef) -> String {
    format!("{IMAGE_SCHEME}://figure/{}/{}.png", r.material_id, r.index)
}

pub fn parse_image_url(raw: &str) -> Option<ImageTarget> {
    let normalized = raw
        .strip_prefix("quire-image://")
        .or_else(|| raw.strip_prefix("http://quire-image.localhost/"))
        .or_else(|| raw.strip_prefix("https://quire-image.localhost/"))?;
    let path = normalized.split('?').next().unwrap_or(normalized);
    if let Some(key) = path.strip_prefix("cache/") {
        if valid_image_key(key) {
            return Some(ImageTarget::Cache {
                key: key.to_string(),
            });
        }
        return None;
    }
    if let Some(rest) = path.strip_prefix("figure/") {
        return parse_figure_url(&format!("quire-figure://{rest}"))
            .map(|figure| ImageTarget::Figure { figure });
    }
    None
}

pub fn sniff_image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 4 && bytes[0..4] == [0x89, 0x50, 0x4e, 0x47] {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0..3] == [0xff, 0xd8, 0xff] {
        return Some("image/jpeg");
    }
    if bytes.len() >= 4 && bytes[0..4] == [0x47, 0x49, 0x46, 0x38] {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        return Some("image/avif");
    }
    let prefix = String::from_utf8_lossy(&bytes[..bytes.len().min(512)])
        .trim_start()
        .to_lowercase();
    if prefix.starts_with("<svg") || (prefix.starts_with("<?xml") && prefix.contains("<svg")) {
        return Some("image/svg+xml");
    }
    None
}

fn max_image_bytes(media_type: &str) -> usize {
    if media_type == "image/gif" {
        MAX_GIF_BYTES
    } else {
        MAX_IMAGE_BYTES
    }
}

fn decode_inline_image(raw: &str) -> EngineResult<(String, Vec<u8>)> {
    if raw.len() > MAX_INLINE_IMAGE_URL_CHARS {
        return Err(EngineError::validation("embedded image exceeds 2 MiB"));
    }
    let Some(caps) = DATA_IMAGE_RE.captures(raw) else {
        return Err(EngineError::validation(
            "not an embedded raster image (png, jpeg, gif, webp or avif, base64, at most 2 MiB)",
        ));
    };
    let media_type = caps.get(1).unwrap().as_str().to_lowercase();
    let cleaned: String = caps
        .get(2)
        .unwrap()
        .as_str()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned)
        .map_err(|_| EngineError::validation("invalid base64 image data"))?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err(EngineError::validation("embedded image exceeds 2 MiB"));
    }
    if sniff_image_type(&bytes) != Some(media_type.as_str()) {
        return Err(EngineError::validation(format!(
            "the embedded bytes are not {media_type}"
        )));
    }
    Ok((media_type, bytes))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImageMetaFile {
    media_type: String,
    url: String,
    fetched_at: String,
}

#[derive(Clone)]
pub struct ImageCache {
    root: PathBuf,
    figures: FigureStore,
    client: reqwest::Client,
    write_lock: Arc<Mutex<()>>,
}

impl ImageCache {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root_path = root.into();
        let figures = FigureStore::new(&root_path);
        let client = apply_system_proxy(reqwest::Client::builder())
            .connect_timeout(Duration::from_secs(6))
            .timeout(IMAGE_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(10))
            .build()
            .expect("image reqwest client");
        Self {
            root: root_path,
            figures,
            client,
            write_lock: Arc::new(Mutex::new(())),
        }
    }

    fn dir(&self) -> PathBuf {
        self.root.join("images")
    }

    fn key_of(&self, url: &str) -> String {
        sha256_hex(url.as_bytes())
    }

    fn has(&self, key: &str) -> bool {
        let dir = self.dir();
        dir.join(format!("{key}.json")).is_file() && dir.join(format!("{key}.bin")).is_file()
    }

    pub async fn resolve(&self, raw_url: &str) -> Option<String> {
        if let Some(fig) = parse_figure_url(raw_url) {
            return if self.figures.has(&fig) {
                Some(figure_image_url(&fig))
            } else {
                None
            };
        }
        let key = self.key_of(raw_url);
        if self.has(&key) {
            return image_url(&key).ok();
        }
        if raw_url.len() >= 5 && raw_url[..5].eq_ignore_ascii_case("data:") {
            let (media_type, bytes) = decode_inline_image(raw_url).ok()?;
            self.write(raw_url, &media_type, &bytes).await.ok()?;
            return image_url(&key).ok();
        }
        let url = assert_public_http_url(raw_url).ok()?;
        let (media_type, bytes) = self.download(&url).await.ok()?;
        self.write(raw_url, &media_type, &bytes).await.ok()?;
        image_url(&key).ok()
    }

    pub fn stored(&self, key: &str) -> EngineResult<Option<StoredImage>> {
        if !valid_image_key(key) {
            return Err(EngineError::validation(format!(
                "\"{key}\" is not an image cache key"
            )));
        }
        let dir = self.dir();
        let meta_raw = match fs::read_to_string(dir.join(format!("{key}.json"))) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let bytes = match fs::read(dir.join(format!("{key}.bin"))) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let meta: ImageMetaFile = serde_json::from_str(&meta_raw)?;
        if !is_supported_image_type(&meta.media_type) {
            return Err(EngineError::validation(format!(
                "The cached image {key} records the media type {:?}, which is not an image type.",
                meta.media_type
            )));
        }
        Ok(Some(StoredImage {
            media_type: meta.media_type,
            bytes,
        }))
    }

    pub fn figure(&self, r: &FigureRef) -> EngineResult<Option<Vec<u8>>> {
        self.figures.bytes(r)
    }

    async fn write(&self, raw_url: &str, media_type: &str, bytes: &[u8]) -> EngineResult<()> {
        let _guard = self.write_lock.lock().await;
        let dir = self.dir();
        fs::create_dir_all(&dir)?;
        let key = self.key_of(raw_url);
        fs::write(dir.join(format!("{key}.bin")), bytes)?;
        let recorded_url = if raw_url.len() >= 5 && raw_url[..5].eq_ignore_ascii_case("data:") {
            format!(
                "data:{media_type};base64 ({} bytes embedded in the page)",
                bytes.len()
            )
        } else {
            raw_url.to_string()
        };
        let meta = ImageMetaFile {
            media_type: media_type.to_string(),
            url: recorded_url,
            fetched_at: now_iso(),
        };
        fs::write(dir.join(format!("{key}.json")), serde_json::to_string(&meta)?)?;
        Ok(())
    }

    pub async fn forget(&self, urls: &[String]) -> EngineResult<usize> {
        let keys: Vec<String> = urls
            .iter()
            .filter(|u| {
                u.starts_with("http://")
                    || u.starts_with("https://")
                    || (u.len() >= 5 && u[..5].eq_ignore_ascii_case("data:"))
            })
            .collect::<HashSet<_>>()
            .into_iter()
            .map(|u| self.key_of(u))
            .collect();

        let _guard = self.write_lock.lock().await;
        let dir = self.dir();
        let mut removed = 0;
        for key in keys {
            if fs::remove_file(dir.join(format!("{key}.bin"))).is_ok() {
                removed += 1;
            }
            let _ = fs::remove_file(dir.join(format!("{key}.json")));
        }
        Ok(removed)
    }

    pub async fn prefetch(&self, urls: Vec<String>, concurrency: usize) -> (usize, usize) {
        if urls.is_empty() {
            return (0, 0);
        }
        let queue = Arc::new(std::sync::Mutex::new(urls.into_iter()));
        let workers = concurrency.clamp(1, 8);
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let cache = self.clone();
            let q = queue.clone();
            handles.push(tokio::spawn(async move {
                let mut cached = 0usize;
                let mut skipped = 0usize;
                loop {
                    let next = q.lock().ok().and_then(|mut it| it.next());
                    let Some(url) = next else { break };
                    if cache.resolve(&url).await.is_some() {
                        cached += 1;
                    } else {
                        skipped += 1;
                    }
                }
                (cached, skipped)
            }));
        }
        let mut total_cached = 0;
        let mut total_skipped = 0;
        for h in handles {
            if let Ok((c, s)) = h.await {
                total_cached += c;
                total_skipped += s;
            }
        }
        (total_cached, total_skipped)
    }

    async fn download(&self, url: &Url) -> EngineResult<(String, Vec<u8>)> {
        let referer = format!("{}/", url.origin().ascii_serialization());
        let start = std::time::Instant::now();
        let send = || {
            self.client
                .get(url.clone())
                .timeout(IMAGE_TIMEOUT.saturating_sub(start.elapsed()))
                .header(
                    reqwest::header::ACCEPT,
                    "image/avif,image/webp,image/png,image/jpeg,image/gif,image/svg+xml,*/*;q=0.5",
                )
                .header(
                    reqwest::header::USER_AGENT,
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
                )
                .header(reqwest::header::REFERER, &referer)
                .send()
        };
        // A transient connection or gateway failure should not leave a hole
        // in the article. Share the original deadline across both attempts.
        let first = send().await;
        let transient = match &first {
            Err(error) => error.is_connect() || error.is_timeout(),
            Ok(response) => {
                matches!(response.status().as_u16(), 502..=504)
                    && !response
                        .headers()
                        .contains_key(reqwest::header::RETRY_AFTER)
            }
        };
        let response = if transient && start.elapsed() + Duration::from_secs(1) < IMAGE_TIMEOUT {
            drop(first);
            tokio::time::sleep(Duration::from_millis(350)).await;
            send().await
        } else {
            first
        }
        .map_err(|e| EngineError::msg(e.to_string()))?;

        if !response.status().is_success() {
            return Err(EngineError::msg(format!(
                "HTTP {}",
                response.status().as_u16()
            )));
        }
        if let Some(host) = response.url().host_str() {
            if is_private_host(host) {
                return Err(EngineError::validation("redirected to private host"));
            }
        }
        let declared_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let declared_cap = if is_supported_image_type(&declared_type) {
            max_image_bytes(&declared_type)
        } else {
            MAX_GIF_BYTES
        };
        if let Some(len) = response.content_length() {
            if len as usize > declared_cap {
                return Err(EngineError::validation(format!(
                    "larger than {declared_cap} bytes"
                )));
            }
        }

        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let data = chunk.map_err(|e| EngineError::msg(e.to_string()))?;
            if bytes.len() + data.len() > MAX_GIF_BYTES {
                return Err(EngineError::validation(format!(
                    "larger than {MAX_GIF_BYTES} bytes"
                )));
            }
            bytes.extend_from_slice(&data);
        }
        if bytes.is_empty() {
            return Err(EngineError::validation("empty body"));
        }
        let media_type = if is_supported_image_type(&declared_type) {
            declared_type
        } else {
            sniff_image_type(&bytes)
                .ok_or_else(|| EngineError::validation("not an image"))?
                .to_string()
        };
        let cap = max_image_bytes(&media_type);
        if bytes.len() > cap {
            return Err(EngineError::validation(format!("larger than {cap} bytes")));
        }
        Ok((media_type, bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_formats_and_parses_quire_image_urls() {
        assert_eq!(
            sniff_image_type(&[0x89, 0x50, 0x4e, 0x47, 0x0d]),
            Some("image/png")
        );
        assert_eq!(sniff_image_type(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(
            sniff_image_type(b"<svg viewBox=\"0 0 10 10\"></svg>"),
            Some("image/svg+xml")
        );

        let key = "a".repeat(64);
        assert_eq!(
            parse_image_url(&format!("quire-image://cache/{key}")),
            Some(ImageTarget::Cache { key })
        );
        assert_eq!(
            parse_image_url("quire-image://figure/0123456789abcdef/3.png"),
            Some(ImageTarget::Figure {
                figure: FigureRef {
                    material_id: "0123456789abcdef".into(),
                    index: 3,
                }
            })
        );
    }

    #[tokio::test]
    async fn retries_transient_image_failures_once_and_respects_retry_after() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let root = tempfile::tempdir().unwrap();
        let mut cache = ImageCache::new(root.path());
        cache.client = reqwest::Client::builder()
            .no_proxy()
            .resolve("images.example.org", address)
            .build()
            .unwrap();
        let server = tokio::spawn(async move {
            for (path, response) in [
                ("figure", "502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"),
                (
                    "figure",
                    "200 OK\r\nContent-Type: image/svg+xml\r\nContent-Length: 6\r\n\r\n<svg/>",
                ),
                ("missing", "404 Not Found\r\nContent-Length: 0\r\n\r\n"),
                (
                    "later",
                    "503 Busy\r\nRetry-After: 120\r\nContent-Length: 0\r\n\r\n",
                ),
                ("down", "504 Timeout\r\nContent-Length: 0\r\n\r\n"),
                ("down", "502 Bad Gateway\r\nContent-Length: 0\r\n\r\n"),
                (
                    "last",
                    "200 OK\r\nContent-Type: image/svg+xml\r\nContent-Length: 6\r\n\r\n<svg/>",
                ),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut lines = BufReader::new(&mut stream).lines();
                let request = lines.next_line().await.unwrap().unwrap();
                assert_eq!(request, format!("GET /{path} HTTP/1.1"));
                while let Some(line) = lines.next_line().await.unwrap() {
                    if line.is_empty() {
                        break;
                    }
                }
                stream
                    .write_all(format!("HTTP/1.1 {response}").as_bytes())
                    .await
                    .unwrap();
            }
        });
        let base = format!("http://images.example.org:{}", address.port());
        for (path, available) in [
            ("figure", true),
            ("figure", true),
            ("missing", false),
            ("later", false),
            ("down", false),
            ("last", true),
        ] {
            let url = format!("{base}/{path}");
            assert_eq!(cache.resolve(&url).await.is_some(), available);
            assert_eq!(cache.has(&cache.key_of(&url)), available);
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn caches_inline_base64_png_and_forgets() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = ImageCache::new(tmp.path());
        let data_url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let resolved = cache.resolve(data_url).await.unwrap();
        assert!(resolved.starts_with("quire-image://cache/"));
        let target = parse_image_url(&resolved).unwrap();
        if let ImageTarget::Cache { key } = target {
            let stored = cache.stored(&key).unwrap().unwrap();
            assert_eq!(stored.media_type, "image/png");
        }
        assert_eq!(cache.forget(&[data_url.to_string()]).await.unwrap(), 1);
    }

    #[tokio::test]
    async fn caches_inline_base64_svg_and_forgets() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = ImageCache::new(tmp.path());
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect x="0" y="0" width="100" height="40" fill="#ffffff"/></svg>"##;
        let data_url = format!(
            "data:image/svg+xml;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(svg.as_bytes())
        );
        let resolved = cache.resolve(&data_url).await.unwrap();
        assert!(resolved.starts_with("quire-image://cache/"));
        let target = parse_image_url(&resolved).unwrap();
        if let ImageTarget::Cache { key } = target {
            let stored = cache.stored(&key).unwrap().unwrap();
            assert_eq!(stored.media_type, "image/svg+xml");
            assert_eq!(stored.bytes, svg.as_bytes());
        }
        assert_eq!(cache.forget(&[data_url]).await.unwrap(), 1);
    }
}
