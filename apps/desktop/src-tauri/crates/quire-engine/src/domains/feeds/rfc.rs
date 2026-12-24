use crate::infra::net::on_site;
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

/// First RFC published with native xml2rfc PDF renderings hosted directly at `/rfc/rfc<N>.pdf`.
pub const FIRST_MODERN_RFC_PDF: u32 = 8650;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RfcUrlKind {
    Html,
    Info,
    DocHtml,
    Pdf,
    Doi,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RfcTarget {
    pub number: u32,
    pub kind: RfcUrlKind,
}

impl RfcTarget {
    pub fn doi(&self) -> String {
        format!("10.17487/rfc{}", self.number)
    }

    pub fn doi_url(&self) -> String {
        format!("https://doi.org/{}", self.doi())
    }

    pub fn html_url(&self) -> String {
        format!("https://www.rfc-editor.org/rfc/rfc{}.html", self.number)
    }

    pub fn info_url(&self) -> String {
        format!("https://www.rfc-editor.org/info/rfc{}/", self.number)
    }

    pub fn datatracker_url(&self) -> String {
        format!("https://datatracker.ietf.org/doc/html/rfc{}", self.number)
    }

    pub fn pdf_url(&self) -> Option<String> {
        if self.number >= FIRST_MODERN_RFC_PDF {
            Some(format!("https://www.rfc-editor.org/rfc/rfc{}.pdf", self.number))
        } else {
            None
        }
    }
}

static RFC_EDITOR_HTML_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/rfc/rfc(\d+)\.html?$").unwrap());
static RFC_EDITOR_PDF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/rfc/rfc(\d+)\.pdf$").unwrap());
static RFC_EDITOR_INFO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/info/rfc(\d+)/?$").unwrap());
static DATATRACKER_HTML_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/doc/html/rfc(\d+)/?$").unwrap());
static TOOLS_HTML_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/html/rfc(\d+)/?$").unwrap());
static DOI_RFC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/10\.17487/rfc(\d+)/?$").unwrap());

pub fn parse_rfc_url(url: &Url) -> Option<RfcTarget> {
    let host = url.host_str()?;
    let path = url.path();

    if on_site(host, &["rfc-editor.org"]) {
        if let Some(caps) = RFC_EDITOR_HTML_RE.captures(path) {
            let number = caps.get(1)?.as_str().parse::<u32>().ok()?;
            return Some(RfcTarget {
                number,
                kind: RfcUrlKind::Html,
            });
        }
        if let Some(caps) = RFC_EDITOR_PDF_RE.captures(path) {
            let number = caps.get(1)?.as_str().parse::<u32>().ok()?;
            return Some(RfcTarget {
                number,
                kind: RfcUrlKind::Pdf,
            });
        }
        if let Some(caps) = RFC_EDITOR_INFO_RE.captures(path) {
            let number = caps.get(1)?.as_str().parse::<u32>().ok()?;
            return Some(RfcTarget {
                number,
                kind: RfcUrlKind::Info,
            });
        }
        return None;
    }

    if on_site(host, &["datatracker.ietf.org"]) {
        if let Some(caps) = DATATRACKER_HTML_RE.captures(path) {
            let number = caps.get(1)?.as_str().parse::<u32>().ok()?;
            return Some(RfcTarget {
                number,
                kind: RfcUrlKind::DocHtml,
            });
        }
        return None;
    }

    if on_site(host, &["tools.ietf.org"]) {
        if let Some(caps) = TOOLS_HTML_RE.captures(path) {
            let number = caps.get(1)?.as_str().parse::<u32>().ok()?;
            return Some(RfcTarget {
                number,
                kind: RfcUrlKind::DocHtml,
            });
        }
        return None;
    }

    if on_site(host, &["doi.org"]) {
        if let Some(caps) = DOI_RFC_RE.captures(path) {
            let number = caps.get(1)?.as_str().parse::<u32>().ok()?;
            return Some(RfcTarget {
                number,
                kind: RfcUrlKind::Doi,
            });
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_supported_rfc_urls_and_excludes_txt() {
        assert_eq!(
            parse_rfc_url(&Url::parse("https://www.rfc-editor.org/rfc/rfc9458.html").unwrap()),
            Some(RfcTarget {
                number: 9458,
                kind: RfcUrlKind::Html,
            })
        );
        assert_eq!(
            parse_rfc_url(&Url::parse("https://www.rfc-editor.org/info/rfc9110/").unwrap()),
            Some(RfcTarget {
                number: 9110,
                kind: RfcUrlKind::Info,
            })
        );
        assert_eq!(
            parse_rfc_url(&Url::parse("https://www.rfc-editor.org/rfc/rfc9562.pdf").unwrap()),
            Some(RfcTarget {
                number: 9562,
                kind: RfcUrlKind::Pdf,
            })
        );
        assert_eq!(
            parse_rfc_url(&Url::parse("https://datatracker.ietf.org/doc/html/rfc9458").unwrap()),
            Some(RfcTarget {
                number: 9458,
                kind: RfcUrlKind::DocHtml,
            })
        );
        assert_eq!(
            parse_rfc_url(&Url::parse("https://tools.ietf.org/html/rfc8446").unwrap()),
            Some(RfcTarget {
                number: 8446,
                kind: RfcUrlKind::DocHtml,
            })
        );
        assert_eq!(
            parse_rfc_url(&Url::parse("https://doi.org/10.17487/RFC9458").unwrap()),
            Some(RfcTarget {
                number: 9458,
                kind: RfcUrlKind::Doi,
            })
        );
        assert_eq!(
            parse_rfc_url(&Url::parse("https://www.rfc-editor.org/rfc/rfc2119.txt").unwrap()),
            None
        );
    }

    #[test]
    fn pdf_url_only_exists_from_8650() {
        let legacy = RfcTarget {
            number: 8649,
            kind: RfcUrlKind::Html,
        };
        assert_eq!(legacy.pdf_url(), None);

        let modern = RfcTarget {
            number: 8650,
            kind: RfcUrlKind::Html,
        };
        assert_eq!(
            modern.pdf_url().as_deref(),
            Some("https://www.rfc-editor.org/rfc/rfc8650.pdf")
        );
        assert_eq!(modern.doi(), "10.17487/rfc8650");
    }
}
