use super::proxy::apply_system_proxy;
use super::ssrf::is_private_host;
use crate::error::EngineError;
use futures_util::StreamExt;
use std::time::Duration;
use url::Url;

pub const MAX_BYTES: usize = 32 * 1024 * 1024;
pub const PAGE_ACCEPT: &str =
    "text/html,application/xhtml+xml,application/pdf,text/markdown,text/plain;q=0.9,*/*;q=0.5";
pub const FEED_ACCEPT: &str =
    "application/rss+xml,application/atom+xml,application/xml;q=0.9,text/xml;q=0.9,text/html;q=0.7,*/*;q=0.5";

#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct FetchError {
    pub code: String,
    pub message: String,
}

impl FetchError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl From<FetchError> for EngineError {
    fn from(err: FetchError) -> Self {
        EngineError::coded(err.code, err.message)
    }
}

#[derive(Debug, Clone)]
pub struct FetchedPage {
    pub bytes: Vec<u8>,
    pub media_type: String,
    pub final_url: String,
}

pub fn build_http_client() -> reqwest::Client {
    apply_system_proxy(
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(45))
            .redirect(reqwest::redirect::Policy::limited(10)),
    )
    .build()
    .expect("reqwest client")
}

pub async fn fetch_page(
    client: &reqwest::Client,
    url: &Url,
    accept: &str,
) -> Result<FetchedPage, FetchError> {
    let response = client
        .get(url.clone())
        .header(reqwest::header::ACCEPT, accept)
        .header(
            reqwest::header::USER_AGENT,
            "Read/0.2 (+reading-workbench; tauri)",
        )
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                FetchError::new("TIMEOUT", "The page took longer than 45 seconds.")
            } else {
                FetchError::new("NETWORK", e.to_string())
            }
        })?;

    if !response.status().is_success() {
        let code = response.status().as_u16();
        return Err(FetchError::new(
            format!("HTTP_{code}"),
            format!("The page answered {code}."),
        ));
    }
    let final_url = response.url().clone();
    if let Some(host) = final_url.host_str() {
        if is_private_host(host) {
            return Err(FetchError::new(
                "URL_PRIVATE",
                "The page redirected to a private address.",
            ));
        }
    }
    if let Some(len) = response.content_length() {
        if len as usize > MAX_BYTES {
            return Err(FetchError::new(
                "PAGE_TOO_LARGE",
                "The page is larger than 32 MB.",
            ));
        }
    }
    let media_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim()
        .to_lowercase();

    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let data = chunk.map_err(|e| FetchError::new("NETWORK", e.to_string()))?;
        if bytes.len() + data.len() > MAX_BYTES {
            return Err(FetchError::new(
                "PAGE_TOO_LARGE",
                "The page is larger than 32 MB.",
            ));
        }
        bytes.extend_from_slice(&data);
    }
    Ok(FetchedPage {
        bytes,
        media_type,
        final_url: final_url.to_string(),
    })
}
