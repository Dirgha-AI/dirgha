//! Contract test for the shared launcher-scrub parity fixture.
//!
//! `fixtures/exec-env/launcher-scrub-v1.json` is the single corpus for
//! launcher/AppImage environment scrubbing: `app_server/env_scrub.py`,
//! `desktop/src-tauri/src/sidecar.rs` (`scrub_launcher_env_with`) and
//! `dirgha_core::exec_env` (`crates/dirgha-core/src/exec_env.rs`) all assert
//! against it.
//!
//! This file guards the fixture's `dirgha.exec-env/v1` shape so a bad edit
//! cannot silently weaken the other suites, and compares
//! `dirgha_core::exec_env::scrub_launcher_env`'s delta with each case's
//! `expected` (all cases, on every OS, because the pure function takes the
//! path separator as an argument). The Python and Tauri comparisons live
//! beside each implementation so `cargo test --workspace` stays cheap and
//! does not pull the desktop crate in.

use dirgha_core::{scrub_launcher_env, EXEC_ENV_SCHEMA};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// Relative to `crates/dirgha-core/tests/`, so it resolves to the repo root.
const PARITY_FIXTURE: &str = include_str!("../../../fixtures/exec-env/launcher-scrub-v1.json");

const SCHEMA: &str = EXEC_ENV_SCHEMA;
const INTERPRETER_VARS: [&str; 3] = ["PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP"];

fn fixture() -> Value {
    serde_json::from_str(PARITY_FIXTURE).expect("parity fixture must be valid JSON")
}

fn cases(fixture: &Value) -> &[Value] {
    fixture["cases"]
        .as_array()
        .expect("parity fixture must contain a cases array")
}

fn env_of<'a>(case: &'a Value) -> &'a Map<String, Value> {
    case["env"]
        .as_object()
        .unwrap_or_else(|| panic!("{}: env must be an object", case["name"]))
}

fn string_list(case: &Value, pointer: &str) -> Vec<String> {
    case.pointer(pointer)
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("{}: {pointer} must be an array", case["name"]))
        .iter()
        .map(|key| {
            key.as_str()
                .unwrap_or_else(|| panic!("{}: {pointer} entries must be strings", case["name"]))
                .to_owned()
        })
        .collect()
}

fn set_of<'a>(case: &'a Value) -> &'a Map<String, Value> {
    case.pointer("/expected/set")
        .and_then(Value::as_object)
        .unwrap_or_else(|| panic!("{}: expected.set must be an object", case["name"]))
}

#[test]
fn fixture_declares_the_agreed_schema() {
    let fixture = fixture();
    assert_eq!(fixture["schema"].as_str(), Some(SCHEMA));
    // A shape change must be a new schema tag, not a silent edit: the Python
    // and Tauri suites read the same tag.
    assert!(
        fixture["knownDivergences"].is_array(),
        "the fixture must keep naming the known cross-language divergences"
    );
}

