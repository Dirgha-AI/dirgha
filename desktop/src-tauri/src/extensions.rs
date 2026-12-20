//! Extension registry bridge (desktop native, DESK-22).
//!
//! The renderer's `extension_registry` command lands here as
//! `{ action, ... }` (see `extensionRegistry.ts`). This module owns the local
//! directory registry under the app-data dir: it validates manifests, diffs
//! capabilities before an enable, writes state atomically, and jails every
//! path under `<app_data>/extensions/<id>/`. The renderer only ever names an
//! action and hands over a manifest or a user-picked path; it never executes
//! extension code and this bridge never activates an entry module (activation
//! is a later host concern — nothing runs, so a missing entry is harmless).
//!
//! Fail closed: an unknown action, an invalid manifest, an escaping path or a
//! capability mismatch is a named `EXTENSION_*` error, never a silent no-op.

use crate::sidecar::BridgeError;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const MANIFEST_SCHEMA: &str = "dirgha.extension/1";

/// The capability vocabulary; must match `extensionManifest.ts` exactly so the
/// consent prompt can describe every permission the host accepts.
const CAPABILITIES: &[&str] = &[
    "tools:provide",
    "commands:provide",
    "hooks:listen",
    "mcp:serve",
    "filesystem:read",
    "filesystem:write",
    "network:outbound",
    "process:spawn",
    "secrets:read",
];

fn refusal(code: &str, message: impl Into<String>) -> BridgeError {
    BridgeError::new(code, message, false)
}

fn is_capability(value: &str) -> bool {
    CAPABILITIES.contains(&value)
}

/// Canonical order matching the renderer's `EXTENSION_CAPABILITIES`.
fn normalize_capabilities(values: &[String]) -> Vec<String> {
    CAPABILITIES
        .iter()
        .filter(|cap| values.iter().any(|v| v == *cap))
        .map(|cap| (*cap).to_owned())
        .collect()
}

fn valid_id(s: &str) -> bool {
    if s.is_empty() || s.len() > 64 {
        return false;
    }
    let bytes = s.as_bytes();
    let is_first_last = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let is_middle = |b: u8| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'_' || b == b'-'
    };
    if !is_first_last(bytes[0]) || !is_first_last(bytes[bytes.len() - 1]) {
        return false;
    }
    bytes.iter().all(|&b| is_middle(b))
}

fn valid_version(s: &str) -> bool {
    // ^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$
    let (core, suffix) = match s.split_once('-') {
        Some((core, suffix)) => (core, Some(suffix)),
        None => (s, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
        return false;
    }
    if parts.iter().any(|p| !p.chars().all(|c| c.is_ascii_digit())) {
        return false;
    }
    if let Some(suffix) = suffix {
        if suffix.is_empty() || suffix.len() > 32 {
            return false;
        }
        if !suffix
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        {
            return false;
        }
    }
    true
}

fn valid_entry(s: &str) -> bool {
    if s.is_empty() || s.len() > 160 {
        return false;
    }
    if !(s.ends_with(".mjs") || s.ends_with(".js") || s.ends_with(".cjs")) {
        return false;
    }
    let segments: Vec<&str> = s.split('/').collect();
    if segments.iter().any(|seg| seg.is_empty() || *seg == "..") {
        return false;
    }
    segments.iter().all(|seg| {
        seg.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
    })
}

/// The shape recorded on disk and returned to the renderer.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAvailable {
    version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstalledExtension {
    id: String,
    name: String,
    version: String,
    description: String,
    enabled: bool,
    capabilities: Vec<String>,
    source: String,
    update_available: Option<UpdateAvailable>,
    error: Option<String>,
}

/// Validate and normalise a manifest object. On failure every issue is joined
/// into a single `EXTENSION_MANIFEST_INVALID` refusal so the page can quote it.
fn read_text(
    object: &serde_json::Map<String, Value>,
    key: &str,
    max: usize,
    issues: &mut Vec<String>,
) -> String {
    match object.get(key) {
        None => {
            issues.push(format!("{key} must be a non-empty string"));
            String::new()
        }
        Some(v) => match v.as_str() {
            Some(s) if !s.trim().is_empty() && s.trim().len() <= max => s.trim().to_owned(),
            Some(_) => {
                issues.push(format!("{key} must be a non-empty string of at most {max} characters"));
                String::new()
            }
            None => {
                issues.push(format!("{key} must be a string"));
                String::new()
            }
        },
    }
}

fn validate_manifest(value: &Value) -> Result<Value, BridgeError> {
    let mut issues: Vec<String> = Vec::new();
    let object = value.as_object();
    let Some(object) = object else {
        return Err(refusal("EXTENSION_MANIFEST_INVALID", "the manifest must be a JSON object"));
    };

    if object.get("schema").and_then(Value::as_str) != Some(MANIFEST_SCHEMA) {
        issues.push(format!("schema must be \"{MANIFEST_SCHEMA}\""));
    }

    let id = read_text(object, "id", 64, &mut issues);
    if !id.is_empty() && !valid_id(&id) {
        issues.push("id must be lowercase letters, digits, dots, dashes or underscores".into());
    }
    let name = read_text(object, "name", 80, &mut issues);
    let version = object.get("version").and_then(Value::as_str).map(str::to_owned).unwrap_or_default();
    if !valid_version(&version) {
        issues.push("version must look like 1.2.3 (optionally with a -prerelease suffix)".into());
    }

    let description = match object.get("description") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) if s.trim().len() <= 400 => s.trim().to_owned(),
        Some(Value::String(_)) => {
            issues.push("description must be at most 400 characters".into());
            String::new()
        }
        Some(_) => {
            issues.push("description must be a string when present".into());
            String::new()
        }
    };

    let entry = read_text(object, "entry", 160, &mut issues).trim_start_matches("./").to_owned();
    if !entry.is_empty() && !valid_entry(&entry) {
        issues.push("entry must be a relative .mjs, .js or .cjs path inside the extension".into());
    }

    let capabilities = match object.get("capabilities") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => {
            let mut caps: Vec<String> = Vec::new();
            for item in items {
                match item.as_str() {
                    Some(s) if is_capability(s) => caps.push(s.to_owned()),
                    _ => issues.push(format!(
                        "unsupported capability {}; extensions are not installed with capabilities the client cannot show",
                        item
                    )),
                }
            }
            normalize_capabilities(&caps)
        }
        Some(_) => {
            issues.push("capabilities must be an array of capability names".into());
            Vec::new()
        }
    };

    if !issues.is_empty() {
        return Err(refusal("EXTENSION_MANIFEST_INVALID", issues.join(" ")));
    }

    Ok(json!({
        "schema": MANIFEST_SCHEMA,
        "id": id,
        "name": name,
        "version": version,
        "description": description,
        "entry": entry,
        "capabilities": capabilities,
    }))
}

