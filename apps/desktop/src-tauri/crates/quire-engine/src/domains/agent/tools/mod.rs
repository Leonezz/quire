pub mod context;
pub mod defs;
pub mod registry;
pub mod types;

pub(crate) use context::TurnExecutionContext;
pub use context::{CALL_LIMIT, CALL_STOP, REPEAT_LIMIT, REPEAT_STOP};
pub use defs::{agent_tools, AGENT_TOOLS};
pub use registry::{apply_tool_progress, AgentTool, ReadGuard, ToolExecError, ToolOutput, ToolRegistry};
pub use types::{ArtifactKind, BoundedText, BoundedUsize, MaterialId, NonEmptyText, Offset, SourceIds};

#[cfg(test)]
mod tests {
    use super::defs::artifacts::{ArtifactUpdateArgs, ArtifactWriteArgs};
    use super::defs::library::{LibraryRecentArgs, LibrarySearchArgs};
    use super::defs::materials::MaterialReadArgs;
    use super::*;
    use crate::domains::materials::{ARTIFACT_TYPES, MAX_ARTIFACT_SOURCE};

    fn assert_no_refs_or_null_unions(node: &serde_json::Value, path: &str) {
        match node {
            serde_json::Value::Object(map) => {
                assert!(
                    !map.contains_key("$ref") && !map.contains_key("definitions"),
                    "unexpected $ref or definitions at {path}: {node}"
                );
                assert!(
                    !map.contains_key("anyOf") && !map.contains_key("allOf"),
                    "unflattened combinator at {path}: {node}"
                );
                if let Some(fmt) = map.get("format").and_then(|v| v.as_str()) {
                    assert!(
                        !fmt.starts_with("uint") && !fmt.starts_with("int"),
                        "unexpected integer format {fmt} at {path}"
                    );
                }
                for (k, v) in map {
                    assert_no_refs_or_null_unions(v, &format!("{path}.{k}"));
                }
            }
            serde_json::Value::Array(arr) => {
                for (i, v) in arr.iter().enumerate() {
                    assert_no_refs_or_null_unions(v, &format!("{path}[{i}]"));
                }
            }
            _ => {}
        }
    }

    #[test]
    fn generates_strict_flat_schemas_for_all_fifteen_tools() {
        let tools = agent_tools();
        let names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "library_search",
                "library_recent",
                "material_read",
                "material_annotations",
                "inbox_list",
                "library_import",
                "material_source",
                "artifact_write",
                "artifact_update",
                "artifact_rewrite",
                "transcript_read_raw",
                "transcript_save_refined",
                "extraction_inspect_capture",
                "extraction_test_spec",
                "extraction_commit",
            ]
        );

        for t in &tools {
            assert!(!t.description.is_empty(), "{} missing description", t.name);
            assert_eq!(t.input_schema["type"], "object", "{} root type", t.name);
            assert_eq!(
                t.input_schema["additionalProperties"], false,
                "{} must deny unknown fields",
                t.name
            );
            assert!(
                t.input_schema.get("$schema").is_none() && t.input_schema.get("title").is_none(),
                "{} must omit $schema and root title",
                t.name
            );
            assert_no_refs_or_null_unions(&t.input_schema, &t.name);
        }

        let write_schema = &tools
            .iter()
            .find(|t| t.name == "artifact_write")
            .unwrap()
            .input_schema;
        assert_eq!(
            write_schema["required"],
            serde_json::json!(["content", "sources", "title"])
        );
        assert_eq!(
            write_schema["properties"]["type"]["enum"],
            serde_json::json!(ARTIFACT_TYPES)
        );
        assert_eq!(
            write_schema["properties"]["content"]["maxLength"],
            serde_json::json!(MAX_ARTIFACT_SOURCE)
        );
        assert_eq!(
            write_schema["properties"]["sources"]["items"]["pattern"],
            serde_json::json!("^[a-f0-9]{16}$")
        );
        assert_eq!(
            write_schema["properties"]["sources"]["minItems"],
            serde_json::json!(1)
        );
        assert_eq!(
            write_schema["properties"]["sources"]["uniqueItems"],
            serde_json::json!(true)
        );
    }

    #[test]
    fn validates_typed_arguments_aliases_and_unknown_fields() {
        // Unknown fields rejected by `deny_unknown_fields`
        let bad_extra = serde_json::from_value::<LibrarySearchArgs>(
            serde_json::json!({ "query": "rust", "extra": true }),
        );
        assert!(bad_extra.is_err());

        // Whitespace-only NonEmptyText rejected
        let blank_query =
            serde_json::from_value::<LibrarySearchArgs>(serde_json::json!({ "query": "   " }));
        assert!(blank_query.is_err());

        // BoundedUsize enforces 1..=100
        assert!(
            serde_json::from_value::<LibraryRecentArgs>(serde_json::json!({ "limit": 0 })).is_err()
        );
        assert!(
            serde_json::from_value::<LibraryRecentArgs>(serde_json::json!({ "limit": 101 }))
                .is_err()
        );
        let ok_recent =
            serde_json::from_value::<LibraryRecentArgs>(serde_json::json!({})).unwrap();
        assert_eq!(ok_recent.limit, None);

        // MaterialId enforces 16 lowercase hex chars
        assert!(
            serde_json::from_value::<MaterialReadArgs>(serde_json::json!({ "id": "not-hex" }))
                .is_err()
        );
        let ok_read = serde_json::from_value::<MaterialReadArgs>(
            serde_json::json!({ "id": "0123456789abcdef" }),
        )
        .unwrap();
        assert_eq!(ok_read.id.as_str(), "0123456789abcdef");
        assert_eq!(ok_read.offset, None);

        // artifact_write accepts `markdown` alias for `content` and defaults `type` when omitted
        let ok_write = serde_json::from_value::<ArtifactWriteArgs>(serde_json::json!({
            "title": "Synthesis",
            "markdown": "Lead paragraph.",
            "sources": ["0123456789abcdef"]
        }))
        .unwrap();
        assert_eq!(ok_write.content.as_str(), "Lead paragraph.");
        assert_eq!(ok_write.kind.unwrap_or_default(), ArtifactKind::Markdown);

        // artifact_update allows empty `new_str` (deletion) while requiring non-empty `old_str`
        let ok_update = serde_json::from_value::<ArtifactUpdateArgs>(serde_json::json!({
            "id": "0123456789abcdef",
            "old_str": "remove me",
            "new_str": ""
        }))
        .unwrap();
        assert_eq!(ok_update.new_str.as_str(), "");
    }

    #[test]
    fn normalizes_paged_read_guard_keys_and_skips_mutation_tools() {
        let k1 = AGENT_TOOLS.read_guard_key(
            "material_read",
            &serde_json::json!({ "id": "0123456789abcdef" }),
        );
        let k2 = AGENT_TOOLS.read_guard_key(
            "material_read",
            &serde_json::json!({ "offset": 0, "id": "0123456789abcdef" }),
        );
        assert_eq!(k1, k2);
        assert!(k1.is_some());

        assert!(AGENT_TOOLS
            .read_guard_key(
                "artifact_write",
                &serde_json::json!({ "title": "T", "content": "C", "sources": ["0123456789abcdef"] })
            )
            .is_none());
    }
}
