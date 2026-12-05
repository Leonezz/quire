use super::context::TurnExecutionContext;
use super::types::generate_tool_input_schema;
use crate::domains::agent::codex::{DynamicTool, ToolProgress};
use crate::domains::agent::model::AgentToolRow;
use crate::domains::agent::prompts::render_shared_prompt;
use crate::ports::BoxFuture;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::marker::PhantomData;

/// Controls per-turn duplicate read suppression in `TurnExecutionContext::check_guard`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadGuard {
    /// Side-effecting or write tool; never deduplicated by argument hash.
    None,
    /// Idempotent read keyed by canonicalized JSON argument pairs.
    ExactArgs,
    /// Paginated idempotent read; normalizes omitted `offset` to `0`.
    PagedArgs,
}

impl ReadGuard {
    pub fn key_for(self, tool_name: &str, raw_args: &serde_json::Value) -> Option<String> {
        if self == Self::None {
            return None;
        }
        let obj = raw_args.as_object()?;
        let mut cloned = obj.clone();
        if self == Self::PagedArgs && !cloned.contains_key("offset") {
            cloned.insert("offset".into(), serde_json::json!(0));
        }
        let mut keys: Vec<&String> = cloned.keys().collect();
        keys.sort();
        let pairs: Vec<(&String, &serde_json::Value)> =
            keys.into_iter().map(|k| (k, &cloned[k])).collect();
        Some(format!(
            "{tool_name} {}",
            serde_json::to_string(&pairs).unwrap_or_default()
        ))
    }
}

/// Successful payload and human-readable UI progress summary returned by an `AgentTool`.
pub struct ToolOutput {
    pub data: serde_json::Value,
    pub summary: String,
}

impl ToolOutput {
    pub fn new(data: serde_json::Value, summary: impl Into<String>) -> Self {
        Self {
            data,
            summary: summary.into(),
        }
    }
}

/// Structured tool execution failure distinguishing invalid caller arguments from runtime errors.
#[derive(Debug, Clone)]
pub struct ToolExecError {
    pub is_invalid_args: bool,
    pub message: String,
}

impl ToolExecError {
    pub fn invalid_args(msg: impl Into<String>) -> Self {
        Self {
            is_invalid_args: true,
            message: msg.into(),
        }
    }

    pub fn runtime(msg: impl ToString) -> Self {
        Self {
            is_invalid_args: false,
            message: msg.to_string(),
        }
    }
}

/// Declarative contract for a strongly-typed agent tool.
pub trait AgentTool: Send + Sync + 'static {
    const NAME: &'static str;
    const PROMPT: &'static str;
    const READ_GUARD: ReadGuard = ReadGuard::None;
    type Args: DeserializeOwned + JsonSchema + Send + 'static;

    fn execute<'a>(
        ctx: &'a TurnExecutionContext,
        cache: &'a mut Option<(String, String)>,
        args: Self::Args,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>>;
}

pub(crate) trait ErasedTool: Send + Sync {
    fn name(&self) -> &'static str;
    fn read_guard(&self) -> ReadGuard;
    fn definition(&self) -> DynamicTool;
    fn call<'a>(
        &'a self,
        ctx: &'a TurnExecutionContext,
        cache: &'a mut Option<(String, String)>,
        raw_args: serde_json::Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>>;
}

struct TypedToolAdapter<T: AgentTool>(PhantomData<T>);

impl<T: AgentTool> TypedToolAdapter<T> {
    const fn new() -> Self {
        Self(PhantomData)
    }
}

impl<T: AgentTool> ErasedTool for TypedToolAdapter<T> {
    fn name(&self) -> &'static str {
        T::NAME
    }

    fn read_guard(&self) -> ReadGuard {
        T::READ_GUARD
    }

    fn definition(&self) -> DynamicTool {
        DynamicTool {
            name: T::NAME.into(),
            description: render_shared_prompt(T::PROMPT),
            input_schema: generate_tool_input_schema::<T::Args>(),
        }
    }

    fn call<'a>(
        &'a self,
        ctx: &'a TurnExecutionContext,
        cache: &'a mut Option<(String, String)>,
        raw_args: serde_json::Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolExecError>> {
        if !raw_args.is_object() {
            return Box::pin(std::future::ready(Err(ToolExecError::invalid_args(
                "Arguments must be a JSON object.",
            ))));
        }
        let parsed = match serde_json::from_value::<T::Args>(raw_args) {
            Ok(args) => args,
            Err(err) => {
                return Box::pin(std::future::ready(Err(ToolExecError::invalid_args(
                    err.to_string(),
                ))));
            }
        };
        T::execute(ctx, cache, parsed)
    }
}

