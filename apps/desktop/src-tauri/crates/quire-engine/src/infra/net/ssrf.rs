use super::fetch::FetchError;
use crate::error::{EngineError, EngineResult};
use std::net::IpAddr;
use url::Url;

pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            a == 10
                || a == 127
                || a == 0
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            (seg0 & 0xffc0) == 0xfe80 || (seg0 & 0xfe00) == 0xfc00
        }
    }
}

pub fn is_private_host(hostname: &str) -> bool {
    let host = hostname
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_lowercase();
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return is_private_ip(ip);
    }
    false
}

pub fn is_loopback_host(host: &str) -> bool {
    let clean = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if clean == "localhost" || clean == "127.0.0.1" || clean == "::1" {
        return true;
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return ip.is_loopback();
    }
    false
}

pub fn assert_public_http_url(raw: &str) -> Result<Url, FetchError> {
    let url = Url::parse(raw.trim())
        .map_err(|_| FetchError::new("URL_INVALID", "That is not a valid URL."))?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return Err(FetchError::new(
            "URL_SCHEME",
            "Only http and https pages can be added.",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(FetchError::new(
            "URL_CREDENTIALS",
            "URLs with credentials are not accepted.",
        ));
    }
    let host = url.host_str().unwrap_or("");
    if host.is_empty() || is_private_host(host) {
        return Err(FetchError::new(
            "URL_PRIVATE",
            "Local and private network addresses are not fetched.",
        ));
    }
    Ok(url)
}

/// Validates an ASR base URL configured in Settings:
/// - Explicitly permits `http://localhost` / `127.0.0.1` / `[::1]` so local Speaches,
///   `whisper-server`, or `vllm` containers work with zero TLS ceremony.
/// - Requires `https://` and non-private hosts for remote endpoints.
pub fn validate_asr_base_url(raw: &str) -> EngineResult<Url> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(EngineError::validation("ASR base URL cannot be empty."));
    }
    let url =
        Url::parse(trimmed).map_err(|_| EngineError::validation("ASR base URL is not a valid URL."))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(EngineError::validation(
            "ASR base URL must not embed credentials; store the API key separately.",
        ));
    }
    let host = url.host_str().unwrap_or("");
    if host.is_empty() {
        return Err(EngineError::validation("ASR base URL has no host."));
    }
    if is_loopback_host(host) {
        if url.scheme() != "http" && url.scheme() != "https" {
            return Err(EngineError::validation(
                "Local ASR base URL must use http:// or https://.",
            ));
        }
        return Ok(url);
    }
    if url.scheme() != "https" {
        return Err(EngineError::validation(
            "Remote ASR endpoints must use https:// (http:// is allowed only for localhost).",
        ));
    }
    if is_private_host(host) {
        return Err(EngineError::validation(
            "ASR base URL cannot point to a private LAN address (only localhost or public HTTPS endpoints are allowed).",
        ));
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_private_and_loopback_urls() {
        assert!(assert_public_http_url("http://127.0.0.1:8080/a").is_err());
        assert!(assert_public_http_url("http://localhost/a").is_err());
        assert!(assert_public_http_url("http://192.168.1.10/a").is_err());
        assert!(assert_public_http_url("http://169.254.169.254/latest").is_err());
        assert!(assert_public_http_url("https://user:pass@example.com/a").is_err());
        assert!(assert_public_http_url("https://example.com/post").is_ok());
    }

    #[test]
    fn allows_localhost_http_asr_url_and_blocks_lan_or_plain_remote_http() {
        assert!(validate_asr_base_url("http://127.0.0.1:8000/v1").is_ok());
        assert!(validate_asr_base_url("http://localhost:8080/v1/").is_ok());
        assert!(validate_asr_base_url("https://api.groq.com/openai/v1").is_ok());
        assert!(validate_asr_base_url("https://api.siliconflow.cn/v1").is_ok());

        assert!(validate_asr_base_url("http://api.groq.com/openai/v1").is_err());
        assert!(validate_asr_base_url("http://192.168.1.50:8000/v1").is_err());
        assert!(validate_asr_base_url("https://169.254.169.254/v1").is_err());
    }
}
