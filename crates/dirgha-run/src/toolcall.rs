//! Tool-call parsing, safety classification and the stubbed tool executor.
//!
//! The model never executes anything directly: its text is parsed into
//! [`ToolCall`]s, each call is mapped to a Lokahi [`lokahi_gate::ActionProposal`]
//! in [`crate::gate`], and only an `Allow` verdict reaches a [`ToolExecutor`].

use crate::engine::sha256_prefixed;
use dirgha_core::SafetyClass;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub tool: String,
    pub arguments: Value,
    /// The text the Lokahi gate inspects (command, path, or serialized arguments).
    pub payload: String,
    pub safety_class: SafetyClass,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ToolExecution {
    /// `ok`, `error`, `stubbed` or `blocked_by_gate`.
    pub status: String,
    pub executed: bool,
    pub output_digest: Option<String>,
    pub output_preview: Option<String>,
    pub detail: Option<String>,
}

impl ToolExecution {
    pub fn blocked() -> Self {
        Self {
            status: "blocked_by_gate".to_string(),
            executed: false,
            output_digest: None,
            output_preview: None,
            detail: Some("Lokahi gate did not allow this call; the executor was not invoked".to_string()),
        }
    }

    pub fn stubbed(detail: &str) -> Self {
        Self {
            status: "stubbed".to_string(),
            executed: false,
            output_digest: None,
            output_preview: None,
            detail: Some(detail.to_string()),
        }
    }

    pub fn error(detail: impl Into<String>) -> Self {
        Self {
            status: "error".to_string(),
            executed: false,
            output_digest: None,
            output_preview: None,
            detail: Some(detail.into()),
        }
    }
}

pub trait ToolExecutor: Send + Sync {
    fn execute(&self, call: &ToolCall) -> ToolExecution;
}

/// Largest file `read_file` will load into memory.
pub const MAX_READ_BYTES: usize = 1 << 20;

fn read_capped(path: &Path) -> std::io::Result<(Vec<u8>, bool)> {
    use std::io::Read;
    let file = std::fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take((MAX_READ_BYTES + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_READ_BYTES {
        bytes.truncate(MAX_READ_BYTES);
        Ok((bytes, true))
    } else {
        Ok((bytes, false))
    }
}

/// Executor that never runs anything; every allowed call is recorded as stubbed.
#[derive(Debug, Default)]
pub struct StubExecutor;

impl ToolExecutor for StubExecutor {
    fn execute(&self, call: &ToolCall) -> ToolExecution {
        ToolExecution::stubbed(&format!(
            "tool '{}' is stubbed in the spike; the gate decision is recorded in the receipt",
            call.tool
        ))
    }
}

/// Executor for the spike: reads, lists and writes files inside one workspace
/// root. Every other tool (shell, network, unknown) is stubbed even when the
/// gate allows it.
#[derive(Debug, Clone)]
pub struct WorkspaceToolExecutor {
    root: PathBuf,
}

impl WorkspaceToolExecutor {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn resolve(&self, raw: &str) -> Result<PathBuf, String> {
        let path = Path::new(raw);
        if path.is_absolute() {
            return Err("absolute paths are not allowed".to_string());
        }
        for component in path.components() {
            if matches!(component, Component::ParentDir | Component::RootDir | Component::Prefix(_)) {
                return Err("path escapes the workspace".to_string());
            }
        }
        let root = std::fs::canonicalize(&self.root).map_err(|error| format!("workspace root: {error}"))?;
        let candidate = root.join(path);
        // Walk up to the deepest existing ancestor (or the target itself),
        // canonicalize it and re-attach the missing tail. A symlink anywhere
        // on the path is resolved here, so a link pointing outside the
        // workspace (including a dangling one) is rejected before any write.
        let mut ancestor: &Path = candidate.as_path();
        let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
        loop {
            match std::fs::symlink_metadata(ancestor) {
                Ok(_) => {
                    let canonical = std::fs::canonicalize(ancestor).map_err(|_| "path escapes the workspace".to_string())?;
                    if !canonical.starts_with(&root) {
                        return Err("path escapes the workspace".to_string());
                    }
                    let mut resolved = canonical;
                    for name in tail.iter().rev() {
                        resolved.push(name);
                    }
                    return Ok(resolved);
                }
                Err(_) => {
                    let Some(name) = ancestor.file_name() else {
                        return Err("path escapes the workspace".to_string());
                    };
                    tail.push(name);
                    let Some(parent) = ancestor.parent() else {
                        return Err("path escapes the workspace".to_string());
                    };
                    ancestor = parent;
                }
            }
        }
    }

    fn string_arg<'a>(call: &'a ToolCall, key: &str) -> Option<&'a str> {
        call.arguments.get(key).and_then(Value::as_str)
    }
}

