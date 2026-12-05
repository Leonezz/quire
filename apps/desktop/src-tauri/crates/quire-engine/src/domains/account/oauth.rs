//! OAuth PKCE helpers, pending sign-in state, and the one-shot loopback callback listener
//! used in debug builds (where macOS does not route `quire://` to an unbundled binary).

use base64::Engine;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub(crate) const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

const CALLBACK_PAGE: &str = "<!doctype html><meta charset=utf-8><title>Quire</title><body style=\"font:15px -apple-system,system-ui;display:grid;place-items:center;min-height:90vh\"><p>You can close this tab and return to Quire.</p></body>";

pub(crate) struct PendingSignIn {
    pub state: String,
    pub verifier: String,
    pub started: Instant,
}

impl PendingSignIn {
    pub fn is_fresh(&self) -> bool {
        self.started.elapsed() < SIGN_IN_TIMEOUT
    }
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn random_token(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    b64url(&b)
}

pub fn pkce_challenge(verifier: &str) -> String {
    b64url(&Sha256::digest(verifier.as_bytes()))
}

pub(crate) fn query_param(url: &url::Url, key: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

/// Accepts a single `/callback?...` request on a bound loopback listener and forwards its
/// URL to `on_callback`. Times out after [`SIGN_IN_TIMEOUT`].
pub(crate) async fn serve_loopback<F, Fut>(listener: tokio::net::TcpListener, on_callback: F)
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = ()>,
{
    let deadline = tokio::time::sleep(SIGN_IN_TIMEOUT);
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => return,
            accepted = listener.accept() => {
                let Ok((mut stream, _)) = accepted else { continue };
                let mut buf = vec![0u8; 8192];
                let n = match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut buf)).await {
                    Ok(Ok(n)) => n,
                    _ => continue,
                };
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
                let is_callback = target.starts_with("/callback");
                let status = if is_callback { "200 OK" } else { "404 Not Found" };
                let body = if is_callback { CALLBACK_PAGE } else { "" };
                let resp = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
                if is_callback {
                    on_callback(format!("http://127.0.0.1{target}")).await;
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_matches_rfc7636_example() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }
}
