use quire_engine::media::{parse_image_url, ImageCache, ImageTarget};
use tauri::http::{header, Response, StatusCode};

pub const IMAGE_RESPONSE_CSP: &str =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

pub fn image_protocol_response(url: &str, cache: &ImageCache) -> Response<Vec<u8>> {
    let make = |status: StatusCode, content_type: &str, body: Vec<u8>| {
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, content_type)
            .header("x-content-type-options", "nosniff")
            .header(header::CONTENT_SECURITY_POLICY, IMAGE_RESPONSE_CSP)
            .header(header::CACHE_CONTROL, "no-store")
            .body(body)
            .unwrap()
    };

    match parse_image_url(url) {
        Some(ImageTarget::Cache { key }) => match cache.stored(&key) {
            Ok(Some(img)) => make(StatusCode::OK, &img.media_type, img.bytes),
            Ok(None) => make(
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                b"Not found".to_vec(),
            ),
            Err(err) => {
                tracing::warn!(url = %url, error = %err, "failed to load cached image");
                make(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "text/plain; charset=utf-8",
                    err.to_string().into_bytes(),
                )
            }
        },
        Some(ImageTarget::Figure { figure }) => match cache.figure(&figure) {
            Ok(Some(png)) => make(StatusCode::OK, "image/png", png),
            Ok(None) => make(
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                b"Not found".to_vec(),
            ),
            Err(err) => {
                tracing::warn!(url = %url, error = %err, "failed to render cached figure");
                make(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "text/plain; charset=utf-8",
                    err.to_string().into_bytes(),
                )
            }
        },
        None => make(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            b"Not found".to_vec(),
        ),
    }
}
