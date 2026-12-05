pub mod commands;
mod ingest;
mod parse;
mod pull;

pub use ingest::{heal_email_item, MailIngest, WireMessage, WireSender};
pub use parse::{find_web_version, parse_mail, sender_key_of, source_locator, ParsedMail, EMAIL_KIND};
pub use pull::{pull, MailPullReport};
