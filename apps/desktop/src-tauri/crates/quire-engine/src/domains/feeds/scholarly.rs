use crate::infra::net::on_site;
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScholarlyTarget {
    IacrEprint {
        year: String,
        num: String,
        is_pdf: bool,
    },
    AclAnthology {
        id: String,
        is_pdf: bool,
    },
    XmppXep {
        number: String,
        is_pdf: bool,
    },
}

impl ScholarlyTarget {
    pub fn identity_key(&self) -> String {
        match self {
            Self::IacrEprint { year, num, .. } => format!("iacr:{year}/{num}"),
            Self::AclAnthology { id, .. } => format!("doi:10.18653/v1/{}", id.to_ascii_lowercase()),
            Self::XmppXep { number, .. } => format!("xep:{number}"),
        }
    }

    pub fn html_url(&self) -> String {
        match self {
            Self::IacrEprint { year, num, .. } => format!("https://eprint.iacr.org/{year}/{num}"),
            Self::AclAnthology { id, .. } => format!("https://aclanthology.org/{id}/"),
            Self::XmppXep { number, .. } => {
                format!("https://xmpp.org/extensions/xep-{number}.html")
            }
        }
    }

    pub fn pdf_url(&self) -> String {
        match self {
            Self::IacrEprint { year, num, .. } => {
                format!("https://eprint.iacr.org/{year}/{num}.pdf")
            }
            Self::AclAnthology { id, .. } => format!("https://aclanthology.org/{id}.pdf"),
            Self::XmppXep { number, .. } => {
                format!("https://xmpp.org/extensions/xep-{number}.pdf")
            }
        }
    }

    pub fn is_pdf(&self) -> bool {
        match self {
            Self::IacrEprint { is_pdf, .. }
            | Self::AclAnthology { is_pdf, .. }
            | Self::XmppXep { is_pdf, .. } => *is_pdf,
        }
    }

    pub fn default_kind(&self) -> &'static str {
        match self {
            Self::IacrEprint { .. } => "preprint",
            Self::AclAnthology { .. } => "conferencePaper",
            Self::XmppXep { .. } => "report",
        }
    }
}

static IACR_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/(\d{4})/(\d{1,6})(\.pdf)?/?$").unwrap());
static ACL_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^/(?:volumes/)?([A-Z]\d{2}-\d{3,4}|\d{4}\.[a-z0-9-]+\.\d+)(\.pdf)?/?$")
        .unwrap()
});
static XEP_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/extensions/xep-(\d{4})\.(html|pdf)$").unwrap());

pub fn parse_scholarly_url(url: &Url) -> Option<ScholarlyTarget> {
    let host = url.host_str()?;
    let path = url.path();

    if on_site(host, &["eprint.iacr.org"]) {
        let caps = IACR_PATH_RE.captures(path)?;
        return Some(ScholarlyTarget::IacrEprint {
            year: caps.get(1)?.as_str().to_string(),
            num: caps.get(2)?.as_str().to_string(),
            is_pdf: caps.get(3).is_some(),
        });
    }

    if on_site(host, &["aclanthology.org"]) {
        let caps = ACL_PATH_RE.captures(path)?;
        return Some(ScholarlyTarget::AclAnthology {
            id: caps.get(1)?.as_str().to_string(),
            is_pdf: caps.get(2).is_some(),
        });
    }

    if on_site(host, &["xmpp.org"]) {
        let caps = XEP_PATH_RE.captures(path)?;
        return Some(ScholarlyTarget::XmppXep {
            number: caps.get(1)?.as_str().to_string(),
            is_pdf: caps.get(2)?.as_str().eq_ignore_ascii_case("pdf"),
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_iacr_and_acl_urls() {
        let iacr = parse_scholarly_url(&Url::parse("https://eprint.iacr.org/2020/128").unwrap())
            .unwrap();
        assert_eq!(iacr.identity_key(), "iacr:2020/128");
        assert_eq!(iacr.html_url(), "https://eprint.iacr.org/2020/128");
        assert_eq!(iacr.pdf_url(), "https://eprint.iacr.org/2020/128.pdf");
        assert!(!iacr.is_pdf());
        assert_eq!(iacr.default_kind(), "preprint");

        let iacr_pdf =
            parse_scholarly_url(&Url::parse("https://eprint.iacr.org/2020/128.pdf").unwrap())
                .unwrap();
        assert!(iacr_pdf.is_pdf());

        let acl = parse_scholarly_url(&Url::parse("https://aclanthology.org/N19-1423/").unwrap())
            .unwrap();
        assert_eq!(acl.identity_key(), "doi:10.18653/v1/n19-1423");
        assert_eq!(acl.html_url(), "https://aclanthology.org/N19-1423/");
        assert_eq!(acl.pdf_url(), "https://aclanthology.org/N19-1423.pdf");
        assert_eq!(acl.default_kind(), "conferencePaper");

        let acl_modern =
            parse_scholarly_url(&Url::parse("https://aclanthology.org/2024.acl-long.1.pdf").unwrap())
                .unwrap();
        assert!(acl_modern.is_pdf());
        assert_eq!(acl_modern.identity_key(), "doi:10.18653/v1/2024.acl-long.1");

        assert!(parse_scholarly_url(&Url::parse("https://aclanthology.org/venues/naacl/").unwrap()).is_none());
        assert!(parse_scholarly_url(&Url::parse("https://aclanthology.org/people/foo/").unwrap()).is_none());

        let xep =
            parse_scholarly_url(&Url::parse("https://xmpp.org/extensions/xep-0384.html").unwrap())
                .unwrap();
        assert_eq!(xep.identity_key(), "xep:0384");
        assert_eq!(xep.html_url(), "https://xmpp.org/extensions/xep-0384.html");
        assert_eq!(xep.pdf_url(), "https://xmpp.org/extensions/xep-0384.pdf");
        assert!(!xep.is_pdf());
        assert_eq!(xep.default_kind(), "report");

        let xep_pdf =
            parse_scholarly_url(&Url::parse("https://xmpp.org/extensions/xep-0384.pdf").unwrap())
                .unwrap();
        assert!(xep_pdf.is_pdf());
        assert_eq!(xep_pdf.identity_key(), "xep:0384");
    }
}
