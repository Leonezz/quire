use quire_engine::normalizer::CompiledReact;
use regex::Regex;
use std::sync::LazyLock;

pub const TAILWIND_THEME: &str = include_str!("assets/tailwind-theme.css");
const ARTIFACT_CSS: &str = include_str!("assets/artifact.css");
pub(super) const BRIDGE_SCRIPT: &str = include_str!("assets/bridge.js");
const SHOW_ERROR_JS: &str = include_str!("assets/error-box.js");
const REACT_RUNNER_TEMPLATE: &str = include_str!("assets/react-runner.js");
const MERMAID_RUNNER_TEMPLATE: &str = include_str!("assets/mermaid-runner.js");

static SCRIPT_CLOSE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</(script)").unwrap());

pub fn artifact_style() -> String {
    ARTIFACT_CSS.to_string()
}

fn script_safe(code: &str) -> String {
    SCRIPT_CLOSE_RE
        .replace_all(code, "<\\/$1")
        .replace("<!--", "<\\!--")
}

fn runtime_scripts(files: &[&str]) -> String {
    files
        .iter()
        .map(|f| format!("<script src=\"quire-artifact://runtime/{f}.js\"></script>"))
        .collect::<Vec<_>>()
        .join("")
}

pub fn react_document_from_compiled(compiled: &CompiledReact) -> String {
    let mut script_list = vec!["tailwind"];
    for f in &compiled.files {
        script_list.push(f.as_str());
    }
    let runner = REACT_RUNNER_TEMPLATE
        .replacen("/*__SHOW_ERROR_JS__*/", SHOW_ERROR_JS, 1)
        .replacen("/*__COMPILED_CODE__*/", &script_safe(&compiled.code), 1);
    format!(
        "<!doctype html><html data-kind=\"react\"><head><style type=\"text/tailwindcss\">{TAILWIND_THEME}</style>{}</head><body><div id=\"root\"></div><script>{runner}</script></body></html>",
        runtime_scripts(&script_list)
    )
}

pub fn mermaid_document(source: &str) -> String {
    let encoded_source =
        script_safe(&serde_json::to_string(source).unwrap_or_else(|_| "\"\"".into()));
    let runner = MERMAID_RUNNER_TEMPLATE
        .replacen("/*__SHOW_ERROR_JS__*/", SHOW_ERROR_JS, 1)
        .replacen("/*__MERMAID_SOURCE__*/", &encoded_source, 1);
    format!(
        "<!doctype html><html data-kind=\"mermaid\"><head>{}<style>#root{{display:flex;justify-content:center;padding:12px 0 16px}}#root svg{{max-width:100%;height:auto}}</style></head><body><div id=\"root\"></div><script>{runner}</script></body></html>",
        runtime_scripts(&["mermaid"])
    )
}

pub(super) fn compile_error_document(err: &str) -> String {
    let msg = serde_json::to_string(err)
        .unwrap_or_else(|_| "\"Compile error\"".into())
        .replace('<', "\\u003c");
    format!(
        "<!doctype html><html><head></head><body><div id=\"root\"></div><script>document.getElementById(\"root\").textContent = {msg}; window.quire.reportError({msg});</script></body></html>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_react_and_mermaid_documents_safely() {
        let compiled = CompiledReact {
            code: "exports.default = () => '</script><!--';".into(),
            files: vec!["react".into(), "recharts".into()],
        };
        let react_doc = react_document_from_compiled(&compiled);
        assert!(react_doc.contains("quire-artifact://runtime/tailwind.js"));
        assert!(react_doc.contains("quire-artifact://runtime/recharts.js"));
        assert!(react_doc.contains("quireShowError"));
        assert!(!react_doc.contains("/*__COMPILED_CODE__*/"));
        assert!(react_doc.contains("<\\/script><\\!--"));

        let mermaid_doc = mermaid_document("graph TD; A-->B;");
        assert!(mermaid_doc.contains("quire-artifact://runtime/mermaid.js"));
        assert!(mermaid_doc.contains("\"graph TD; A-->B;\""));
        assert!(!mermaid_doc.contains("/*__MERMAID_SOURCE__*/"));
    }
}
