use crate::domains::agent::prompts::MATERIAL_ID_DESCRIPTION;
use crate::infra::ids::valid_hex_16;
use schemars::gen::{SchemaGenerator, SchemaSettings};
use schemars::schema::{
    ArrayValidation, InstanceType, NumberValidation, Schema, SchemaObject, SingleOrVec,
    StringValidation,
};
use schemars::JsonSchema;
use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize};
use std::borrow::Cow;
use std::fmt;
use std::ops::Deref;

/// 16-character lowercase hexadecimal material identifier.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct MaterialId(String);

impl MaterialId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }
}

impl Deref for MaterialId {
    type Target = str;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl fmt::Display for MaterialId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for MaterialId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        if !valid_hex_16(&s) {
            return Err(D::Error::custom(
                "must be a 16-character lowercase hex material id.",
            ));
        }
        Ok(Self(s))
    }
}

impl JsonSchema for MaterialId {
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        "MaterialId".into()
    }

    fn schema_id() -> Cow<'static, str> {
        Cow::Borrowed(concat!(module_path!(), "::MaterialId"))
    }

    fn json_schema(_gen: &mut SchemaGenerator) -> Schema {
        let mut obj = SchemaObject {
            instance_type: Some(SingleOrVec::Single(Box::new(InstanceType::String))),
            ..Default::default()
        };
        obj.string = Some(Box::new(StringValidation {
            pattern: Some("^[a-f0-9]{16}$".into()),
            ..Default::default()
        }));
        obj.metadata().description = Some(MATERIAL_ID_DESCRIPTION.trim().into());
        Schema::Object(obj)
    }
}

/// Character-bounded UTF-8 string. When `MIN >= 1`, rejects whitespace-only strings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct BoundedText<const MIN: usize, const MAX: usize>(String);

pub type NonEmptyText<const MAX: usize> = BoundedText<1, MAX>;

impl<const MIN: usize, const MAX: usize> BoundedText<MIN, MAX> {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }
}

impl<const MIN: usize, const MAX: usize> Deref for BoundedText<MIN, MAX> {
    type Target = str;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<const MIN: usize, const MAX: usize> fmt::Display for BoundedText<MIN, MAX> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de, const MIN: usize, const MAX: usize> Deserialize<'de> for BoundedText<MIN, MAX> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        if MIN >= 1 && s.trim().is_empty() {
            return Err(D::Error::custom("must be a non-empty string."));
        }
        let count = s.chars().count();
        if count < MIN {
            return Err(D::Error::custom(format!(
                "must be at least {MIN} characters."
            )));
        }
        if count > MAX {
            return Err(D::Error::custom(format!(
                "is longer than {MAX} characters."
            )));
        }
        Ok(Self(s))
    }
}

impl<const MIN: usize, const MAX: usize> JsonSchema for BoundedText<MIN, MAX> {
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        format!("BoundedText_{MIN}_{MAX}")
    }

    fn json_schema(_gen: &mut SchemaGenerator) -> Schema {
        let mut obj = SchemaObject {
            instance_type: Some(SingleOrVec::Single(Box::new(InstanceType::String))),
            ..Default::default()
        };
        obj.string = Some(Box::new(StringValidation {
            min_length: (MIN > 0).then_some(MIN as u32),
            max_length: Some(MAX as u32),
            ..Default::default()
        }));
        Schema::Object(obj)
    }
}

/// Range-bounded unsigned integer (`MIN..=MAX`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct BoundedUsize<const MIN: usize, const MAX: usize>(pub usize);

impl<'de, const MIN: usize, const MAX: usize> Deserialize<'de> for BoundedUsize<MIN, MAX> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let n = u64::deserialize(deserializer).map_err(|_| {
            D::Error::custom(format!("must be an integer between {MIN} and {MAX}."))
        })?;
        let val = usize::try_from(n).map_err(|_| {
            D::Error::custom(format!("must be an integer between {MIN} and {MAX}."))
        })?;
        if !(MIN..=MAX).contains(&val) {
            return Err(D::Error::custom(format!(
                "must be an integer between {MIN} and {MAX}."
            )));
        }
        Ok(Self(val))
    }
}

impl<const MIN: usize, const MAX: usize> JsonSchema for BoundedUsize<MIN, MAX> {
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        format!("BoundedUsize_{MIN}_{MAX}")
    }

    fn json_schema(_gen: &mut SchemaGenerator) -> Schema {
        let mut obj = SchemaObject {
            instance_type: Some(SingleOrVec::Single(Box::new(InstanceType::Integer))),
            ..Default::default()
        };
        obj.number = Some(Box::new(NumberValidation {
            minimum: Some(MIN as f64),
            maximum: Some(MAX as f64),
            ..Default::default()
        }));
        Schema::Object(obj)
    }
}

/// Non-negative character offset (`>= 0`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct Offset(pub usize);

