//! Named robot task specs and licence-checked model bundles.
//!
//! `dirgha_sim_reset` and `dirgha_sim_step` can name a task (`task`) and a model
//! bundle (`model_path`) instead of only a builtin model id. Resolving either
//! one is a filesystem check, not a physics call, so it happens here first: a
//! request is refused before the sidecar starts when
//!
//! - the task id is unknown or its spec is malformed (`task_not_found`,
//!   `task_spec_invalid`),
//! - the model bundle lies outside `data/robots/models/` (`model_path_not_allowed`),
//! - the bundle has no `LICENSE` (`model_licence_missing`) or no
//!   `provenance.json` (`model_provenance_missing`),
//! - the provenance record is malformed or a recorded SHA-256 no longer matches
//!   the file it covers (`model_provenance_invalid`).
//!
//! The rules mirror `plugins/robotics-physical-ai/robot_task.py`, which is the
//! loader the replay verb uses, so both paths refuse for the same named reasons.

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub const TASK_SCHEMA: &str = "dirgha.robot_task/v1";
pub const MODEL_SCHEMA: &str = "dirgha.robot_model/v1";

const LICENCE_FILE_NAMES: [&str; 4] = ["LICENSE", "LICENSE.txt", "LICENSE.md", "COPYING"];
const MODEL_FILE_NAMES: [&str; 3] = ["model.xml", "model.mjcf", "robot.xml"];
const MODEL_FILE_SUFFIXES: [&str; 2] = ["xml", "mjcf"];

/// One named replay: the dataset, the episode, the model and the trace it must reproduce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RobotTask {
    pub id: String,
    pub dataset: String,
    pub episode: u64,
    pub robot: String,
    pub model_path: Option<String>,
    pub expected_trace_hash: String,
    pub expected_trace_frames: u64,
}

/// A model that may be loaded: its XML, its licence text and the record behind it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelBundle {
    pub name: String,
    pub licence: String,
    pub source: String,
    pub imported_at: String,
    pub model_xml: PathBuf,
    pub licence_file: PathBuf,
    pub provenance_file: PathBuf,
    pub model_xml_sha256: String,
}

/// What a `dirgha_sim_reset` request resolved to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimTarget {
    pub robot: String,
    pub task: Option<RobotTask>,
    pub bundle: Option<ModelBundle>,
}

impl SimTarget {
    pub fn describe(&self) -> Value {
        serde_json::json!({
            "robot": self.robot,
            "task": self.task.as_ref().map(|task| serde_json::json!({
                "id": task.id,
                "dataset": task.dataset,
                "episode": task.episode,
                "expected_trace_hash": task.expected_trace_hash,
                "expected_trace_frames": task.expected_trace_frames,
            })),
            "model_bundle": self.bundle.as_ref().map(|bundle| serde_json::json!({
                "name": bundle.name,
                "licence": bundle.licence,
                "source": bundle.source,
                "imported_at": bundle.imported_at,
                "model_xml_sha256": bundle.model_xml_sha256,
            })),
        })
    }
}

fn refuse(reason: &str, detail: impl AsRef<str>) -> String {
    format!("{reason}: {}", detail.as_ref())
}

fn is_task_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    match bytes.next() {
        Some(first) if first.is_ascii_lowercase() => {}
        _ => return false,
    }
    value.len() <= 64
        && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn non_empty_string(object: &Map<String, Value>, key: &str, label: &str, reason: &str) -> Result<String, String> {
    match object.get(key).and_then(Value::as_str).map(str::trim) {
        Some(value) if !value.is_empty() => Ok(value.to_owned()),
        _ => Err(refuse(reason, format!("{label} must be a non-empty string"))),
    }
}

fn non_negative_integer(object: &Map<String, Value>, key: &str, label: &str, reason: &str) -> Result<u64, String> {
    match object.get(key) {
        Some(Value::Number(number)) => number
            .as_u64()
            .ok_or_else(|| refuse(reason, format!("{label} must be a non-negative integer"))),
        _ => Err(refuse(reason, format!("{label} must be a non-negative integer"))),
    }
}

