use std::collections::HashMap;

pub fn parse_scutil_proxy_output(output: &str) -> (Option<String>, Option<String>) {
    let mut kv: HashMap<&str, &str> = HashMap::new();
    for line in output.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            if !key.is_empty() && !val.starts_with('<') {
                kv.insert(key, val);
            }
        }
    }
    let http_proxy = if kv.get("HTTPEnable") == Some(&"1") {
        match (
            kv.get("HTTPProxy"),
            kv.get("HTTPPort").and_then(|p| p.parse::<u16>().ok()),
        ) {
            (Some(host), Some(port)) if !host.is_empty() && port > 0 => {
                Some(format!("http://{host}:{port}"))
            }
            _ => None,
        }
    } else {
        None
    };
    let https_proxy = if kv.get("HTTPSEnable") == Some(&"1") {
        match (
            kv.get("HTTPSProxy"),
            kv.get("HTTPSPort").and_then(|p| p.parse::<u16>().ok()),
        ) {
            (Some(host), Some(port)) if !host.is_empty() && port > 0 => {
                Some(format!("http://{host}:{port}"))
            }
            _ => None,
        }
    } else {
        None
    };
    (http_proxy, https_proxy)
}

pub fn apply_system_proxy(mut builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    let has_env_proxy = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ]
    .iter()
    .any(|k| std::env::var(k).is_ok_and(|v| !v.trim().is_empty()));
    if has_env_proxy {
        return builder;
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("/usr/sbin/scutil")
            .arg("--proxy")
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let (http_p, https_p) = parse_scutil_proxy_output(&text);
                static LOGGED_PROXY: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                if (http_p.is_some() || https_p.is_some())
                    && !LOGGED_PROXY.swap(true, std::sync::atomic::Ordering::Relaxed)
                {
                    tracing::info!(
                        http_proxy = ?http_p,
                        https_proxy = ?https_p,
                        "detected macOS system proxy via scutil"
                    );
                }
                let bypass = || reqwest::NoProxy::from_string("localhost,127.0.0.1,::1,.local");
                if let Some(ref p) = http_p {
                    if let Ok(proxy) = reqwest::Proxy::http(p) {
                        builder = builder.proxy(proxy.no_proxy(bypass()));
                    }
                }
                if let Some(ref p) = https_p {
                    if let Ok(proxy) = reqwest::Proxy::https(p) {
                        builder = builder.proxy(proxy.no_proxy(bypass()));
                    }
                }
            }
        }
    }
    builder
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_macos_scutil_proxy_dictionary() {
        let sample = "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}\n";
        let (http_p, https_p) = parse_scutil_proxy_output(sample);
        assert_eq!(http_p.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(https_p.as_deref(), Some("http://127.0.0.1:7890"));
    }
}