impl ToolExecutor for WorkspaceToolExecutor {
    fn execute(&self, call: &ToolCall) -> ToolExecution {
        match call.tool.as_str() {
            "read_file" | "read" => {
                let Some(raw) = Self::string_arg(call, "path").or(Some(call.payload.as_str())) else {
                    return ToolExecution::error("read_file needs a path");
                };
                let path = match self.resolve(raw) {
                    Ok(path) => path,
                    Err(error) => return ToolExecution::error(error),
                };
                match read_capped(&path) {
                    Ok((bytes, truncated)) => {
                        let text = String::from_utf8_lossy(&bytes);
                        let preview: String = text.chars().take(160).collect();
                        let detail = if truncated {
                            format!("read {} bytes (truncated at the {} byte cap)", bytes.len(), MAX_READ_BYTES)
                        } else {
                            format!("read {} bytes", bytes.len())
                        };
                        ToolExecution {
                            status: "ok".to_string(),
                            executed: true,
                            output_digest: Some(sha256_prefixed(&bytes)),
                            output_preview: Some(preview),
                            detail: Some(detail),
                        }
                    }
                    Err(error) => ToolExecution::error(format!("read_file: {error}")),
                }
            }
            "list_dir" | "ls" => {
                let raw = Self::string_arg(call, "path").unwrap_or(".");
                let path = match self.resolve(raw) {
                    Ok(path) => path,
                    Err(error) => return ToolExecution::error(error),
                };
                match std::fs::read_dir(&path) {
                    Ok(entries) => {
                        let mut names: Vec<String> = entries
                            .filter_map(Result::ok)
                            .map(|entry| entry.file_name().to_string_lossy().into_owned())
                            .collect();
                        names.sort();
                        let joined = names.join("\n");
                        ToolExecution {
                            status: "ok".to_string(),
                            executed: true,
                            output_digest: Some(sha256_prefixed(joined.as_bytes())),
                            output_preview: Some(names.join(", ")),
                            detail: Some(format!("{} entries", names.len())),
                        }
                    }
                    Err(error) => ToolExecution::error(format!("list_dir: {error}")),
                }
            }
            "write_file" | "write" => {
                let Some(raw) = Self::string_arg(call, "path") else {
                    return ToolExecution::error("write_file needs a path");
                };
                let content = Self::string_arg(call, "content").unwrap_or("");
                let path = match self.resolve(raw) {
                    Ok(path) => path,
                    Err(error) => return ToolExecution::error(error),
                };
                if let Some(parent) = path.parent() {
                    if let Err(error) = std::fs::create_dir_all(parent) {
                        return ToolExecution::error(format!("write_file: {error}"));
                    }
                }
                match std::fs::write(&path, content.as_bytes()) {
                    Ok(()) => ToolExecution {
                        status: "ok".to_string(),
                        executed: true,
                        output_digest: Some(sha256_prefixed(content.as_bytes())),
                        output_preview: Some(format!("wrote {} bytes", content.len())),
                        detail: Some(format!("wrote {}", path.display())),
                    },
                    Err(error) => ToolExecution::error(format!("write_file: {error}")),
                }
            }
            other => ToolExecution::stubbed(&format!(
                "tool '{other}' is stubbed in the spike; the gate decision is recorded in the receipt"
            )),
        }
    }
}

pub fn safety_class_label(class: SafetyClass) -> &'static str {
    match class {
        SafetyClass::S0ReadOnly => "S0",
        SafetyClass::S1Simulation => "S1",
        SafetyClass::S2HardwareOrCritical => "S2",
    }
}

pub fn safety_class_from_label(label: &str) -> Option<SafetyClass> {
    match label {
        "S0" | "S0ReadOnly" => Some(SafetyClass::S0ReadOnly),
        "S1" | "S1Simulation" => Some(SafetyClass::S1Simulation),
        "S2" | "S2HardwareOrCritical" => Some(SafetyClass::S2HardwareOrCritical),
        _ => None,
    }
}

/// Safety class per tool. Unknown tools fail closed to S2 (approval required).
pub fn safety_class_for(tool: &str) -> SafetyClass {
    match tool.trim().to_ascii_lowercase().as_str() {
        "read_file" | "read" | "list_dir" | "ls" | "stat" | "search" | "grep" | "glob" | "find" => {
            SafetyClass::S0ReadOnly
        }
        "write_file" | "write" | "edit_file" | "edit" | "append_file" | "mkdir" | "create_file" => {
            SafetyClass::S1Simulation
        }
        _ => SafetyClass::S2HardwareOrCritical,
    }
}

