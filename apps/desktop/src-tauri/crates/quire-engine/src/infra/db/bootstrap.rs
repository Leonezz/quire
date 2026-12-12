use super::schema::{material_meta, pragma_user_version};
use crate::error::{EngineError, EngineResult};
use diesel::connection::SimpleConnection;
use diesel::prelude::*;
use sea_query::{Alias, ColumnDef, Index, IndexOrder, SqliteQueryBuilder, Table};

pub const SCHEMA_VERSION: i32 = 8;

pub(super) fn read_schema_version(conn: &mut SqliteConnection) -> EngineResult<i32> {
    let version = pragma_user_version::table
        .select(pragma_user_version::user_version)
        .first::<i32>(conn)?;
    Ok(version)
}

pub(super) fn configure_file_connection(conn: &mut SqliteConnection) -> EngineResult<()> {
    conn.batch_execute("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
    Ok(())
}

pub(super) fn configure_memory_connection(conn: &mut SqliteConnection) -> EngineResult<()> {
    conn.batch_execute("PRAGMA foreign_keys = ON;")?;
    Ok(())
}

fn material_meta_ddl() -> String {
    Table::create()
        .table(Alias::new("material_meta"))
        .if_not_exists()
        .col(
            ColumnDef::new(Alias::new("material_id"))
                .text()
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(Alias::new("overrides")).text().not_null())
        .col(ColumnDef::new(Alias::new("updated_at")).text().not_null())
        .to_string(SqliteQueryBuilder)
}

fn build_schema_statements() -> Vec<String> {
    let mut stmts = Vec::new();

    // 1. sources
    stmts.push(
        Table::create()
            .table(Alias::new("sources"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(Alias::new("kind")).text().not_null())
            .col(
                ColumnDef::new(Alias::new("locator"))
                    .text()
                    .not_null()
                    .unique_key(),
            )
            .col(ColumnDef::new(Alias::new("title")).text().not_null())
            .col(ColumnDef::new(Alias::new("site_url")).text())
            .col(ColumnDef::new(Alias::new("added_at")).text().not_null())
            .col(
                ColumnDef::new(Alias::new("interval_minutes"))
                    .big_integer()
                    .not_null(),
            )
            .col(ColumnDef::new(Alias::new("last_sync_at")).text())
            .col(ColumnDef::new(Alias::new("last_success_at")).text())
            .col(ColumnDef::new(Alias::new("last_error")).text())
            .col(
                ColumnDef::new(Alias::new("failure_count"))
                    .big_integer()
                    .not_null()
                    .default(0),
            )
            .col(ColumnDef::new(Alias::new("paused_at")).text())
            .col(
                ColumnDef::new(Alias::new("config"))
                    .text()
                    .not_null()
                    .default("{}"),
            )
            .to_string(SqliteQueryBuilder),
    );

    // 2. items
    stmts.push(
        Table::create()
            .table(Alias::new("items"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(Alias::new("source_id")).text().not_null())
            .col(ColumnDef::new(Alias::new("source_title")).text().not_null())
            .col(ColumnDef::new(Alias::new("source_kind")).text().not_null())
            .col(ColumnDef::new(Alias::new("external_id")).text().not_null())
            .col(ColumnDef::new(Alias::new("title")).text().not_null())
            .col(ColumnDef::new(Alias::new("gist")).text().not_null())
            .col(ColumnDef::new(Alias::new("link")).text().not_null())
            .col(ColumnDef::new(Alias::new("published_at")).text().not_null())
            .col(ColumnDef::new(Alias::new("fetched_at")).text().not_null())
            .col(
                ColumnDef::new(Alias::new("reading_minutes"))
                    .big_integer()
                    .not_null(),
            )
            .col(ColumnDef::new(Alias::new("signals")).text().not_null())
            .col(
                ColumnDef::new(Alias::new("summary_only"))
                    .big_integer()
                    .not_null(),
            )
            .col(ColumnDef::new(Alias::new("state")).text().not_null())
            .col(ColumnDef::new(Alias::new("opened_at")).text())
            .col(ColumnDef::new(Alias::new("finished_at")).text())
            .col(ColumnDef::new(Alias::new("queued_at")).text())
            .col(ColumnDef::new(Alias::new("queue_position")).big_integer())
            .col(ColumnDef::new(Alias::new("dismissed_at")).text())
            .col(ColumnDef::new(Alias::new("material_id")).text())
            .col(ColumnDef::new(Alias::new("introduced_by")).text())
            .col(ColumnDef::new(Alias::new("content_reader_schema")).text())
            .col(ColumnDef::new(Alias::new("content_reader")).text())
            .col(ColumnDef::new(Alias::new("content_markdown")).text())
            .col(ColumnDef::new(Alias::new("content_plain")).text())
            .col(ColumnDef::new(Alias::new("kept_at")).text())
            .col(ColumnDef::new(Alias::new("meta")).text())
            .index(
                Index::create()
                    .unique()
                    .col(Alias::new("source_id"))
                    .col(Alias::new("external_id")),
            )
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("items_source_id")
            .table(Alias::new("items"))
            .col(Alias::new("source_id"))
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("items_state")
            .table(Alias::new("items"))
            .col(Alias::new("state"))
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("items_queue_position")
            .table(Alias::new("items"))
            .col(Alias::new("queue_position"))
            .to_string(SqliteQueryBuilder),
    );

    // 3. reading_events
    stmts.push(
        Table::create()
            .table(Alias::new("reading_events"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(Alias::new("kind")).text().not_null())
            .col(ColumnDef::new(Alias::new("ref")).text().not_null())
            .col(ColumnDef::new(Alias::new("at")).text().not_null())
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("reading_events_at")
            .table(Alias::new("reading_events"))
            .col(Alias::new("at"))
            .to_string(SqliteQueryBuilder),
    );

    // 4. material_meta
    stmts.push(material_meta_ddl());

    // 5. agent_sessions
    stmts.push(
        Table::create()
            .table(Alias::new("agent_sessions"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(Alias::new("title")).text().not_null())
            .col(ColumnDef::new(Alias::new("context")).text().not_null())
            .col(ColumnDef::new(Alias::new("thread_id")).text())
            .col(ColumnDef::new(Alias::new("created_at")).text().not_null())
            .col(ColumnDef::new(Alias::new("updated_at")).text().not_null())
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("agent_sessions_updated")
            .table(Alias::new("agent_sessions"))
            .col(Alias::new("updated_at"))
            .to_string(SqliteQueryBuilder),
    );

    // 6. agent_turns
    stmts.push(
        Table::create()
            .table(Alias::new("agent_turns"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(Alias::new("session_id")).text().not_null())
            .col(ColumnDef::new(Alias::new("role")).text().not_null())
            .col(ColumnDef::new(Alias::new("text")).text().not_null())
            .col(ColumnDef::new(Alias::new("task")).text())
            .col(ColumnDef::new(Alias::new("tools")).text())
            .col(ColumnDef::new(Alias::new("status")).text())
            .col(ColumnDef::new(Alias::new("at")).text().not_null())
            .col(ColumnDef::new(Alias::new("sources")).text())
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("agent_turns_session")
            .table(Alias::new("agent_turns"))
            .col(Alias::new("session_id"))
            .col(Alias::new("at"))
            .to_string(SqliteQueryBuilder),
    );

    // 7. media_states
    stmts.push(
        Table::create()
            .table(Alias::new("media_states"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("material_id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(
                ColumnDef::new(Alias::new("position_sec"))
                    .double()
                    .not_null()
                    .default(0.0),
            )
            .col(ColumnDef::new(Alias::new("duration_sec")).double())
            .col(
                ColumnDef::new(Alias::new("playback_speed"))
                    .double()
                    .not_null()
                    .default(1.0),
            )
            .col(ColumnDef::new(Alias::new("updated_at")).text().not_null())
            .to_string(SqliteQueryBuilder),
    );

    // 8. mail_messages
    stmts.push(
        Table::create()
            .table(Alias::new("mail_messages"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("server_id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(Alias::new("seq")).big_integer().not_null())
            .col(ColumnDef::new(Alias::new("source_id")).text().not_null())
            .col(ColumnDef::new(Alias::new("item_id")).text().not_null())
            .col(ColumnDef::new(Alias::new("message_id")).text())
            .col(ColumnDef::new(Alias::new("received_at")).text().not_null())
            .col(ColumnDef::new(Alias::new("raw_path")).text().not_null())
            .col(ColumnDef::new(Alias::new("auth")).text().not_null())
            .col(
                ColumnDef::new(Alias::new("flags"))
                    .text()
                    .not_null()
                    .default("[]"),
            )
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("mail_messages_item")
            .table(Alias::new("mail_messages"))
            .col(Alias::new("item_id"))
            .to_string(SqliteQueryBuilder),
    );

    // 9. learned_extraction_recipes
    stmts.push(
        Table::create()
            .table(Alias::new("learned_extraction_recipes"))
            .if_not_exists()
            .col(
                ColumnDef::new(Alias::new("id"))
                    .text()
                    .not_null()
                    .primary_key(),
            )
            .col(ColumnDef::new(Alias::new("scope_kind")).text().not_null())
            .col(ColumnDef::new(Alias::new("scope_key")).text().not_null())
            .col(ColumnDef::new(Alias::new("recipe_json")).text().not_null())
            .col(
                ColumnDef::new(Alias::new("status"))
                    .text()
                    .not_null()
                    .default("provisional"),
            )
            .col(
                ColumnDef::new(Alias::new("sample_count"))
                    .big_integer()
                    .not_null()
                    .default(1),
            )
            .col(
                ColumnDef::new(Alias::new("hit_count"))
                    .big_integer()
                    .not_null()
                    .default(1),
            )
            .col(
                ColumnDef::new(Alias::new("fail_count"))
                    .big_integer()
                    .not_null()
                    .default(0),
            )
            .col(ColumnDef::new(Alias::new("created_at")).text().not_null())
            .col(ColumnDef::new(Alias::new("updated_at")).text().not_null())
            .to_string(SqliteQueryBuilder),
    );
    stmts.push(
        Index::create()
            .if_not_exists()
            .name("idx_learned_recipes_scope")
            .table(Alias::new("learned_extraction_recipes"))
            .col(Alias::new("scope_kind"))
            .col(Alias::new("scope_key"))
            .col((Alias::new("updated_at"), IndexOrder::Desc))
            .to_string(SqliteQueryBuilder),
    );

    stmts
}

fn has_column(conn: &mut SqliteConnection, table: &str, column: &str) -> EngineResult<bool> {
    use diesel::sql_types::Text;

    #[derive(QueryableByName)]
    struct Column {
        #[diesel(sql_type = Text)]
        name: String,
    }
    let columns = diesel::sql_query("SELECT name FROM pragma_table_info(?)")
        .bind::<Text, _>(table)
        .load::<Column>(conn)?;
    Ok(columns.iter().any(|c| c.name == column))
}

// v2 and v3 stored typed fields. Convert them before replacing the old table in the
// same transaction as the schema stamp. An unreadable row must roll the migration back.
fn migrate_legacy_metadata(conn: &mut SqliteConnection) -> EngineResult<()> {
    diesel::table! {
        #[sql_name = "material_meta"]
        legacy (material_id) {
            material_id -> Text,
            title -> Nullable<Text>,
            byline -> Nullable<Text>,
            published_at -> Nullable<Text>,
            tags -> Text,
            note -> Nullable<Text>,
            updated_at -> Text,
        }
    }
    let rows = legacy::table.load::<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        String,
    )>(conn)?;
    let split = regex::Regex::new(r",|\band\b").expect("static byline expression");
    conn.batch_execute("DROP TABLE material_meta")?;
    conn.batch_execute(&material_meta_ddl())?;
    for (id, title, byline, date, tags, note, updated_at) in rows {
        let mut values = serde_json::Map::new();
        for (key, value) in [("title", title), ("date", date), ("note", note)] {
            if let Some(value) = value.filter(|s| !s.is_empty()) {
                values.insert(key.into(), value.into());
            }
        }
        let creators: Vec<_> = split
            .split(byline.as_deref().unwrap_or_default())
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(|name| serde_json::json!({ "role": "author", "name": name }))
            .collect();
        if !creators.is_empty() {
            values.insert("creators".into(), creators.into());
        }
        let tags: Vec<String> = serde_json::from_str(&tags)?;
        if !tags.is_empty() {
            values.insert("tags".into(), tags.into());
        }
        if !values.is_empty() {
            diesel::insert_into(material_meta::table)
                .values((
                    material_meta::material_id.eq(id),
                    material_meta::overrides.eq(serde_json::to_string(&values)?),
                    material_meta::updated_at.eq(updated_at),
                ))
                .execute(conn)?;
        }
    }
    Ok(())
}

pub(super) fn ensure_schema(conn: &mut SqliteConnection) -> EngineResult<()> {
    conn.transaction(|conn| {
        let version = read_schema_version(conn)?;
        if version > SCHEMA_VERSION {
            return Err(EngineError::unavailable(format!(
                "The library database is schema version {version}, newer than this build understands ({SCHEMA_VERSION}). Update Quire or restore an older database."
            )));
        }
        for ddl in build_schema_statements() {
            conn.batch_execute(&ddl)?;
        }

        // A previous bootstrap could stamp v8 without adding columns to older tables.
        // Inspect the actual schema on every open, including databases already at v8.
        for (table, def) in [
            ("items", ColumnDef::new(Alias::new("kept_at")).text()),
            ("agent_turns", ColumnDef::new(Alias::new("sources")).text()),
            ("items", ColumnDef::new(Alias::new("meta")).text()),
            ("sources", ColumnDef::new(Alias::new("config")).text().not_null().default("{}")),
            ("learned_extraction_recipes", ColumnDef::new(Alias::new("status")).text().not_null().default("provisional")),
            ("learned_extraction_recipes", ColumnDef::new(Alias::new("sample_count")).big_integer().not_null().default(1)),
        ] {
            if !has_column(conn, table, &def.get_column_name())? {
                let ddl = Table::alter()
                    .table(Alias::new(table))
                    .add_column(def)
                    .to_string(SqliteQueryBuilder);
                conn.batch_execute(&ddl)?;
            }
        }
        if !has_column(conn, "material_meta", "overrides")? {
            migrate_legacy_metadata(conn)?;
        }
        if version < SCHEMA_VERSION {
            conn.batch_execute(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
        }
        Ok(())
    })
}
