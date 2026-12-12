diesel::table! {
    pragma_user_version (user_version) {
        user_version -> Integer,
    }
}

diesel::table! {
    sources (id) {
        id -> Text,
        kind -> Text,
        locator -> Text,
        title -> Text,
        site_url -> Nullable<Text>,
        added_at -> Text,
        interval_minutes -> BigInt,
        last_sync_at -> Nullable<Text>,
        last_success_at -> Nullable<Text>,
        last_error -> Nullable<Text>,
        failure_count -> BigInt,
        paused_at -> Nullable<Text>,
        config -> Text,
    }
}

diesel::table! {
    items (id) {
        id -> Text,
        source_id -> Text,
        source_title -> Text,
        source_kind -> Text,
        external_id -> Text,
        title -> Text,
        gist -> Text,
        link -> Text,
        published_at -> Text,
        fetched_at -> Text,
        reading_minutes -> BigInt,
        signals -> Text,
        summary_only -> BigInt,
        state -> Text,
        opened_at -> Nullable<Text>,
        finished_at -> Nullable<Text>,
        queued_at -> Nullable<Text>,
        queue_position -> Nullable<BigInt>,
        dismissed_at -> Nullable<Text>,
        material_id -> Nullable<Text>,
        introduced_by -> Nullable<Text>,
        content_reader_schema -> Nullable<Text>,
        content_reader -> Nullable<Text>,
        content_markdown -> Nullable<Text>,
        content_plain -> Nullable<Text>,
        kept_at -> Nullable<Text>,
        meta -> Nullable<Text>,
    }
}

diesel::table! {
    reading_events (id) {
        id -> Text,
        kind -> Text,
        #[sql_name = "ref"]
        ref_ -> Text,
        at -> Text,
    }
}

diesel::table! {
    material_meta (material_id) {
        material_id -> Text,
        overrides -> Text,
        updated_at -> Text,
    }
}

diesel::table! {
    agent_sessions (id) {
        id -> Text,
        title -> Text,
        context -> Text,
        thread_id -> Nullable<Text>,
        created_at -> Text,
        updated_at -> Text,
    }
}

diesel::table! {
    agent_turns (id) {
        id -> Text,
        session_id -> Text,
        role -> Text,
        text -> Text,
        task -> Nullable<Text>,
        tools -> Nullable<Text>,
        status -> Nullable<Text>,
        at -> Text,
        sources -> Nullable<Text>,
    }
}

diesel::table! {
    media_states (material_id) {
        material_id -> Text,
        position_sec -> Double,
        duration_sec -> Nullable<Double>,
        playback_speed -> Double,
        updated_at -> Text,
    }
}

diesel::table! {
    mail_messages (server_id) {
        server_id -> Text,
        seq -> BigInt,
        source_id -> Text,
        item_id -> Text,
        message_id -> Nullable<Text>,
        received_at -> Text,
        raw_path -> Text,
        auth -> Text,
        flags -> Text,
    }
}

diesel::table! {
    learned_extraction_recipes (id) {
        id -> Text,
        scope_kind -> Text,
        scope_key -> Text,
        recipe_json -> Text,
        status -> Text,
        sample_count -> BigInt,
        hit_count -> BigInt,
        fail_count -> BigInt,
        created_at -> Text,
        updated_at -> Text,
    }
}

diesel::allow_tables_to_appear_in_same_query!(
    sources,
    items,
    reading_events,
    material_meta,
    agent_sessions,
    agent_turns,
    media_states,
    mail_messages,
    learned_extraction_recipes,
);

diesel::define_sql_function! {
    /// SQLite built-in `LOWER(text)` scalar function for case-insensitive typed filtering.
    fn lower(value: diesel::sql_types::Text) -> diesel::sql_types::Text;
}

diesel::define_sql_function! {
    /// Literal substring search. The caller lowercases the query once, before binding it.
    fn quire_contains(value: diesel::sql_types::Text, needle: diesel::sql_types::Text) -> diesel::sql_types::Bool;
}
