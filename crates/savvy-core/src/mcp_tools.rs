//! MCP `tools/call` dispatch for the stdio server (dry-run core).
//! Zero dependencies: the request line is scanned for string/bool
//! arguments instead of being fully parsed, and every reply is a single
//! JSON-RPC line. No tool executes an action here.

use crate::decider::RulesDecider;
use crate::gate::{classify, Action};

/// Dispatch one `tools/call` request line and return the full JSON-RPC
/// response line (no trailing newline). `id` is the raw JSON token from
/// the request, echoed verbatim.
pub fn dispatch(line: &str, id: &str) -> String {
    let name = arg_str(line, "name").unwrap_or_default();
    match name.as_str() {
        "savvy_observe" => {
            let scope = arg_str(line, "scope").unwrap_or_else(|| "screen".into());
            ok(id, &format!("dry-run observe: scope={scope}; no capture in core"))
        }
        "savvy_plan" => match arg_str(line, "intent") {
            Some(intent) => ok(id, &format!("dry-run plan for: {intent}")),
            None => err(id, "intent required"),
        },
        "savvy_act" => {
            if !line.contains("\"action\"") {
                return err(id, "action required");
            }
            // Best effort: pull kind/text out of the action object.
            let kind = arg_str(line, "kind").unwrap_or_else(|| "click".into());
            let text = arg_str(line, "text").unwrap_or_default();
            let (risk, decision, reason) = classify(&Action::new(&kind, &text));
            let mut msg =
                format!("dry-run act: kind={kind} risk={risk:?} decision={decision:?} ({reason})");
            if arg_bool(line, "approved") == Some(true) {
                msg.push_str("; approval flag present (dry-run; not executed)");
            }
            ok(id, &msg)
        }
        "savvy_decide" => match arg_str(line, "question") {
            Some(question) => {
                let decider = RulesDecider::default();
                let speech = decider.speech_for_me(&question, false);
                let risky = decider.is_risky(&Action::new("script", &question));
                ok(
                    id,
                    &format!(
                        "dry-run decide: {question}; speech_for_me={} is_risky={}",
                        speech.value, risky.value
                    ),
                )
            }
            None => err(id, "question required"),
        },
        "savvy_stop" => ok(id, "dry-run stop: no active task"),
        "savvy_replay" => match arg_str(line, "workflow_id") {
            Some(workflow) => ok(id, &format!("dry-run replay: {workflow} (0 steps executed)")),
            None => err(id, "workflow_id required"),
        },
        other => err(id, &format!("unknown tool {other}")),
    }
}

fn ok(id: &str, text: &str) -> String {
    format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{}\"}}]}}}}",
        escape(text)
    )
}

fn err(id: &str, message: &str) -> String {
    format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"error\":{{\"code\":-32602,\"message\":\"{}\"}}}}",
        escape(message)
    )
}

/// Minimal JSON string escape for the reply text.
pub fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// First value after `"key":` (spaces around the colon tolerated).
fn value_after<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{key}\"");
    let mut from = 0;
    while let Some(pos) = line[from..].find(&needle) {
        let after = from + pos + needle.len();
        let rest = line[after..].trim_start();
        if let Some(rest) = rest.strip_prefix(':') {
            return Some(rest.trim_start());
        }
        from = after;
    }
    None
}

/// Optional string argument by key, unescaped.
pub fn arg_str(line: &str, key: &str) -> Option<String> {
    let rest = value_after(line, key)?.strip_prefix('"')?;
    Some(read_json_string(rest))
}

/// Optional boolean argument by key.
pub fn arg_bool(line: &str, key: &str) -> Option<bool> {
    let rest = value_after(line, key)?;
    if rest.starts_with("true") {
        Some(true)
    } else if rest.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

/// Read one JSON string body (the opening quote is already consumed).
fn read_json_string(rest: &str) -> String {
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => break,
            '\\' => match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('b') => out.push('\u{8}'),
                Some('f') => out.push('\u{c}'),
                Some('u') => {
                    let hex: String = chars.by_ref().take(4).collect();
                    if let Ok(code) = u32::from_str_radix(&hex, 16) {
                        if let Some(c) = char::from_u32(code) {
                            out.push(c);
                        }
                    }
                }
                Some(other) => out.push(other),
                None => break,
            },
            other => out.push(other),
        }
    }
    out
}
