use super::cache::{ext_and_mime_for, MediaCache};
use crate::http::assert_public_http_url;
use crate::materials::{valid_hex_16, MaterialStore};
use futures_util::StreamExt;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use tauri::http::{header, Request, Response, StatusCode};
use url::Url;

/// Maximum bytes returned in a single open-ended `quire-media://` Range response (2 MB).
/// Keeping open-ended responses bounded lets WebKit begin playback immediately and issue
/// follow-up `Range` requests on scrub or buffer advance without buffering whole episodes in RAM.
const STREAM_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
/// Maximum bytes read per chunk from a local cached file (4 MB).
const LOCAL_CHUNK_BYTES: u64 = 4 * 1024 * 1024;

pub const MEDIA_CSP: &str = "default-src 'none'; media-src 'self'";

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

fn plain_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("x-content-type-options", "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, MEDIA_CSP)
        .body(msg.as_bytes().to_vec())
        .unwrap()
}

pub(super) fn serve_local_file(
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
            .header(
                header::CONTENT_RANGE,
                format!("bytes {start}-{end}/{total_len}"),
            )
            .header(header::CONTENT_LENGTH, len.to_string())
            .header(header::CACHE_CONTROL, "no-store")
            .header("x-content-type-options", "nosniff")
            .header(header::CONTENT_SECURITY_POLICY, MEDIA_CSP)
            .body(buf)
            .unwrap();
    }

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

    // 2. Otherwise proxy bounded HTTP Range via cookie-less SSRF-guarded client
    let Ok(Some(record)) = store.read_stored(&material_id) else {
        return plain_response(StatusCode::NOT_FOUND, "Material not found");
    };
    let Some(media) = record.media else {
        return plain_response(StatusCode::NOT_FOUND, "Material has no media stream");
    };
    if media.provider == "youtube" {
        return plain_response(
            StatusCode::BAD_REQUEST,
            "YouTube playback uses the native YouTube stage webview",
        );
    }
    let Ok(upstream_url) = assert_public_http_url(&media.stream_url) else {
        return plain_response(
            StatusCode::FORBIDDEN,
            "Refusing private or invalid media stream",
        );
    };

    let (req_start, req_end) = match range {
        Some((s, Some(e))) => (s, s.saturating_add(STREAM_CHUNK_BYTES - 1).min(e)),
        Some((s, None)) => (s, s.saturating_add(STREAM_CHUNK_BYTES - 1)),
        None => (0, STREAM_CHUNK_BYTES - 1),
    };

    let upstream_resp = match cache
        .client()
        .get(upstream_url)
        .header(reqwest::header::USER_AGENT, "Quire/0.2 (+reading-workbench)")
        .header(
            reqwest::header::RANGE,
            format!("bytes={req_start}-{req_end}"),
        )
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            tracing::warn!(material_id = %material_id, error = %err, "quire-media upstream request failed");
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
        tracing::warn!(
            material_id = %material_id,
            status = status.as_u16(),
            "quire-media upstream answered non-2xx"
        );
        return plain_response(
            StatusCode::BAD_GATEWAY,
            &format!("Media stream answered HTTP {}", status.as_u16()),
        );
    }

    let (_, guessed_mime) = ext_and_mime_for(None, &media.stream_url);
    let fallback_mime = if guessed_mime == "application/octet-stream" {
        if media.kind == "video" {
            "video/mp4"
        } else {
            "audio/mpeg"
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
                tracing::warn!(material_id = %material_id, error = %err, "quire-media stream interrupted");
                return plain_response(
                    StatusCode::BAD_GATEWAY,
                    &format!("Stream interrupted: {err}"),
                );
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::cached_media_info;
    use std::fs;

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
            resp.headers()
                .get(header::CONTENT_RANGE)
                .unwrap()
                .to_str()
                .unwrap(),
            "bytes 10-19/256"
        );
        assert_eq!(resp.body(), &(10..=19u8).collect::<Vec<u8>>());
    }
}