fn check_keys(
    object: &Map<String, Value>,
    allowed: &[&str],
    required: &[&str],
    label: &str,
    reason: &str,
) -> Result<(), String> {
    let unknown: Vec<&str> = object
        .keys()
        .map(String::as_str)
        .filter(|key| !allowed.contains(key))
        .collect();
    if !unknown.is_empty() {
        return Err(refuse(reason, format!("{label} has unknown field(s): {}", unknown.join(", "))));
    }
    let missing: Vec<&str> = required
        .iter()
        .filter(|key| !object.contains_key(**key))
        .copied()
        .collect();
    if !missing.is_empty() {
        return Err(refuse(reason, format!("{label} is missing required field(s): {}", missing.join(", "))));
    }
    Ok(())
}

fn read_json_object(path: &Path, reason: &str) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|error| refuse(reason, format!("{}: {error}", path.display())))?;
    let value: Value =
        serde_json::from_str(&text).map_err(|error| refuse(reason, format!("{}: {error}", path.display())))?;
    if !value.is_object() {
        return Err(refuse(reason, format!("{}: expected a JSON object", path.display())));
    }
    Ok(value)
}

/// Read and validate `data/robots/tasks/<task_id>.json`.
pub fn load_task(workspace: &Path, task_id: &str) -> Result<RobotTask, String> {
    if !is_task_id(task_id) {
        return Err(refuse("task_spec_invalid", format!("task id {task_id:?} must match ^[a-z][a-z0-9_]{{0,63}}$")));
    }
    let tasks_dir = workspace.join("data").join("robots").join("tasks");
    let spec_path = tasks_dir.join(format!("{task_id}.json"));
    if !spec_path.is_file() {
        let mut available: Vec<String> = fs::read_dir(&tasks_dir)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .filter_map(|entry| {
                        let path = entry.path();
                        if path.extension().and_then(|value| value.to_str()) == Some("json") {
                            path.file_stem().and_then(|value| value.to_str()).map(str::to_owned)
                        } else {
                            None
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        available.sort();
        let hint = if available.is_empty() { "none".to_owned() } else { available.join(", ") };
        return Err(refuse(
            "task_not_found",
            format!("no task {task_id:?} in {} (available: {hint})", tasks_dir.display()),
        ));
    }

    let value = read_json_object(&spec_path, "task_spec_invalid")?;
    let spec = value.as_object().expect("checked by read_json_object");
    check_keys(
        spec,
        &[
            "schema",
            "id",
            "description",
            "dataset",
            "episode",
            "robot",
            "expected_trace",
            "acceptance",
        ],
        &["schema", "id", "description", "dataset", "episode", "robot", "expected_trace"],
        &spec_path.display().to_string(),
        "task_spec_invalid",
    )?;

    match spec.get("schema").and_then(Value::as_str) {
        Some(TASK_SCHEMA) => {}
        other => {
            return Err(refuse(
                "task_spec_invalid",
                format!("{}: schema must be {TASK_SCHEMA:?}, found {other:?}", spec_path.display()),
            ))
        }
    }
    let id = non_empty_string(spec, "id", "id", "task_spec_invalid")?;
    if id != task_id {
        return Err(refuse(
            "task_spec_invalid",
            format!("{}: id {id:?} does not match the file name", spec_path.display()),
        ));
    }
    non_empty_string(spec, "description", "description", "task_spec_invalid")?;
    let dataset = non_empty_string(spec, "dataset", "dataset", "task_spec_invalid")?;
    let episode = non_negative_integer(spec, "episode", "episode", "task_spec_invalid")?;

    let robot = spec
        .get("robot")
        .and_then(Value::as_object)
        .ok_or_else(|| refuse("task_spec_invalid", format!("{}: robot must be an object", spec_path.display())))?;
    check_keys(
        robot,
        &["model", "model_path"],
        &["model"],
        &format!("{}: robot", spec_path.display()),
        "task_spec_invalid",
    )?;
    let robot_model = non_empty_string(robot, "model", "robot.model", "task_spec_invalid")?;
    let model_path = match robot.get("model_path") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if !value.trim().is_empty() => Some(value.trim().to_owned()),
        Some(_) => {
            return Err(refuse(
                "task_spec_invalid",
                format!("{}: robot.model_path must be a non-empty string or null", spec_path.display()),
            ))
        }
    };

    let expected = spec.get("expected_trace").and_then(Value::as_object).ok_or_else(|| {
        refuse("task_spec_invalid", format!("{}: expected_trace must be an object", spec_path.display()))
    })?;
    check_keys(
        expected,
        &["algorithm", "encoding", "frames", "hash"],
        &["algorithm", "frames", "hash"],
        &format!("{}: expected_trace", spec_path.display()),
        "task_spec_invalid",
    )?;
    if expected.get("algorithm").and_then(Value::as_str) != Some("blake3") {
        return Err(refuse(
            "task_spec_invalid",
            format!("{}: expected_trace.algorithm must be 'blake3'", spec_path.display()),
        ));
    }
    let expected_trace_hash = non_empty_string(expected, "hash", "expected_trace.hash", "task_spec_invalid")?;
    if !is_hex64(&expected_trace_hash) {
        return Err(refuse(
            "task_spec_invalid",
            format!("{}: expected_trace.hash must be 64 lowercase hex characters", spec_path.display()),
        ));
    }
    let expected_trace_frames = non_negative_integer(expected, "frames", "expected_trace.frames", "task_spec_invalid")?;
    if expected_trace_frames == 0 {
        return Err(refuse(
            "task_spec_invalid",
            format!("{}: expected_trace.frames must be positive", spec_path.display()),
        ));
    }

    Ok(RobotTask {
        id,
        dataset,
        episode,
        robot: robot_model,
        model_path,
        expected_trace_hash,
        expected_trace_frames,
    })
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|error| refuse("model_provenance_invalid", format!("{}: {error}", path.display())))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    Ok(hex::encode(hasher.finalize()))
}

/// Load a model bundle, refusing one whose licence or provenance is not on record.
pub fn load_model_bundle(workspace: &Path, model_path: &str) -> Result<ModelBundle, String> {
    let relative = Path::new(model_path);
    if relative.components().any(|component| {
        matches!(
            component,
            std::path::Component::RootDir | std::path::Component::Prefix(_) | std::path::Component::ParentDir
        )
    }) {
        return Err(refuse("model_path_not_allowed", format!("{model_path:?} must be a relative path inside data/robots/models")));
    }
    let models_root = workspace.join("data").join("robots").join("models");
    let bundle_dir = workspace.join(relative);
    if !bundle_dir.starts_with(&models_root) {
        return Err(refuse("model_not_found", format!("model bundle directory not found: {model_path}")));
    }
    let canonical_root = models_root
        .canonicalize()
        .map_err(|_| refuse("model_not_found", format!("no model registry at {}", models_root.display())))?;
    let canonical_bundle = bundle_dir
        .canonicalize()
        .map_err(|_| refuse("model_not_found", format!("model bundle directory not found: {model_path}")))?;
    if !canonical_bundle.starts_with(&canonical_root) {
        return Err(refuse(
            "model_path_not_allowed",
            format!("{model_path:?} resolves outside {}", canonical_root.display()),
        ));
    }

    let provenance_file = canonical_bundle.join("provenance.json");
    if !provenance_file.is_file() {
        return Err(refuse(
            "model_provenance_missing",
            format!(
                "{} has no provenance.json; record the licence id, the source and the file hashes before the model is used",
                canonical_bundle.display()
            ),
        ));
    }
    let value = read_json_object(&provenance_file, "model_provenance_invalid")?;
    let provenance = value.as_object().expect("checked by read_json_object");
    check_keys(
        provenance,
        &["schema", "name", "licence", "source", "imported_at", "files"],
        &["schema", "name", "licence", "source", "imported_at", "files"],
        &provenance_file.display().to_string(),
        "model_provenance_invalid",
    )?;
    if provenance.get("schema").and_then(Value::as_str) != Some(MODEL_SCHEMA) {
        return Err(refuse(
            "model_provenance_invalid",
            format!("{}: schema must be {MODEL_SCHEMA:?}", provenance_file.display()),
        ));
    }
    let name = non_empty_string(provenance, "name", "name", "model_provenance_invalid")?;
    let licence = non_empty_string(provenance, "licence", "licence", "model_provenance_invalid")?;
    let source = non_empty_string(provenance, "source", "source", "model_provenance_invalid")?;
    let imported_at = non_empty_string(provenance, "imported_at", "imported_at", "model_provenance_invalid")?;

    let declared = provenance
        .get("files")
        .and_then(Value::as_array)
        .filter(|entries| !entries.is_empty())
        .ok_or_else(|| {
            refuse(
                "model_provenance_invalid",
                format!("{}: files must be a non-empty array", provenance_file.display()),
            )
        })?;
    let mut declared_files: Vec<(String, String)> = Vec::new();
    for entry in declared {
        let entry = entry.as_object().ok_or_else(|| {
            refuse(
                "model_provenance_invalid",
                format!("{}: every files entry must be an object", provenance_file.display()),
            )
        })?;
        check_keys(
            entry,
            &["path", "sha256"],
            &["path", "sha256"],
            &format!("{}: files entry", provenance_file.display()),
            "model_provenance_invalid",
        )?;
        let path = non_empty_string(entry, "path", "files[].path", "model_provenance_invalid")?;
        let relative_entry = Path::new(&path);
        if relative_entry.is_absolute()
            || relative_entry.components().any(|component| matches!(component, std::path::Component::ParentDir))
        {
            return Err(refuse(
                "model_provenance_invalid",
                format!("{path:?} must stay inside the bundle"),
            ));
        }
        let digest = non_empty_string(entry, "sha256", "files[].sha256", "model_provenance_invalid")?;
        if !is_hex64(&digest) {
            return Err(refuse("model_provenance_invalid", format!("{path:?} has no sha256")));
        }
        declared_files.push((path, digest));
    }

    let licence_file = LICENCE_FILE_NAMES
        .iter()
        .map(|name| canonical_bundle.join(name))
        .find(|path| path.is_file() && path.metadata().map(|meta| meta.len() > 0).unwrap_or(false));
    let Some(licence_file) = licence_file else {
        return Err(refuse(
            "model_licence_missing",
            format!(
                "{} has no non-empty LICENSE; provenance claims {licence:?}, but the licence text is not in the bundle",
                canonical_bundle.display()
            ),
        ));
    };

    let mut model_files: Vec<PathBuf> = MODEL_FILE_NAMES
        .iter()
        .map(|name| canonical_bundle.join(name))
        .filter(|path| path.is_file())
        .collect();
    if model_files.is_empty() {
        let mut candidates: Vec<PathBuf> = fs::read_dir(&canonical_bundle)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.path())
                    .filter(|path| {
                        path.is_file()
                            && path
                                .extension()
                                .and_then(|value| value.to_str())
                                .map(|extension| MODEL_FILE_SUFFIXES.contains(&extension.to_ascii_lowercase().as_str()))
                                .unwrap_or(false)
                    })
                    .collect()
            })
            .unwrap_or_default();
        candidates.sort();
        if candidates.len() == 1 {
            model_files.push(candidates.remove(0));
        }
    }
    let Some(model_xml) = model_files.into_iter().next() else {
        return Err(refuse(
            "model_bundle_incomplete",
            format!("{} holds no single MuJoCo model (model.xml or one *.xml/*.mjcf)", canonical_bundle.display()),
        ));
    };

    for (path, digest) in &declared_files {
        let target = canonical_bundle.join(path);
        if !target.is_file() {
            return Err(refuse(
                "model_provenance_invalid",
                format!("{} is listed in provenance but missing", target.display()),
            ));
        }
        let actual = sha256_file(&target)?;
        if &actual != digest {
            return Err(refuse(
                "model_provenance_invalid",
                format!("{path} sha256 is {actual}, provenance records {digest}"),
            ));
        }
    }

    let model_xml_sha256 = sha256_file(&model_xml)?;

    Ok(ModelBundle {
        name,
        licence,
        source,
        imported_at,
        model_xml,
        licence_file,
        provenance_file,
        model_xml_sha256,
    })
}