fn registry_root(app: &AppHandle) -> Result<PathBuf, BridgeError> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| refusal("EXTENSION_REGISTRY_UNAVAILABLE", format!("no app data dir: {error}")))?
        .join("extensions");
    fs::create_dir_all(&dir)
        .map_err(|error| refusal("EXTENSION_REGISTRY_UNAVAILABLE", format!("could not create the extension registry: {error}")))?;
    fs::canonicalize(&dir)
        .map_err(|error| refusal("EXTENSION_REGISTRY_UNAVAILABLE", format!("could not open the extension registry: {error}")))
}

/// The only path this module ever writes under: `<root>/<id>` where `id` is a
/// validated single component, so it cannot escape the jail.
fn extension_dir(root: &Path, id: &str) -> Result<PathBuf, BridgeError> {
    if !valid_id(id) {
        return Err(refusal("EXTENSION_INVALID_ID", format!("`{id}` is not an extension id")));
    }
    Ok(root.join(id))
}

fn atomic_write(path: &Path, data: &str) -> Result<(), BridgeError> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_file_name(format!(".{name}.tmp.{}.{nanos}", std::process::id()));
    if let Err(error) = fs::write(&tmp, data.as_bytes()) {
        return Err(refusal("EXTENSION_WRITE_FAILED", format!("could not write {name}: {error}")));
    }
    fs::rename(&tmp, path).map_err(|error| {
        let _ = fs::remove_file(&tmp);
        refusal("EXTENSION_WRITE_FAILED", format!("could not commit {name}: {error}"))
    })
}

#[derive(Clone, Debug, Default)]
struct ExtensionState {
    enabled: bool,
    source: String,
    acknowledged: Vec<String>,
}

