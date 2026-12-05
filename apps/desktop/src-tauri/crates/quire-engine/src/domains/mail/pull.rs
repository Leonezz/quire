//! Paginated mail pull from the Quire server with per-device cursor advancement.

use super::ingest::{MailIngest, WireMessage};
use crate::domains::account::{AccountError, AccountService};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const PAGE: u32 = 20;
const MAX_PAGES: u32 = 20;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePage {
    messages: Vec<WireMessage>,
    next: Option<u64>,
    has_more: bool,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MailPullReport {
    pub skipped: bool,
    pub fetched: u32,
    pub added: u32,
    pub failed: u32,
}

/// Pulls every held message after this device's cursor and files it. A message that fails to
/// file is logged and skipped, so one bad message cannot stall the mailbox.
pub async fn pull(
    account: &Arc<AccountService>,
    ingest: &MailIngest<'_>,
) -> Result<MailPullReport, AccountError> {
    if !account.is_signed_in() {
        return Ok(MailPullReport {
            skipped: true,
            ..Default::default()
        });
    }
    let mut report = MailPullReport::default();
    let mut cursor = account.mail_cursor();
    for _ in 0..MAX_PAGES {
        let v = account
            .request(
                reqwest::Method::GET,
                &format!("/v1/mail?after={cursor}&limit={PAGE}"),
                None,
            )
            .await?;
        let page: WirePage = serde_json::from_value(v)
            .map_err(|e| AccountError::new("SERVER_ERROR", format!("Unexpected mail page: {e}")))?;
        for m in &page.messages {
            report.fetched += 1;
            match ingest.ingest(m).await {
                Ok(true) => report.added += 1,
                Ok(false) => {}
                Err(e) => {
                    report.failed += 1;
                    tracing::warn!(target: "quire::mail", id = %m.id, error = %e, "could not file message");
                }
            }
        }
        if let Some(next) = page.next {
            cursor = next;
            let _ = account.set_mail_cursor(next);
            let _ = account
                .request(
                    reqwest::Method::PUT,
                    "/v1/devices/self/cursor",
                    Some(&serde_json::json!({ "seq": next })),
                )
                .await;
        }
        if !page.has_more {
            break;
        }
    }
    Ok(report)
}
