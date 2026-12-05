use super::render::{
    artifact_style, compile_error_document, mermaid_document, react_document_from_compiled,
    BRIDGE_SCRIPT,
};
use quire_engine::infra::ids::valid_hex_16;
use quire_engine::materials::MaterialStore;
use quire_engine::normalizer::Normalizer;
use regex::Regex;
use std::fs;
use std::path::Path;
use std::sync::LazyLock;
use tauri::http::{header, Response, StatusCode};
use url::Url;

pub const ARTIFACT_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' quire-artifact://runtime; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'";

pub const RUNTIME_FILES: &[&str] = &[
    "react", "quire", "recharts", "d3", "lucide", "lodash", "mermaid", "tailwind",
];

static HEAD_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<head(\s[^>]*)?>").unwrap());
static HTML_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<html(\s[^>]*)?>").unwrap());

pub fn artifact_page(source: &str, dark: bool) -> String {
    let scheme_str = if dark { "\"dark\"" } else { "\"light\"" };
    let head = format!(
        "<meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{ARTIFACT_CSP}\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><style>{}</style><script>document.documentElement.dataset.scheme={scheme_str}</script><script>{BRIDGE_SCRIPT}</script>",
        artifact_style()
    );
    if let Some(m) = HEAD_TAG_RE.find(source) {
        return format!("{}{head}{}", &source[..m.end()], &source[m.end()..]);
    }
    if let Some(m) = HTML_TAG_RE.find(source) {
        return format!(
            "{}<head>{head}</head>{}",
            &source[..m.end()],
            &source[m.end()..]
        );
    }
    format!("<!doctype html><html><head>{head}</head><body>{source}</body></html>")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactUrlTarget {
    pub id: String,
    pub dark: bool,
    pub version: Option<u32>,
}

pub fn parse_artifact_url(raw: &str) -> Option<ArtifactUrlTarget> {
    let parsed = Url::parse(raw).ok()?;
    let is_artifact = (parsed.scheme() == "quire-artifact" && parsed.host_str() == Some("artifact"))
        || ((parsed.scheme() == "http" || parsed.scheme() == "https")
            && parsed.host_str() == Some("quire-artifact.localhost")
            && parsed.path().starts_with("/artifact/"));
    if !is_artifact {
        return None;
    }
    let trimmed = parsed
        .path()
        .trim_start_matches("/artifact")
        .trim_matches('/');
    if !valid_hex_16(trimmed) {
        return None;
    }
    let mut dark = false;
    let mut version = None;
    for (k, v) in parsed.query_pairs() {
        if k == "scheme" && v == "dark" {
            dark = true;
        } else if k == "v" {
            if let Ok(n) = v.parse::<u32>() {
                if n >= 1 {
                    version = Some(n);
                }
            }
        }
    }
    Some(ArtifactUrlTarget {
        id: trimmed.to_string(),
        dark,
        version,
    })
}

pub fn parse_runtime_url(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw).ok()?;
    let path = if parsed.scheme() == "quire-artifact" && parsed.host_str() == Some("runtime") {
        parsed.path().trim_start_matches('/')
    } else if (parsed.scheme() == "http" || parsed.scheme() == "https")
        && parsed.host_str() == Some("quire-artifact.localhost")
    {
        parsed.path().strip_prefix("/runtime/")?
    } else {
        return None;
    };
    let name = path.strip_suffix(".js")?;
    if RUNTIME_FILES.contains(&name) {
        Some(name.to_string())
    } else {
        None
    }
}

pub async fn artifact_protocol_response(
    url: &str,
    store: &MaterialStore,
    normalizer: &dyn Normalizer,
    runtime_dirs: &[&Path],
) -> Response<Vec<u8>> {
    let not_found = || {
        Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header("x-content-type-options", "nosniff")
            .body(b"Not found".to_vec())
            .unwrap()
    };

    if let Some(runtime_name) = parse_runtime_url(url) {
        for dir in runtime_dirs {
            let candidate = dir.join(format!("{runtime_name}.js"));
            if let Ok(bytes) = fs::read(candidate) {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/javascript; charset=utf-8")
                    .header(header::CACHE_CONTROL, "max-age=86400")
                    .header("x-content-type-options", "nosniff")
                    .body(bytes)
                    .unwrap();
            }
        }
        return not_found();
    }

    let Some(target) = parse_artifact_url(url) else {
        return not_found();
    };
    let Ok(Some((_, info, source, _))) = store.artifact_at(&target.id, target.version) else {
        return not_found();
    };
    if !matches!(info.artifact_type.as_str(), "html" | "react" | "mermaid") {
        return not_found();
    }

    let doc = match info.artifact_type.as_str() {
        "mermaid" => mermaid_document(&source),
        "react" => match normalizer.compile_react(&source).await {
            Ok(compiled) => react_document_from_compiled(&compiled),
            Err(err) => compile_error_document(&err.to_string()),
        },
        _ => source,
    };

    let page = artifact_page(&doc, target.dark);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, ARTIFACT_CSP)
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .body(page.into_bytes())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_artifact_and_runtime_urls_and_wraps_csp() {
        assert_eq!(
            parse_artifact_url("quire-artifact://artifact/0123456789abcdef?v=2&scheme=dark"),
            Some(ArtifactUrlTarget {
                id: "0123456789abcdef".into(),
                dark: true,
                version: Some(2),
            })
        );
        assert_eq!(
            parse_artifact_url("http://quire-artifact.localhost/artifact/0123456789abcdef"),
            Some(ArtifactUrlTarget {
                id: "0123456789abcdef".into(),
                dark: false,
                version: None,
            })
        );
        assert_eq!(
            parse_runtime_url("quire-artifact://runtime/recharts.js").as_deref(),
            Some("recharts")
        );
        assert_eq!(parse_runtime_url("quire-artifact://runtime/evil.js"), None);

        let wrapped = artifact_page("<div>Hello</div>", true);
        assert!(wrapped.contains(ARTIFACT_CSP));
        assert!(wrapped.contains("dataset.scheme=\"dark\""));
        assert!(wrapped.contains("<div>Hello</div>"));
    }
}