impl<'de> Deserialize<'de> for Offset {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let n = u64::deserialize(deserializer)
            .map_err(|_| D::Error::custom("must be a non-negative integer."))?;
        let val = usize::try_from(n)
            .map_err(|_| D::Error::custom("must be a non-negative integer."))?;
        Ok(Self(val))
    }
}

impl JsonSchema for Offset {
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        "Offset".into()
    }

    fn json_schema(_gen: &mut SchemaGenerator) -> Schema {
        let mut obj = SchemaObject {
            instance_type: Some(SingleOrVec::Single(Box::new(InstanceType::Integer))),
            ..Default::default()
        };
        obj.number = Some(Box::new(NumberValidation {
            minimum: Some(0.0),
            ..Default::default()
        }));
        Schema::Object(obj)
    }
}

/// Bounded list of `MaterialId`s (`MIN..=MAX` items, `uniqueItems: true` in schema).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct SourceIds<const MIN: usize, const MAX: usize>(Vec<MaterialId>);

impl<const MIN: usize, const MAX: usize> SourceIds<MIN, MAX> {
    pub fn into_strings(self) -> Vec<String> {
        self.0.into_iter().map(MaterialId::into_inner).collect()
    }

    pub fn as_slice(&self) -> &[MaterialId] {
        &self.0
    }
}

impl<'de, const MIN: usize, const MAX: usize> Deserialize<'de> for SourceIds<MIN, MAX> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let items = Vec::<MaterialId>::deserialize(deserializer)
            .map_err(|_| D::Error::custom(format!("must be {MIN} to {MAX} material ids.")))?;
        if items.len() < MIN || items.len() > MAX {
            return Err(D::Error::custom(format!(
                "must be {MIN} to {MAX} material ids."
            )));
        }
        Ok(Self(items))
    }
}

impl<const MIN: usize, const MAX: usize> JsonSchema for SourceIds<MIN, MAX> {
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        format!("SourceIds_{MIN}_{MAX}")
    }

    fn json_schema(gen: &mut SchemaGenerator) -> Schema {
        let mut obj = SchemaObject {
            instance_type: Some(SingleOrVec::Single(Box::new(InstanceType::Array))),
            ..Default::default()
        };
        obj.array = Some(Box::new(ArrayValidation {
            items: Some(SingleOrVec::Single(Box::new(MaterialId::json_schema(gen)))),
            min_items: (MIN > 0).then_some(MIN as u32),
            max_items: Some(MAX as u32),
            unique_items: Some(true),
            ..Default::default()
        }));
        Schema::Object(obj)
    }
}

/// Supported agent artifact formats.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactKind {
    #[default]
    Markdown,
    Code,
    Html,
    Svg,
    React,
    Mermaid,
}

impl ArtifactKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Markdown => "markdown",
            Self::Code => "code",
            Self::Html => "html",
            Self::React => "react",
            Self::Mermaid => "mermaid",
            Self::Svg => "svg",
        }
    }
}

/// Extraction modes supported by `extraction_test_spec` and `extraction_commit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ExtractionMode {
    Recipe,
    Blocks,
    ScriptPayload,
    Markdown,
}

impl ExtractionMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Recipe => "recipe",
            Self::Blocks => "blocks",
            Self::ScriptPayload => "script_payload",
            Self::Markdown => "markdown",
        }
    }
}

/// Format of a `script_payload` string field (`"html"` or `"markdown"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum PayloadFormat {
    Html,
    Markdown,
}

impl PayloadFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Markdown => "markdown",
        }
    }
}

/// Bounded list of non-empty strings (`MIN..=MAX` items, each `1..=MAX_LEN` chars).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct BoundedStrings<const MIN: usize, const MAX: usize, const MAX_LEN: usize>(Vec<String>);

impl<const MIN: usize, const MAX: usize, const MAX_LEN: usize> BoundedStrings<MIN, MAX, MAX_LEN> {
    pub fn as_slice(&self) -> &[String] {
        &self.0
    }
}

impl<'de, const MIN: usize, const MAX: usize, const MAX_LEN: usize> Deserialize<'de>
    for BoundedStrings<MIN, MAX, MAX_LEN>
{
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let items = Vec::<String>::deserialize(deserializer)
            .map_err(|_| D::Error::custom(format!("must be an array of {MIN} to {MAX} strings.")))?;
        if items.len() < MIN || items.len() > MAX {
            return Err(D::Error::custom(format!(
                "must have between {MIN} and {MAX} entries."
            )));
        }
        let mut cleaned = Vec::with_capacity(items.len());
        for raw in items {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                return Err(D::Error::custom("array entries must be non-empty strings."));
            }
            if trimmed.chars().count() > MAX_LEN {
                return Err(D::Error::custom(format!(
                    "entry exceeds {MAX_LEN} characters."
                )));
            }
            cleaned.push(trimmed);
        }
        Ok(Self(cleaned))
    }
}

