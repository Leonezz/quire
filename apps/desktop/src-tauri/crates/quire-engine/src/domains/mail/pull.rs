//! Paginated mail pull from the Quire server with per-device cursor advancement.

use super::ingest::{MailIngest, WireMessage};
use crate::domains::account::store::MailProgress;
use crate::domains::account::{AccountError, AccountService};
use crate::error::EngineResult;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const PAGE: u32 = 20;
const MAX_PAGES: u32 = 20;
const MAX_RETRIES_PER_PULL: usize = 5;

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

async fn fetch_page(
    account: &Arc<AccountService>,
    owner: &str,
    after: u64,
    limit: u32,
) -> Result<WirePage, AccountError> {
    let value = account
        .request(
            reqwest::Method::GET,
            &format!("/v1/mail?after={after}&limit={limit}"),
            None,
        )
        .await?;
    if account.status().user.as_ref().map(|u| u.id.as_str()) != Some(owner) {
        return Err(AccountError::new(
            "ACCOUNT_CHANGED",
            "Account changed during sync. Check mail again.",
        ));
    }
    let page: WirePage = serde_json::from_value(value)
        .map_err(|e| AccountError::new("SERVER_ERROR", format!("Unexpected mail page: {e}")))?;
    // The server can omit an expired body while advancing next over its sequence number.
    let valid = match page.next {
        Some(next) => next > after && page.messages.iter().all(|m| m.seq > after && m.seq <= next),
        None => !page.has_more && page.messages.is_empty(),
    };
    if !valid {
        return Err(AccountError::new(
            "SERVER_ERROR",
            "Invalid mail page cursor. Check mail again.",
        ));
    }
    Ok(page)
}

fn record_attempt(
    report: &mut MailPullReport,
    progress: &mut MailProgress,
    seq: u64,
    result: EngineResult<bool>,
) {
    report.fetched += 1;
    match result {
        Ok(true) => report.added += 1,
        Ok(false) => {} // Already filed, e.g. after a crash before saving progress.
        Err(error) => {
            progress.pending.push_back(seq);
            report.failed += 1;
            tracing::warn!(target: "quire::mail", seq, %error, "could not file message, will retry");
        }
    }
}

/// Scan forward independently of the confirmed cursor. A failed message stays in the
/// retry queue until it is filed or the server no longer holds it. Saving both positions
/// together makes an interrupted page safe to replay through the ingestion deduplicator.
pub async fn pull(
    account: &Arc<AccountService>,
    ingest: &MailIngest<'_>,
) -> Result<MailPullReport, AccountError> {
    let Some((owner, mut progress)) = account.mail_progress() else {
        return Ok(MailPullReport {
            skipped: true,
            ..Default::default()
        });
    };
    let mut report = MailPullReport::default();
    let confirmed_before = progress.confirmed();
    let retry_count = progress.pending.len().min(MAX_RETRIES_PER_PULL);
    for _ in 0..MAX_PAGES {
        let page = fetch_page(account, &owner, progress.scanned, PAGE).await?;
        let Some(next) = page.next else { break };
        for message in &page.messages {
            record_attempt(
                &mut report,
                &mut progress,
                message.seq,
                ingest.ingest(message).await,
            );
        }
        progress.scanned = next;
        account.save_mail_progress(&owner, &progress)?;
        if !page.has_more {
            break;
        }
    }

    // Bound retries and rotate failures to the back so a broken message cannot monopolize
    // a pull. Only retry messages from earlier pulls, never a fresh failure in this batch.
    for _ in 0..retry_count {
        let Some(seq) = progress.pending.pop_front() else {
            break;
        };
        let page = fetch_page(account, &owner, seq.saturating_sub(1), 1).await?;
        match page.messages.first().filter(|message| message.seq == seq) {
            Some(message) => record_attempt(
                &mut report,
                &mut progress,
                seq,
                ingest.ingest(message).await,
            ),
            None => {
                // A later message belongs to a different sequence and was handled by the scan.
                report.failed += 1;
                tracing::warn!(target: "quire::mail", seq, "message no longer held by the server");
            }
        }
    }
    if retry_count > 0 {
        account.save_mail_progress(&owner, &progress)?;
    }
    let confirmed = progress.confirmed();
    if confirmed > confirmed_before {
        // The local cursor is authoritative. The device endpoint only mirrors progress.
        if let Err(error) = account
            .request(
                reqwest::Method::PUT,
                "/v1/devices/self/cursor",
                Some(&serde_json::json!({ "seq": confirmed })),
            )
            .await
        {
            tracing::warn!(target: "quire::mail", code = %error.code, "could not mirror device cursor");
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::EngineError;

    #[test]
    fn failures_hold_the_confirmed_cursor_while_later_pages_and_retries_progress() {
        let mut report = MailPullReport::default();
        let mut progress = MailProgress {
            scanned: 10,
            pending: Default::default(),
        };
        record_attempt(&mut report, &mut progress, 11, Ok(true));
        record_attempt(
            &mut report,
            &mut progress,
            12,
            Err(EngineError::msg("offline")),
        );
        record_attempt(&mut report, &mut progress, 18, Ok(true));
        progress.scanned = 18;
        assert_eq!(progress.confirmed(), 11);
        record_attempt(
            &mut report,
            &mut progress,
            27,
            Err(EngineError::msg("invalid")),
        );
        record_attempt(&mut report, &mut progress, 30, Ok(true));
        progress.scanned = 30;
        assert_eq!((report.fetched, report.added, report.failed), (5, 3, 2));
        assert_eq!(progress.pending.pop_front(), Some(12));
        record_attempt(
            &mut report,
            &mut progress,
            12,
            Err(EngineError::msg("offline")),
        );
        assert_eq!(
            progress.confirmed(),
            11,
            "retry order must not affect the cursor"
        );
        assert_eq!(progress.pending.pop_front(), Some(27));
        record_attempt(&mut report, &mut progress, 27, Ok(false));
        assert_eq!(progress.confirmed(), 11);
        assert_eq!(progress.pending.pop_front(), Some(12));
        record_attempt(&mut report, &mut progress, 12, Ok(true));
        assert_eq!(progress.confirmed(), 30);
        assert_eq!(
            report.added, 4,
            "a duplicate is acknowledged without counting twice"
        );
    }
}