/// Resolve the `task` / `model_path` / `robot` parameters of a simulation request.
pub fn resolve_sim_target(
    workspace: &Path,
    robot: Option<&str>,
    task: Option<&str>,
    model_path: Option<&str>,
) -> Result<SimTarget, String> {
    let task = match task.map(str::trim).filter(|value| !value.is_empty()) {
        Some(task_id) => Some(load_task(workspace, task_id)?),
        None => None,
    };
    let declared_model = model_path
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| task.as_ref().and_then(|task| task.model_path.clone()));
    let bundle = match declared_model.as_deref() {
        Some(path) => Some(load_model_bundle(workspace, path)?),
        None => None,
    };
    let robot = robot
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| task.as_ref().map(|task| task.robot.clone()))
        .unwrap_or_else(|| "dirgha_2dof_reacher".to_owned());
    Ok(SimTarget { robot, task, bundle })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn repo_root() -> PathBuf {
        // Resolve at runtime: a shared target directory caches binaries whose
        // compile-time manifest path may point at a deleted checkout.
        let mut dir = std::env::var_os("CARGO_MANIFEST_DIR")
            .map(PathBuf::from)
            .filter(|candidate| candidate.is_dir())
            .or_else(|| std::env::current_dir().ok())
            .expect("repository root resolves from the crate directory");
        loop {
            if dir.join("crates").join("lokahi-gate").join("Cargo.toml").is_file() {
                return dir;
            }
            if !dir.pop() {
                panic!("repository root resolves from the crate directory");
            }
        }
    }
    use std::time::{SystemTime, UNIX_EPOCH};

    const GOLDEN_TRACE: &str = "0f75bb6b6cf181a98d5ff9af6ee0ed6f962070894783bc09e81b49da87420ece";

    fn scratch_workspace() -> PathBuf {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let root = std::env::temp_dir().join(format!("dirgha-robot-task-{}-{nonce}", std::process::id()));
        fs::create_dir_all(root.join("data").join("robots").join("tasks")).unwrap();
        fs::create_dir_all(root.join("data").join("robots").join("models")).unwrap();
        root
    }

    fn write_task(root: &Path, id: &str, episode: u64) {
        let spec = serde_json::json!({
            "schema": TASK_SCHEMA,
            "id": id,
            "description": "scratch task",
            "dataset": "data/lerobot/scratch",
            "episode": episode,
            "robot": { "model": "so101_6dof_arm", "model_path": null },
            "expected_trace": { "algorithm": "blake3", "frames": 140, "hash": GOLDEN_TRACE }
        });
        fs::write(
            root.join("data").join("robots").join("tasks").join(format!("{id}.json")),
            serde_json::to_vec_pretty(&spec).unwrap(),
        )
        .unwrap();
    }

    fn write_bundle(root: &Path, name: &str) -> PathBuf {
        let dir = root.join("data").join("robots").join("models").join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("model.xml"), "<mujoco model=\"scratch\"/>\n").unwrap();
        fs::write(dir.join("LICENSE"), "Apache-2.0\n").unwrap();
        let model_sha = sha256_file(&dir.join("model.xml")).unwrap();
        let licence_sha = sha256_file(&dir.join("LICENSE")).unwrap();
        let provenance = serde_json::json!({
            "schema": MODEL_SCHEMA,
            "name": name,
            "licence": "Apache-2.0",
            "source": "scratch bundle",
            "imported_at": "2026-12-23",
            "files": [
                { "path": "model.xml", "sha256": model_sha },
                { "path": "LICENSE", "sha256": licence_sha }
            ]
        });
        fs::write(dir.join("provenance.json"), serde_json::to_vec_pretty(&provenance).unwrap()).unwrap();
        dir
    }

    #[test]
    fn task_specs_resolve_and_refuse_by_name() {
        let root = scratch_workspace();
        write_task(&root, "scratch_task", 3);

        let task = load_task(&root, "scratch_task").unwrap();
        assert_eq!(task.episode, 3);
        assert_eq!(task.robot, "so101_6dof_arm");
        assert_eq!(task.expected_trace_hash, GOLDEN_TRACE);
        assert!(task.model_path.is_none());

        let missing = load_task(&root, "no_such_task").unwrap_err();
        assert!(missing.starts_with("task_not_found: "), "{missing}");

        assert!(load_task(&root, "../escape").unwrap_err().starts_with("task_spec_invalid: "));

        let spec_path = root.join("data").join("robots").join("tasks").join("scratch_task.json");
        let mut spec: Value = serde_json::from_slice(&fs::read(&spec_path).unwrap()).unwrap();
        spec["expected_trace"]["hash"] = Value::String("not-a-hash".into());
        fs::write(&spec_path, serde_json::to_vec_pretty(&spec).unwrap()).unwrap();
        assert!(load_task(&root, "scratch_task").unwrap_err().starts_with("task_spec_invalid: "));

        spec["expected_trace"]["hash"] = Value::String(GOLDEN_TRACE.into());
        spec["unexpected"] = Value::Bool(true);
        fs::write(&spec_path, serde_json::to_vec_pretty(&spec).unwrap()).unwrap();
        let unknown_field = load_task(&root, "scratch_task").unwrap_err();
        assert!(unknown_field.contains("unknown field"), "{unknown_field}");

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn model_bundles_need_a_licence_and_a_provenance_record() {
        let root = scratch_workspace();
        let dir = write_bundle(&root, "scratch_rig");

        let bundle = load_model_bundle(&root, "data/robots/models/scratch_rig").unwrap();
        assert_eq!(bundle.licence, "Apache-2.0");
        assert_eq!(bundle.name, "scratch_rig");
        assert_eq!(bundle.model_xml, dir.canonicalize().unwrap().join("model.xml"));

        let no_licence = write_bundle(&root, "no_licence");
        fs::remove_file(no_licence.join("LICENSE")).unwrap();
        let refusal = load_model_bundle(&root, "data/robots/models/no_licence").unwrap_err();
        assert!(refusal.starts_with("model_licence_missing: "), "{refusal}");

        let no_provenance = write_bundle(&root, "no_provenance");
        fs::remove_file(no_provenance.join("provenance.json")).unwrap();
        let refusal = load_model_bundle(&root, "data/robots/models/no_provenance").unwrap_err();
        assert!(refusal.starts_with("model_provenance_missing: "), "{refusal}");

        let edited = write_bundle(&root, "edited");
        fs::write(edited.join("model.xml"), "<mujoco model=\"edited\"/>\n").unwrap();
        let refusal = load_model_bundle(&root, "data/robots/models/edited").unwrap_err();
        assert!(refusal.starts_with("model_provenance_invalid: "), "{refusal}");
        assert!(refusal.contains("sha256"), "{refusal}");

        let escape = load_model_bundle(&root, "../outside").unwrap_err();
        assert!(escape.starts_with("model_path_not_allowed: "), "{escape}");
        let absolute = load_model_bundle(&root, "/etc").unwrap_err();
        assert!(absolute.starts_with("model_path_not_allowed: "), "{absolute}");
        let elsewhere = load_model_bundle(&root, "data/robots/tasks").unwrap_err();
        assert!(elsewhere.starts_with("model_not_found: "), "{elsewhere}");

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sim_targets_prefer_explicit_flags_over_the_task() {
        let root = scratch_workspace();
        write_task(&root, "scratch_task", 0);
        write_bundle(&root, "scratch_rig");

        let plain = resolve_sim_target(&root, None, None, None).unwrap();
        assert_eq!(plain.robot, "dirgha_2dof_reacher");
        assert!(plain.task.is_none() && plain.bundle.is_none());

        let by_task = resolve_sim_target(&root, None, Some("scratch_task"), None).unwrap();
        assert_eq!(by_task.robot, "so101_6dof_arm");
        assert!(by_task.bundle.is_none());

        let by_bundle = resolve_sim_target(&root, None, None, Some("data/robots/models/scratch_rig")).unwrap();
        assert_eq!(by_bundle.bundle.unwrap().name, "scratch_rig");

        let explicit_robot = resolve_sim_target(&root, Some("dex_arm_01_tendon"), Some("scratch_task"), None).unwrap();
        assert_eq!(explicit_robot.robot, "dex_arm_01_tendon");

        fs::remove_dir_all(root).unwrap();
    }

    /// The spec and the bundle that ship in this repository must load, and the
    /// golden task must pin the trace the dataset itself records.
    #[test]
    fn shipped_task_specs_and_bundle_are_consistent() {
        let repo = repo_root();
        let task = load_task(&repo, "ribbon_cable_recovery").unwrap();
        assert_eq!(task.dataset, "data/lerobot/dirgha-ai_so101-ribbon-cable-recoveries");
        assert_eq!(task.episode, 0);
        assert_eq!(task.expected_trace_hash, GOLDEN_TRACE);

        let episodes = fs::read_to_string(repo.join(&task.dataset).join("meta").join("episodes.jsonl")).unwrap();
        let recorded = episodes
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|entry| entry["episode_index"].as_u64() == Some(task.episode))
            .expect("episode 0 is in meta/episodes.jsonl");
        assert_eq!(recorded["trace_blake3"].as_str(), Some(task.expected_trace_hash.as_str()));
        assert_eq!(recorded["length"].as_u64(), Some(task.expected_trace_frames));

        let bundled = load_task(&repo, "ribbon_cable_recovery_model_bundle").unwrap();
        assert_eq!(bundled.expected_trace_hash, task.expected_trace_hash);
        assert_eq!(bundled.model_path.as_deref(), Some("data/robots/models/so101_rig_v1"));

        let bundle = load_model_bundle(&repo, "data/robots/models/so101_rig_v1").unwrap();
        assert_eq!(bundle.licence, "Apache-2.0");
        assert!(bundle.model_xml.ends_with("model.xml"));
    }
}
