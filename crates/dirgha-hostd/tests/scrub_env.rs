//! `dirgha-hostd scrub-env`: pure JSON transform from stdin to stdout.
//!
//! The subcommand is the CLI seam the sidecar/host can call to get the same
//! launcher scrub delta as `dirgha_core::exec_env`. These tests drive the
//! real binary: all seven shared parity-fixture cases must round-trip, and
//! malformed input must exit 2 with an error JSON object on stderr and
//! nothing on stdout (so callers apply either a complete delta or none).

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use std::process::{Command, Output, Stdio};

const PARITY_FIXTURE: &str = include_str!("../../../fixtures/exec-env/launcher-scrub-v1.json");
const SCHEMA: &str = "dirgha.exec-env/v1";

fn hostd_bin() -> &'static str {
    env!("CARGO_BIN_EXE_dirgha-hostd")
}

fn run_scrub(input: &str) -> Output {
    let mut child = Command::new(hostd_bin())
        .arg("scrub-env")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("dirgha-hostd failed to start");
    let mut stdin = child.stdin.take().expect("stdin must be piped");
    stdin
        .write_all(input.as_bytes())
        .expect("writing the scrub-env request must succeed");
    drop(stdin);
    child.wait_with_output().expect("waiting for dirgha-hostd must succeed")
}

#[test]
fn scrub_env_matches_every_fixture_case() {
    let fixture: Value =
        serde_json::from_str(PARITY_FIXTURE).expect("parity fixture must be valid JSON");
    assert_eq!(fixture["schema"].as_str(), Some(SCHEMA));
    let cases = fixture["cases"]
        .as_array()
        .expect("parity fixture must contain a cases array");
    assert_eq!(cases.len(), 7, "the parity corpus has seven cases");

    for case in cases {
        let name = case["name"].as_str().unwrap_or("<unnamed>");
        let request = json!({
            "schema": SCHEMA,
            "appdir": case["appdir"],
            "pathSeparator": case["pathSeparator"],
            "env": case["env"],
        });
        let output = run_scrub(&request.to_string());
        assert!(
            output.status.success(),
            "{name}: scrub-env failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            output.stderr.is_empty(),
            "{name}: unexpected stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let delta: Value =
            serde_json::from_slice(&output.stdout).expect("scrub-env must write a JSON delta");
        let object = delta
            .as_object()
            .unwrap_or_else(|| panic!("{name}: delta must be a JSON object"));
        assert_eq!(object.len(), 2, "{name}: delta carries only remove/set");
        assert_eq!(delta["remove"], case["expected"]["remove"], "{name}: remove differs");
        assert_eq!(delta["set"], case["expected"]["set"], "{name}: set differs");
    }
}

/// The shared fixture always passes an explicit `pathSeparator`, so the CLI's
/// default-separator branch (`None` -> the platform separator) is only pinned
/// here: for the same env, appdir and platform separator the binary must emit
/// exactly the shared library's delta. This keeps the CLI a pure transport of
/// `dirgha_core::scrub_launcher_env`, not a second rule set.
#[test]
fn scrub_env_cli_matches_the_shared_library_with_the_default_separator() {
    let separator = if cfg!(windows) { ';' } else { ':' };
    let appdir = "/tmp/app.AppDir";
    let sep = separator.to_string();
    let bundled = [
        format!("{appdir}/usr/bin"),
        format!("{appdir}/usr/local/bin"),
        "/usr/bin".to_string(),
    ]
    .join(&sep);

    let cases: Vec<(BTreeMap<String, String>, Option<&str>)> = vec![
        (BTreeMap::new(), None),
        (
            BTreeMap::from([
                ("PATH".to_string(), bundled),
                ("PYTHONHOME".to_string(), "/opt/python".to_string()),
                ("PYTHONPATH".to_string(), String::new()),
            ]),
            Some(appdir),
        ),
        (
            BTreeMap::from([(
                "PATH".to_string(),
                format!("/tmp/app.AppDir2/bin{sep}{appdir}/usr/bin"),
            )]),
            Some(appdir),
        ),
        (
            BTreeMap::from([
                ("PATH".to_string(), format!("{appdir}/bin")),
                (
                    "GSETTINGS_SCHEMA_DIR".to_string(),
                    format!("{appdir}/share/glib-2.0/schemas"),
                ),
                (
                    "GI_TYPELIB_PATH".to_string(),
                    "/usr/lib/girepository-1.0".to_string(),
                ),
            ]),
            Some(appdir),
        ),
    ];

    for (index, (env, appdir_option)) in cases.iter().enumerate() {
        let mut request = json!({ "env": env });
        if let Some(appdir) = appdir_option {
            request["appdir"] = json!(appdir);
        }
        let output = run_scrub(&request.to_string());
        assert!(
            output.status.success(),
            "case {index}: scrub-env failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            output.stderr.is_empty(),
            "case {index}: unexpected stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let actual: Value =
            serde_json::from_slice(&output.stdout).expect("scrub-env must write a JSON delta");
        let expected = dirgha_core::scrub_launcher_env(env, *appdir_option, separator);
        assert_eq!(
            actual,
            serde_json::to_value(&expected).expect("the library delta must serialise"),
            "case {index}: CLI delta differs from the shared library"
        );
    }
}

#[test]
fn scrub_env_accepts_optional_fields_and_defaults() {
    let output = run_scrub(r#"{"env":{}}"#);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let delta: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(delta, json!({"remove": [], "set": {}}));

    // Schema is optional, but when supplied it must be dirgha.exec-env/v1.
    let output = run_scrub(&json!({"schema": SCHEMA, "env": {"PYTHONHOME": "/x"}}).to_string());
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let delta: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(delta, json!({"remove": ["PYTHONHOME"], "set": {}}));
}

fn assert_rejected(input: &str, label: &str) {
    let output = run_scrub(input);
    assert_eq!(
        output.status.code(),
        Some(2),
        "{label}: malformed input must exit 2, stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stdout.is_empty(),
        "{label}: nothing may be written to stdout, got: {}",
        String::from_utf8_lossy(&output.stdout)
    );
    let error: Value = serde_json::from_slice(&output.stderr)
        .unwrap_or_else(|_| panic!("{label}: stderr must be error JSON"));
    assert_eq!(
        error["error"]["code"].as_str(),
        Some("INVALID_EXEC_ENV_REQUEST"),
        "{label}: unexpected error payload: {error}"
    );
    assert!(
        error["error"]["message"].as_str().is_some_and(|message| !message.is_empty()),
        "{label}: error must carry a message"
    );
}

#[test]
fn scrub_env_rejects_malformed_input_with_error_json() {
    assert_rejected("{not json", "invalid JSON");
    assert_rejected("", "empty stdin");
    assert_rejected(r#"{"appdir":"/tmp/x"}"#, "missing env");
    assert_rejected(r#"{"env":{"PATH":42}}"#, "non-string env value");
    assert_rejected(
        r#"{"schema":"dirgha.exec-env/v2","env":{}}"#,
        "wrong schema",
    );
    assert_rejected(
        r#"{"env":{},"pathSeparator":"|"}"#,
        "invalid pathSeparator",
    );
}
