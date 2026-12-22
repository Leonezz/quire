pub mod archive;
pub mod ingest;
mod normalize;
pub mod parse;
pub mod pull;
pub mod store;

pub use archive::{
    heal_email_item, read_archived_email_html, read_archived_email_text_for_material,
};
pub use ingest::{MailIngest, WireMessage, WireSender};
pub use parse::{
    find_best_web_version, find_web_version, find_web_version_in_text, parse_mail, sender_key_of,
    source_locator, ParsedMail, EMAIL_KIND,
};
pub use pull::{pull, MailPullReport};
pub use store::{MailMessageStore, NewMailMessage};