impl<const MIN: usize, const MAX: usize, const MAX_LEN: usize> JsonSchema
    for BoundedStrings<MIN, MAX, MAX_LEN>
{
    fn is_referenceable() -> bool {
        false
    }

    fn schema_name() -> String {
        format!("BoundedStrings_{MIN}_{MAX}_{MAX_LEN}")
    }

    fn json_schema(_gen: &mut SchemaGenerator) -> Schema {
        let mut item_obj = SchemaObject {
            instance_type: Some(SingleOrVec::Single(Box::new(InstanceType::String))),
            ..Default::default()
        };
        item_obj.string = Some(Box::new(StringValidation {
            min_length: Some(1),
            max_length: Some(MAX_LEN as u32),
            ..Default::default()
        }));

        let mut obj = SchemaObject {
            instance_type: Some(SingleOrVec::Single(Box::new(InstanceType::Array))),
            ..Default::default()
        };
        obj.array = Some(Box::new(ArrayValidation {
            items: Some(SingleOrVec::Single(Box::new(Schema::Object(item_obj)))),
            min_items: (MIN > 0).then_some(MIN as u32),
            max_items: Some(MAX as u32),
            ..Default::default()
        }));
        Schema::Object(obj)
    }
}

/// Generates a flat, reference-free JSON Schema suitable for OpenAI / Codex `dynamicTools`.
pub fn generate_tool_input_schema<T: JsonSchema>() -> serde_json::Value {
    let settings = SchemaSettings::draft07().with(|s| {
        s.meta_schema = None;
        s.inline_subschemas = true;
    });
    let mut gen = settings.into_generator();
    let root = gen.root_schema_for::<T>();
    let mut value = serde_json::to_value(&root.schema).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = value.as_object_mut() {
        obj.remove("title");
    }
    normalize_schema_node(&mut value);
    value
}

fn normalize_schema_node(node: &mut serde_json::Value) {
    let Some(obj) = node.as_object_mut() else {
        if let Some(arr) = node.as_array_mut() {
            for child in arr {
                normalize_schema_node(child);
            }
        }
        return;
    };

    obj.remove("title");

    // Flatten single-entry `allOf` emitted by schemars when field attributes/docs wrap a subschema.
    if let Some(all_of) = obj.get("allOf").and_then(|v| v.as_array()).cloned() {
        if all_of.len() == 1 {
            if let Some(inner) = all_of[0].as_object() {
                obj.remove("allOf");
                for (k, v) in inner {
                    obj.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
        }
    }

    // Strip non-standard integer `format` tags (e.g. `uint`, `uint64`) rejected by strict LLM schemas.
    if matches!(
        obj.get("format").and_then(|v| v.as_str()),
        Some("uint" | "uint8" | "uint16" | "uint32" | "uint64" | "int" | "int8" | "int16" | "int32" | "int64")
    ) {
        obj.remove("format");
    }

    // Simplify `anyOf: [{ ... }, { "type": "null" }]` generated for `Option<T>` when field is already optional.
    if let Some(props) = obj.get_mut("properties").and_then(|p| p.as_object_mut()) {
        for prop_schema in props.values_mut() {
            normalize_schema_node(prop_schema);
            strip_nullable_wrapper(prop_schema);
            normalize_schema_node(prop_schema);
        }
    }
    if let Some(items) = obj.get_mut("items") {
        normalize_schema_node(items);
    }
}

fn strip_nullable_wrapper(prop: &mut serde_json::Value) {
    let Some(obj) = prop.as_object_mut() else {
        return;
    };
    // Case 1: `{"type": ["integer", "null"], ...}` -> `{"type": "integer", ...}`
    if let Some(types) = obj.get("type").and_then(|t| t.as_array()).cloned() {
        let non_null: Vec<serde_json::Value> = types
            .into_iter()
            .filter(|t| t.as_str() != Some("null"))
            .collect();
        if non_null.len() == 1 {
            obj.insert("type".into(), non_null.into_iter().next().unwrap());
        }
    }
    // Case 2: `{"anyOf": [subschema, {"type": "null"}], "description": ...}` -> merge `subschema`
    if let Some(any_of) = obj.get("anyOf").and_then(|v| v.as_array()).cloned() {
        let non_null: Vec<&serde_json::Value> = any_of
            .iter()
            .filter(|item| item.get("type").and_then(|t| t.as_str()) != Some("null"))
            .collect();
        if any_of.len() == 2 && non_null.len() == 1 {
            if let Some(inner) = non_null[0].as_object() {
                obj.remove("anyOf");
                for (k, v) in inner {
                    obj.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
        }
    }
    // Remove `default: null` noise emitted for `#[serde(default)]` options
    if obj.get("default").is_some_and(serde_json::Value::is_null) {
        obj.remove("default");
    }
}