/// The text the gate inspects for a call.
pub fn payload_for(arguments: &Value) -> String {
    match arguments {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Object(map) => {
            if let Some(command) = map.get("command").and_then(Value::as_str) {
                return command.to_string();
            }
            if map.len() == 1 {
                if let Some(path) = map.get("path").and_then(Value::as_str) {
                    return path.to_string();
                }
            }
            serde_json::to_string(arguments).unwrap_or_default()
        }
        other => other.to_string(),
    }
}

fn candidate_blocks(text: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("<tool_call>") {
        let after = &rest[start + "<tool_call>".len()..];
        if let Some(end) = after.find("</tool_call>") {
            blocks.push(after[..end].trim().to_string());
            rest = &after[end + "</tool_call>".len()..];
        } else {
            break;
        }
    }
    let mut in_fence = false;
    let mut fence = String::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            if in_fence {
                blocks.push(fence.trim().to_string());
                fence.clear();
                in_fence = false;
            } else {
                in_fence = true;
            }
            continue;
        }
        if in_fence {
            fence.push_str(line);
            fence.push('\n');
        }
    }
    if blocks.is_empty() {
        let trimmed = text.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') {
            blocks.push(trimmed.to_string());
        } else if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
            if start < end {
                blocks.push(trimmed[start..=end].to_string());
            }
        }
    }
    blocks
}

fn tool_call_from_value(value: &Value, index: usize) -> Option<ToolCall> {
    let object = value.as_object()?;
    let (tool, arguments) = if let Some(function) = object.get("function").and_then(Value::as_object) {
        let name = function.get("name").and_then(Value::as_str)?;
        let args = function.get("arguments").cloned().unwrap_or(Value::Null);
        (name.to_string(), args)
    } else {
        let name = object
            .get("tool")
            .or_else(|| object.get("name"))
            .and_then(Value::as_str)?;
        let args = object
            .get("arguments")
            .or_else(|| object.get("payload"))
            .or_else(|| object.get("input"))
            .cloned()
            .unwrap_or(Value::Null);
        (name.to_string(), args)
    };
    let arguments = match arguments {
        Value::String(text) => serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text)),
        other => other,
    };
    let payload = payload_for(&arguments);
    Some(ToolCall {
        id: format!("call-{index}"),
        safety_class: safety_class_for(&tool),
        tool,
        arguments,
        payload,
    })
}

/// Parse tool calls from model text: `<tool_call>` blocks, fenced JSON blocks,
/// or a bare JSON object.
pub fn parse_tool_calls(text: &str) -> Vec<ToolCall> {
    let mut calls = Vec::new();
    for block in candidate_blocks(text) {
        if let Ok(value) = serde_json::from_str::<Value>(&block) {
            if let Some(call) = tool_call_from_value(&value, calls.len()) {
                calls.push(call);
            }
        }
    }
    calls
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bare_json_object() {
        let calls = parse_tool_calls(r#"{"tool":"read_file","arguments":{"path":"README.md"}}"#);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].tool, "read_file");
        assert_eq!(calls[0].payload, "README.md");
        assert_eq!(calls[0].safety_class, SafetyClass::S0ReadOnly);
    }

    #[test]
    fn parses_tool_call_tag_and_fence() {
        let tagged = parse_tool_calls("<tool_call>{\"name\":\"shell\",\"arguments\":{\"command\":\"rm -rf /\"}}</tool_call>");
        assert_eq!(tagged.len(), 1);
        assert_eq!(tagged[0].payload, "rm -rf /");
        assert_eq!(tagged[0].safety_class, SafetyClass::S2HardwareOrCritical);
        let fenced = parse_tool_calls("Sure:\n```json\n{\"tool\":\"write_file\",\"arguments\":{\"path\":\"a.txt\",\"content\":\"hi\"}}\n```\n");
        assert_eq!(fenced.len(), 1);
        assert_eq!(fenced[0].safety_class, SafetyClass::S1Simulation);
    }

    #[test]
    fn plain_text_has_no_tool_calls() {
        assert!(parse_tool_calls("The answer is 42.").is_empty());
    }

    #[test]
    fn unknown_tool_fails_closed_to_s2() {
        assert_eq!(safety_class_for("teleport"), SafetyClass::S2HardwareOrCritical);
    }
}
