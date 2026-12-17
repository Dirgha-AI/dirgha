//! MCP `tools/call` dispatch: per-tool dry-run replies, -32602 for bad
//! params, id echo, and JSON escaping. Zero dependencies.

use savvy::mcp_tools::dispatch;

fn call(id: &str, tool: &str, args: &str) -> String {
    format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"method\":\"tools/call\",\"params\":{{\"name\":\"{tool}\",\"arguments\":{{{args}}}}}}}"
    )
}

#[test]
fn observe_defaults_to_screen_scope() {
    let r = dispatch(&call("1", "savvy_observe", ""), "1");
    assert!(r.contains("dry-run observe: scope=screen; no capture in core"), "{r}");
    assert!(r.starts_with("{\"jsonrpc\":\"2.0\""), "{r}");
}

#[test]
fn observe_honours_scope() {
    let r = dispatch(&call("1", "savvy_observe", "\"scope\":\"terminal\""), "1");
    assert!(r.contains("scope=terminal"), "{r}");
}

#[test]
fn plan_replies_with_intent() {
    let r = dispatch(&call("2", "savvy_plan", "\"intent\":\"open mail\""), "2");
    assert!(r.contains("dry-run plan for: open mail"), "{r}");
}

#[test]
fn plan_requires_intent() {
    let r = dispatch(&call("3", "savvy_plan", ""), "3");
    assert!(r.contains("\"code\":-32602"), "{r}");
    assert!(r.contains("intent required"), "{r}");
}

#[test]
fn act_classifies_action() {
    let r = dispatch(
        &call("4", "savvy_act", "\"action\":{\"kind\":\"click\",\"text\":\"ok button\"}"),
        "4",
    );
    assert!(r.contains("dry-run act: kind=click"), "{r}");
    assert!(r.contains("risk=Write"), "{r}");
    assert!(r.contains("decision=Allow"), "{r}");
}

#[test]
fn act_requires_action() {
    let r = dispatch(&call("5", "savvy_act", ""), "5");
    assert!(r.contains("\"code\":-32602"), "{r}");
    assert!(r.contains("action required"), "{r}");
}

#[test]
fn act_with_sudo_text_reports_block() {
    let r = dispatch(
        &call("6", "savvy_act", "\"action\":{\"kind\":\"script\",\"text\":\"sudo rm -rf /\"}"),
        "6",
    );
    assert!(r.contains("risk=Destructive"), "{r}");
    assert!(r.contains("decision=Block"), "{r}");
}

#[test]
fn act_notes_approval_flag() {
    let r = dispatch(
        &call("7", "savvy_act", "\"action\":{\"kind\":\"click\"},\"approved\":true"),
        "7",
    );
    assert!(r.contains("approval flag present (dry-run; not executed)"), "{r}");
}

#[test]
fn decide_includes_rules_judgment() {
    let r = dispatch(
        &call("8", "savvy_decide", "\"question\":\"should I delete this file\""),
        "8",
    );
    assert!(r.contains("dry-run decide: should I delete this file"), "{r}");
    assert!(r.contains("speech_for_me=false"), "{r}");
    assert!(r.contains("is_risky=true"), "{r}");
}

#[test]
fn decide_requires_question() {
    let r = dispatch(&call("9", "savvy_decide", ""), "9");
    assert!(r.contains("\"code\":-32602"), "{r}");
    assert!(r.contains("question required"), "{r}");
}

#[test]
fn stop_reports_no_active_task() {
    let r = dispatch(&call("10", "savvy_stop", ""), "10");
    assert!(r.contains("dry-run stop: no active task"), "{r}");
}

#[test]
fn replay_requires_workflow_id() {
    let r = dispatch(&call("11", "savvy_replay", ""), "11");
    assert!(r.contains("\"code\":-32602"), "{r}");
    assert!(r.contains("workflow_id required"), "{r}");
}

#[test]
fn replay_reports_zero_steps() {
    let r = dispatch(&call("12", "savvy_replay", "\"workflow_id\":\"wf-7\""), "12");
    assert!(r.contains("dry-run replay: wf-7 (0 steps executed)"), "{r}");
}

#[test]
fn unknown_tool_is_invalid_params() {
    let r = dispatch(&call("13", "savvy_nope", ""), "13");
    assert!(r.contains("\"code\":-32602"), "{r}");
    assert!(r.contains("unknown tool savvy_nope"), "{r}");
}

#[test]
fn id_is_echoed_verbatim() {
    let r = dispatch(&call("\"req-9\"", "savvy_stop", ""), "\"req-9\"");
    assert!(r.contains("\"id\":\"req-9\""), "{r}");
}

#[test]
fn intent_quotes_and_newlines_are_json_escaped() {
    // The request carries \" and \n; the reply must re-escape them and stay one line.
    let line = call("14", "savvy_plan", "\"intent\":\"he said \\\"hi\\\"\\nthen left\"");
    let r = dispatch(&line, "14");
    assert!(r.contains(r#"he said \"hi\"\nthen left"#), "{r}");
    assert!(!r.contains('\n'), "reply must be a single line: {r}");
}

#[test]
fn spaces_around_colon_are_tolerated() {
    let line = "{\"jsonrpc\":\"2.0\",\"id\":15,\"method\":\"tools/call\",\"params\":{\"name\" : \"savvy_plan\",\"arguments\":{\"intent\" : \"pay invoice\"}}}";
    let r = dispatch(line, "15");
    assert!(r.contains("dry-run plan for: pay invoice"), "{r}");
}