/// Ordered collection + O(1) dispatch table of `AgentTool` implementations.
pub struct ToolRegistry {
    ordered: Vec<Box<dyn ErasedTool>>,
    by_name: HashMap<&'static str, usize>,
}

impl ToolRegistry {
    pub(crate) fn from_erased(ordered: Vec<Box<dyn ErasedTool>>) -> Self {
        let mut by_name = HashMap::with_capacity(ordered.len());
        for (idx, tool) in ordered.iter().enumerate() {
            let prev = by_name.insert(tool.name(), idx);
            debug_assert!(prev.is_none(), "Duplicate agent tool registered: {}", tool.name());
        }
        Self { ordered, by_name }
    }

    pub fn definitions(&self) -> Vec<DynamicTool> {
        self.ordered.iter().map(|t| t.definition()).collect()
    }

    pub fn read_guard_key(&self, tool_name: &str, raw_args: &serde_json::Value) -> Option<String> {
        let idx = *self.by_name.get(tool_name)?;
        self.ordered[idx].read_guard().key_for(tool_name, raw_args)
    }

    pub async fn dispatch(
        &self,
        ctx: &TurnExecutionContext,
        cache: &mut Option<(String, String)>,
        tool_name: &str,
        raw_args: serde_json::Value,
    ) -> Result<ToolOutput, ToolExecError> {
        let Some(&idx) = self.by_name.get(tool_name) else {
            return Err(ToolExecError::runtime(format!("Unknown tool {tool_name}.")));
        };
        self.ordered[idx].call(ctx, cache, raw_args).await
    }

    pub(crate) fn register_entry<T: AgentTool>() -> Box<dyn ErasedTool> {
        Box::new(TypedToolAdapter::<T>::new())
    }
}

macro_rules! register_agent_tools {
    ($($tool:ty),+ $(,)?) => {
        $crate::domains::agent::tools::registry::ToolRegistry::from_erased(vec![
            $(
                $crate::domains::agent::tools::registry::ToolRegistry::register_entry::<$tool>(),
            )+
        ])
    };
}

pub(crate) use register_agent_tools;

/// Folds consecutive identical settled tool progress items for the UI timeline.
pub fn apply_tool_progress(rows: &[AgentToolRow], progress: &ToolProgress) -> Vec<AgentToolRow> {
    if progress.status == "running" {
        let mut next = rows.to_vec();
        next.push(AgentToolRow {
            name: progress.tool.clone(),
            status: "running".into(),
            summary: None,
            count: None,
        });
        return next;
    }
    let settled = AgentToolRow {
        name: progress.tool.clone(),
        status: progress.status.clone(),
        summary: progress.summary.clone(),
        count: None,
    };
    let running_idx = rows
        .iter()
        .rposition(|r| r.name == progress.tool && r.status == "running");
    let search_end = running_idx.unwrap_or(rows.len());
    let before_idx = rows[..search_end].iter().rposition(|r| r.status != "running");
    if let Some(bi) = before_idx {
        let b = &rows[bi];
        let same = b.name == settled.name
            && b.status == settled.status
            && b.summary.as_deref().unwrap_or("") == settled.summary.as_deref().unwrap_or("");
        let only_running_between = running_idx
            .is_none_or(|ri| rows[bi + 1..ri].iter().all(|r| r.status == "running"));
        if same && only_running_between {
            let mut folded = settled;
            folded.count = Some(b.count.unwrap_or(1) + 1);
            return rows
                .iter()
                .enumerate()
                .filter_map(|(i, r)| {
                    if i == bi {
                        Some(folded.clone())
                    } else if Some(i) == running_idx {
                        None
                    } else {
                        Some(r.clone())
                    }
                })
                .collect();
        }
    }
    if let Some(ri) = running_idx {
        let mut next = rows.to_vec();
        next[ri] = settled;
        next
    } else {
        let mut next = rows.to_vec();
        next.push(settled);
        next
    }
}
