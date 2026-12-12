use crate::error::EngineResult;
use crate::infra::db::schema::mail_messages;
use crate::infra::db::Db;
use diesel::prelude::*;

#[derive(Insertable)]
#[diesel(table_name = mail_messages)]
pub struct NewMailMessage<'a> {
    pub server_id: &'a str,
    pub seq: i64,
    pub source_id: &'a str,
    pub item_id: &'a str,
    pub message_id: Option<&'a str>,
    pub received_at: &'a str,
    pub raw_path: &'a str,
    pub auth: &'a str,
    pub flags: &'a str,
}

pub struct MailMessageStore;

impl MailMessageStore {
    pub fn exists_on(db: &Db, server_id: &str) -> EngineResult<bool> {
        db.with_conn(|conn| {
            let found = mail_messages::table
                .find(server_id)
                .select(mail_messages::server_id)
                .first::<String>(conn)
                .optional()?;
            Ok(found.is_some())
        })
    }

    pub fn latest_raw_path_for_item_on(db: &Db, item_id: &str) -> EngineResult<Option<String>> {
        db.with_conn(|conn| {
            let path = mail_messages::table
                .filter(mail_messages::item_id.eq(item_id))
                .order(mail_messages::seq.desc())
                .select(mail_messages::raw_path)
                .first::<String>(conn)
                .optional()?;
            Ok(path)
        })
    }

    pub fn insert_on(conn: &mut SqliteConnection, msg: &NewMailMessage<'_>) -> EngineResult<()> {
        diesel::insert_into(mail_messages::table)
            .values(msg)
            .on_conflict(mail_messages::server_id)
            .do_nothing()
            .execute(conn)?;
        Ok(())
    }
}
