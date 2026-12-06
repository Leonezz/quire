pub mod archive;
pub mod ingest;
mod normalize;
pub mod parse;
pub mod pull;
pub mod store;

pub use archive::{heal_email_item, read_archived_email_html};
pub use ingest::{MailIngest, WireMessage, WireSender};
pub use parse::{find_web_version, parse_mail, sender_key_of, source_locator, ParsedMail, EMAIL_KIND};
pub use pull::{pull, MailPullReport};
pub use store::{MailMessageStore, NewMailMessage};