#[test]
fn every_case_is_well_formed() {
    let fixture = fixture();
    let cases = cases(&fixture);
    // Rust conversion section 3 asks for the existing-test corpus: bundled
    // entries, all-bundled, no appdir, appdir boundary, squashfs-root,
    // empty entries, Windows separator.
    assert!(
        cases.len() >= 5,
        "parity fixture needs at least 5 cases, found {}",
        cases.len()
    );

    let mut names = Vec::new();
    let mut separators = Vec::new();
    for case in cases {
        let name = case["name"]
            .as_str()
            .unwrap_or_else(|| panic!("case without a name: {case}"));
        names.push(name.to_owned());

        let separator = case["pathSeparator"].as_str().unwrap_or_else(|| {
            panic!("{name}: pathSeparator must be a string");
        });
        assert!(
            separator == ":" || separator == ";",
            "{name}: pathSeparator must be ':' or ';', found {separator:?}"
        );
        separators.push(separator.to_owned());

        assert!(
            case["appdir"].is_string(),
            "{name}: appdir must be a string (empty when absent)"
        );

        let env = env_of(case);
        for (key, value) in env {
            assert!(
                value.is_string(),
                "{name}: env value for {key} must be a string"
            );
        }

        let remove = string_list(case, "/expected/remove");
        let mut sorted = remove.clone();
        sorted.sort();
        assert_eq!(remove, sorted, "{name}: expected.remove must be sorted");

        let updated = set_of(case);
        assert!(
            remove.iter().all(|key| !updated.contains_key(key)),
            "{name}: a key cannot be both removed and rewritten"
        );
        assert!(
            remove.iter().all(|key| env.contains_key(key)),
            "{name}: expected.remove names a key that is not in env"
        );
        assert!(
            updated.keys().all(|key| env.contains_key(key)),
            "{name}: expected.set names a key that is not in env"
        );
        for (key, value) in updated {
            assert!(
                value.is_string(),
                "{name}: expected.set value for {key} must be a string"
            );
        }

        // Interpreter variables are removed unconditionally, AppImage or not.
        for interpreter in INTERPRETER_VARS {
            if env.contains_key(interpreter) {
                assert!(
                    remove.iter().any(|key| key.as_str() == interpreter),
                    "{name}: {interpreter} is set but not removed"
                );
            }
        }
    }

    let unique = {
        let mut sorted = names.clone();
        sorted.sort();
        sorted.dedup();
        sorted.len()
    };
    assert_eq!(unique, names.len(), "case names must be unique: {names:?}");
    assert!(
        separators.iter().any(|separator| separator.as_str() == ":"),
        "the corpus must cover the POSIX ':' separator"
    );
    assert!(
        separators.iter().any(|separator| separator.as_str() == ";"),
        "the corpus must cover the Windows ';' separator"
    );
}

#[test]
fn boundary_case_pins_the_sibling_prefix_decision() {
    let fixture = fixture();
    let case = cases(&fixture)
        .iter()
        .find(|case| case["name"].as_str() == Some("appdir_boundary_sibling"))
        .expect("the appdir boundary case is the point of the parity corpus");

    // The expected value is the boundary-exact behaviour Rust already has and
    // that docs/architecture/RUST-CONVERSION.md section 3 adopts for Python:
    // a sibling that only shares a string prefix is a host path and is kept.
    let path = set_of(case)["PATH"]
        .as_str()
        .expect("boundary case must rewrite PATH");
    assert!(
        path.contains("/tmp/app.AppDir2/bin"),
        "a sibling of appdir must survive the scrub, got {path:?}"
    );
    assert!(
        !path.contains("/tmp/app.AppDir/bin"),
        "a child of appdir must be scrubbed, got {path:?}"
    );
}

#[test]
fn dirgha_core_scrub_matches_every_fixture_case() {
    let fixture = fixture();
    let cases = cases(&fixture);
    assert_eq!(cases.len(), 7, "the parity corpus has seven cases");

    for case in cases {
        let name = case["name"].as_str().unwrap_or("<unnamed>");
        let appdir = case["appdir"].as_str().unwrap_or_default();
        let separator = case["pathSeparator"]
            .as_str()
            .and_then(|value| value.chars().next())
            .unwrap_or(':');
        let env: BTreeMap<String, String> = env_of(case)
            .iter()
            .map(|(key, value)| {
                (
                    key.clone(),
                    value
                        .as_str()
                        .unwrap_or_else(|| panic!("{name}: env value for {key} must be a string"))
                        .to_owned(),
                )
            })
            .collect();
        let expected_remove = string_list(case, "/expected/remove");
        let expected_set: BTreeMap<String, String> = set_of(case)
            .iter()
            .map(|(key, value)| {
                (
                    key.clone(),
                    value
                        .as_str()
                        .unwrap_or_else(|| panic!("{name}: set value for {key} must be a string"))
                        .to_owned(),
                )
            })
            .collect();

        let delta = scrub_launcher_env(
            &env,
            if appdir.is_empty() { None } else { Some(appdir) },
            separator,
        );
        assert_eq!(delta.remove, expected_remove, "{name}: removed keys differ");
        assert_eq!(delta.set, expected_set, "{name}: rewritten values differ");
    }
}