fn read_state(dir: &Path) -> ExtensionState {
    let raw = fs::read_to_string(dir.join("state.json")).unwrap_or_default();
    let value: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    let object = value.as_object();
    let enabled = object
        .and_then(|o| o.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let source = object
        .and_then(|o| o.get("source"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| "local".to_owned());
    let acknowledged = object
        .and_then(|o| o.get("acknowledgedCapabilities"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    ExtensionState { enabled, source, acknowledged }
}

/// Read one installed extension. `None` means the directory does not exist or
/// holds no valid manifest (not a recognised extension); an escaping path is a
/// hard refusal, never a silent skip.
fn read_extension(root: &Path, id: &str) -> Result<Option<InstalledExtension>, BridgeError> {
    let dir = extension_dir(root, id)?;
    let canonical = match fs::canonicalize(&dir) {
        Ok(canonical) => canonical,
        Err(_) => return Ok(None),
    };
    if !canonical.starts_with(root) {
        return Err(refusal(
            "EXTENSION_PATH_ESCAPE",
            format!("extension `{id}` resolves outside the registry"),
        ));
    }
    let manifest_path = canonical.join("manifest.json");
    let text = match fs::read_to_string(&manifest_path) {
        Ok(text) => text,
        Err(_) => return Ok(None),
    };
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| refusal("EXTENSION_MANIFEST_INVALID", format!("extension `{id}` manifest is not JSON: {error}")))?;
    let manifest = validate_manifest(&value)
        .map_err(|_| refusal("EXTENSION_MANIFEST_INVALID", format!("extension `{id}` manifest failed validation")))?;
    let state = read_state(&canonical);
    Ok(Some(InstalledExtension {
        id: manifest["id"].as_str().unwrap_or(id).to_owned(),
        name: manifest["name"].as_str().unwrap_or("").to_owned(),
        version: manifest["version"].as_str().unwrap_or("").to_owned(),
        description: manifest["description"].as_str().unwrap_or("").to_owned(),
        enabled: state.enabled,
        capabilities: manifest["capabilities"]
            .as_array()
            .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default(),
        source: if state.source == "registry" { "registry".to_owned() } else { "local".to_owned() },
        update_available: None,
        error: None,
    }))
}

fn list_extensions(app: &AppHandle) -> Result<Vec<InstalledExtension>, BridgeError> {
    let root = registry_root(app)?;
    let mut ids: Vec<String> = Vec::new();
    for entry in fs::read_dir(&root)
        .map_err(|error| refusal("EXTENSION_REGISTRY_UNAVAILABLE", format!("could not read the registry: {error}")))?
    {
        let Ok(entry) = entry else { continue };
        if !entry.path().is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().into_string().ok() else { continue };
        if valid_id(&name) {
            ids.push(name);
        }
    }
    ids.sort();
    let mut out = Vec::new();
    for id in ids {
        if let Some(ext) = read_extension(&root, &id)? {
            out.push(ext);
        }
    }
    Ok(out)
}

fn install_manifest(app: &AppHandle, manifest_value: &Value) -> Result<Vec<InstalledExtension>, BridgeError> {
    let manifest = validate_manifest(manifest_value)?;
    let id = manifest["id"].as_str().unwrap_or("").to_owned();
    let root = registry_root(app)?;
    let dir = extension_dir(&root, &id)?;
    if dir.exists() {
        return Err(refusal("EXTENSION_ALREADY_INSTALLED", format!("`{id}` is already installed; update it instead")));
    }
    fs::create_dir_all(&dir)
        .map_err(|error| refusal("EXTENSION_INSTALL_FAILED", format!("could not create `{id}`: {error}")))?;
    atomic_write(&dir.join("manifest.json"), &manifest.to_string())?;
    atomic_write(
        &dir.join("state.json"),
        &json!({ "enabled": false, "source": "local", "error": null, "acknowledgedCapabilities": [] }).to_string(),
    )?;
    list_extensions(app)
}

fn install_package(app: &AppHandle, path: &str) -> Result<Vec<InstalledExtension>, BridgeError> {
    let package = Path::new(path);
    let manifest_text = if package.is_dir() {
        let manifest_path = package.join("manifest.json");
        if !manifest_path.is_file() {
            return Err(refusal("EXTENSION_PACKAGE_INVALID", "the package directory has no manifest.json"));
        }
        fs::read_to_string(&manifest_path)
            .map_err(|error| refusal("EXTENSION_PACKAGE_INVALID", format!("could not read the package manifest: {error}")))?
    } else if package.is_file() {
        fs::read_to_string(package)
            .map_err(|error| refusal("EXTENSION_PACKAGE_INVALID", format!("could not read the package file: {error}")))?
    } else {
        return Err(refusal("EXTENSION_PACKAGE_INVALID", "the package path is not a readable file or directory"));
    };
    let value: Value = serde_json::from_str(&manifest_text)
        .map_err(|error| refusal("EXTENSION_MANIFEST_INVALID", format!("the package manifest is not JSON: {error}")))?;
    install_manifest(app, &value)
}

fn capability_mismatch(manifest_caps: &[String], acknowledged: &[String]) -> Option<String> {
    if acknowledged.iter().any(|c| !is_capability(c)) {
        return Some("an unknown capability was acknowledged".into());
    }
    let want: BTreeSet<&str> = manifest_caps.iter().map(String::as_str).collect();
    let got: BTreeSet<&str> = acknowledged.iter().map(String::as_str).collect();
    if want == got {
        None
    } else {
        let missing: Vec<&str> = want.difference(&got).copied().collect();
        let extra: Vec<&str> = got.difference(&want).copied().collect();
        Some(format!(
            "capability acknowledgement does not match the manifest (missing {missing:?}, unrequested {extra:?})"
        ))
    }
}

fn set_enabled(
    app: &AppHandle,
    id: &str,
    enabled: bool,
    acknowledged: &[String],
) -> Result<Vec<InstalledExtension>, BridgeError> {
    let root = registry_root(app)?;
    let dir = extension_dir(&root, id)?;
    let canonical = fs::canonicalize(&dir)
        .map_err(|_| refusal("EXTENSION_NOT_FOUND", format!("extension `{id}` is not installed")))?;
    if !canonical.starts_with(&root) {
        return Err(refusal("EXTENSION_PATH_ESCAPE", format!("extension `{id}` resolves outside the registry")));
    }
    let manifest_text = fs::read_to_string(canonical.join("manifest.json"))
        .map_err(|_| refusal("EXTENSION_NOT_FOUND", format!("extension `{id}` has no manifest")))?;
    let value: Value = serde_json::from_str(&manifest_text)
        .map_err(|error| refusal("EXTENSION_MANIFEST_INVALID", format!("extension `{id}` manifest is not JSON: {error}")))?;
    let manifest = validate_manifest(&value)?;
    let manifest_caps: Vec<String> = manifest["capabilities"]
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();

    let mut state = read_state(&canonical);
    let mut next_acknowledged = acknowledged.to_vec();
    if enabled {
        if let Some(reason) = capability_mismatch(&manifest_caps, acknowledged) {
            return Err(refusal("EXTENSION_CAPABILITY_MISMATCH", reason));
        }
    } else {
        next_acknowledged.clear();
    }
    state.enabled = enabled;
    state.acknowledged = next_acknowledged;
    atomic_write(
        &canonical.join("state.json"),
        &json!({
            "enabled": state.enabled,
            "source": state.source,
            "error": null,
            "acknowledgedCapabilities": state.acknowledged,
        })
        .to_string(),
    )?;
    list_extensions(app)
}

fn update_extension(app: &AppHandle, id: &str) -> Result<Vec<InstalledExtension>, BridgeError> {
    let root = registry_root(app)?;
    let dir = extension_dir(&root, id)?;
    if !dir.is_dir() {
        return Err(refusal("EXTENSION_NOT_FOUND", format!("extension `{id}` is not installed")));
    }
    // No registry origin is configured, so "update" re-reads the local
    // manifest (in case the user dropped a newer one) and re-lists. It never
    // fetches from a URL.
    list_extensions(app)
}

fn remove_extension(app: &AppHandle, id: &str) -> Result<Vec<InstalledExtension>, BridgeError> {
    let root = registry_root(app)?;
    let dir = extension_dir(&root, id)?;
    let canonical = fs::canonicalize(&dir)
        .map_err(|_| refusal("EXTENSION_NOT_FOUND", format!("extension `{id}` is not installed")))?;
    if !canonical.starts_with(&root) {
        return Err(refusal("EXTENSION_PATH_ESCAPE", format!("extension `{id}` resolves outside the registry")));
    }
    fs::remove_dir_all(&canonical)
        .map_err(|error| refusal("EXTENSION_REMOVE_FAILED", format!("could not remove `{id}`: {error}")))?;
    list_extensions(app)
}

/// The single entry point invoked by the renderer. Returns a snapshot shaped
/// exactly like `ExtensionSnapshot` (`{ extensions: [...] }`).
pub fn dispatch(
    app: &AppHandle,
    action: &str,
    source: Option<&str>,
    manifest: Option<&Value>,
    path: Option<&str>,
    extension_id: Option<&str>,
    enabled: Option<bool>,
    acknowledged_capabilities: Option<Vec<String>>,
) -> Result<Value, BridgeError> {
    let extensions = match action {
        "list" => list_extensions(app)?,
        "install" => match source {
            Some("manifest") => {
                let manifest = manifest.ok_or_else(|| refusal("EXTENSION_MANIFEST_INVALID", "no manifest supplied"))?;
                install_manifest(app, manifest)?
            }
            Some("package") => {
                let path = path.ok_or_else(|| refusal("EXTENSION_PACKAGE_INVALID", "no package path supplied"))?;
                install_package(app, path)?
            }
            _ => return Err(refusal("EXTENSION_BAD_SOURCE", "install needs source manifest or package")),
        },
        "set-enabled" => {
            let id = extension_id.ok_or_else(|| refusal("EXTENSION_INVALID_ID", "no extension id supplied"))?;
            let enabled = enabled.ok_or_else(|| refusal("EXTENSION_BAD_REQUEST", "no enabled flag supplied"))?;
            let ack = acknowledged_capabilities.unwrap_or_default();
            set_enabled(app, id, enabled, &ack)?
        }
        "update" => {
            let id = extension_id.ok_or_else(|| refusal("EXTENSION_INVALID_ID", "no extension id supplied"))?;
            update_extension(app, id)?
        }
        "remove" => {
            let id = extension_id.ok_or_else(|| refusal("EXTENSION_INVALID_ID", "no extension id supplied"))?;
            remove_extension(app, id)?
        }
        other => return Err(refusal("EXTENSION_BAD_ACTION", format!("unknown extension action `{other}`"))),
    };
    Ok(json!({ "extensions": extensions }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest_json(overrides: Value) -> Value {
        let mut base = json!({
            "schema": "dirgha.extension/1",
            "id": "acme.review-tools",
            "name": "Review tools",
            "version": "1.2.0",
            "description": "Review code changes",
            "entry": "index.mjs",
            "capabilities": ["tools:provide", "filesystem:read"],
        });
        if let Some(obj) = base.as_object_mut() {
            for (k, v) in overrides.as_object().unwrap_or(&serde_json::Map::new()) {
                obj.insert(k.clone(), v.clone());
            }
        }
        base
    }

    #[test]
    fn id_validation_matches_the_contract() {
        assert!(valid_id("acme.review-tools"));
        assert!(valid_id("a"));
        assert!(valid_id("a.b_c-d"));
        assert!(!valid_id(""));
        assert!(!valid_id(".hidden"));
        assert!(!valid_id("trailing-"));
        assert!(!valid_id("UPPER"));
        assert!(!valid_id("a/b"));
        assert!(!valid_id(&"x".repeat(65)));
    }

    #[test]
    fn version_validation_matches_the_contract() {
        assert!(valid_version("1.2.3"));
        assert!(valid_version("0.0.1-rc.1"));
        assert!(valid_version("10.200.3000"));
        assert!(!valid_version("latest"));
        assert!(!valid_version("1.2"));
        assert!(!valid_version("1.2.3.4"));
        assert!(!valid_version("1.2.3-"));
    }

    #[test]
    fn entry_validation_rejects_traversal_and_bad_extensions() {
        assert!(valid_entry("index.mjs"));
        assert!(valid_entry("dist/client.js"));
        assert!(valid_entry("lib/foo-bar/baz.cjs"));
        assert!(!valid_entry("../index.mjs"));
        assert!(!valid_entry("a/../b.js"));
        assert!(!valid_entry("index.py"));
        assert!(!valid_entry("/abs/index.mjs"));
        assert!(!valid_entry(""));
    }

    #[test]
    fn manifest_validation_normalises_and_refuses() {
        let ok = validate_manifest(&manifest_json(json!({}))).unwrap();
        assert_eq!(ok["id"], "acme.review-tools");
        assert_eq!(ok["entry"], "index.mjs");
        assert_eq!(ok["capabilities"], json!(["tools:provide", "filesystem:read"]));

        let bad_schema = validate_manifest(&manifest_json(json!({ "schema": "other/1" }))).unwrap_err();
        assert_eq!(bad_schema.code, "EXTENSION_MANIFEST_INVALID");

        let bad_cap = validate_manifest(&manifest_json(json!({ "capabilities": ["shell:root"] }))).unwrap_err();
        assert_eq!(bad_cap.code, "EXTENSION_MANIFEST_INVALID");
    }

    #[test]
    fn capability_diff_demands_an_exact_acknowledgement() {
        let caps = vec!["tools:provide".to_owned(), "filesystem:read".to_owned()];
        let ack = vec!["filesystem:read".to_owned(), "tools:provide".to_owned()];
        assert!(capability_mismatch(&caps, &ack).is_none());

        let missing = vec!["tools:provide".to_owned()];
        assert!(capability_mismatch(&caps, &missing).is_some());

        let extra = vec!["tools:provide".to_owned(), "filesystem:read".to_owned(), "network:outbound".to_owned()];
        assert!(capability_mismatch(&caps, &extra).is_some());

        let unknown = vec!["tools:provide".to_owned(), "filesystem:read".to_owned(), "shell:root".to_owned()];
        assert!(capability_mismatch(&caps, &unknown).is_some());
    }
}