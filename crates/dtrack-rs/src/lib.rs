//! `dtrack-rs` — OWASP Dependency-Track SBOM client and caller-signed CSAF 2.0 VEX engine.
//!
//! 1. Ingests **CycloneDX 1.6** (`bomFormat: "CycloneDX"`) and **SPDX 3.0** (`spdxVersion: "SPDX-3.0"`) SBOMs.
//! 2. Builds deterministic **OWASP Dependency-Track `/api/v1/bom`** upload envelopes.
//! 3. Evaluates **VEX (Vulnerability Exploitability eXchange)** status (`NotAffected`, `Affected`, `Fixed`, `UnderInvestigation`).
//! 4. Emits CSAF 2.0 / VEX JSON attestations signed by a caller-supplied Ed25519 key.
//!    Regulatory conformity and external trust are not established by the signature alone.

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::Path;

pub const DTRACK_SIGNING_KEY_ENV: &str = "DIRGHA_DTRACK_SIGNING_KEY";

pub fn load_external_signing_key(path: &Path, workspace: &Path) -> Result<SigningKey, String> {
    let key_path = fs::canonicalize(path)
        .map_err(|error| format!("DTRACK signing key unavailable: {error}"))?;
    let workspace = fs::canonicalize(workspace)
        .map_err(|error| format!("DTRACK workspace unavailable: {error}"))?;
    load_signing_key_from_approved_path(&key_path, &workspace)
}

fn load_signing_key_from_approved_path(
    key_path: &Path,
    workspace: &Path,
) -> Result<SigningKey, String> {
    if signing_key_path_starts_with(key_path, workspace) {
        return Err("DTRACK signing key must remain outside the workspace".into());
    }

    let approved_location = approve_signing_key_location(key_path)?;
    let mut file = open_signing_key_file(key_path)?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("DTRACK signing key unavailable: {error}"))?;
    if !metadata.is_file() {
        return Err("DTRACK signing key must be a regular file".into());
    }
    #[cfg(unix)]
    if metadata.file_type().is_symlink() {
        return Err("DTRACK signing key must not be a symbolic link".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("DTRACK signing key must not be a reparse point".into());
        }
    }
    dirgha_core::validate_private_file_handle(&file)
        .map_err(|error| format!("DTRACK signing key permissions rejected: {error}"))?;
    verify_signing_key_handle_location(&file, &approved_location, key_path, workspace)?;

    let mut encoded = String::new();
    (&mut file)
        .take(257)
        .read_to_string(&mut encoded)
        .map_err(|error| format!("DTRACK signing key is unreadable: {error}"))?;
    if encoded.len() > 256 {
        return Err("DTRACK signing key file is too large".into());
    }
    let bytes = hex::decode(encoded.trim())
        .map_err(|error| format!("DTRACK signing key is not hexadecimal: {error}"))?;
    let seed: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "DTRACK signing key must contain exactly 32 bytes".to_string())?;
    Ok(SigningKey::from_bytes(&seed))
}

#[cfg(windows)]
fn signing_key_path_starts_with(path: &Path, root: &Path) -> bool {
    let mut path_components = path.components();
    for root_component in root.components() {
        let Some(path_component) = path_components.next() else {
            return false;
        };
        let equal = match (path_component, root_component) {
            (std::path::Component::Prefix(a), std::path::Component::Prefix(b)) => a == b,
            (std::path::Component::RootDir, std::path::Component::RootDir) => true,
            (std::path::Component::Normal(a), std::path::Component::Normal(b)) => {
                windows_os_str_eq(a, b)
            }
            _ => false,
        };
        if !equal {
            return false;
        }
    }
    true
}

#[cfg(not(windows))]
fn signing_key_path_starts_with(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
}

#[cfg(unix)]
fn open_signing_key_file(path: &Path) -> Result<fs::File, String> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::AsRawFd;
    use std::path::Component;

    let mut current = fs::File::open("/")
        .map_err(|error| format!("DTRACK signing key unavailable: {error}"))?;
    let mut components = path.components().peekable();
    while let Some(component) = components.next() {
        let is_last = components.peek().is_none();
        match component {
            Component::RootDir => {}
            Component::Normal(name) => {
                let name = CString::new(name.as_bytes()).map_err(|_| {
                    "DTRACK signing key path contains a NUL byte".to_string()
                })?;
                let flags = libc::O_RDONLY
                    | libc::O_CLOEXEC
                    | libc::O_NOFOLLOW
                    | libc::O_NONBLOCK
                    | if is_last { 0 } else { libc::O_DIRECTORY };
                let fd = unsafe {
                    libc::openat(current.as_raw_fd(), name.as_ptr(), flags)
                };
                if fd < 0 {
                    return Err(format!(
                        "DTRACK signing key unavailable: {}",
                        std::io::Error::last_os_error()
                    ));
                }
                current = unsafe { fs::File::from_raw_fd(fd) };
            }
            _ => {
                return Err(
                    "DTRACK signing key path must be canonical and absolute".to_string(),
                );
            }
        }
    }
    Ok(current)
}

#[cfg(windows)]
fn open_signing_key_file(path: &Path) -> Result<fs::File, String> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor)
            .map_err(|error| format!("DTRACK signing key unavailable: {error}"))?;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(format!(
                "DTRACK signing key path must not contain reparse points: {}",
                ancestor.display()
            ));
        }
    }

    fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("DTRACK signing key unavailable: {error}"))
}

#[cfg(not(any(unix, windows)))]
fn open_signing_key_file(_path: &Path) -> Result<fs::File, String> {
    Err("DTRACK signing key loading is unsupported on this platform".into())
}

#[cfg(unix)]
struct ApprovedSigningKeyLocation {
    // Retain the approved handle so its device/inode cannot be reused while the
    // read handle is being opened and validated.
    _file: fs::File,
    device: u64,
    inode: u64,
}

#[cfg(unix)]
fn approve_signing_key_location(path: &Path) -> Result<ApprovedSigningKeyLocation, String> {
    use std::os::unix::fs::MetadataExt;

    let approved_file = open_signing_key_file(path)?;
    let approved = approved_file
        .metadata()
        .map_err(|error| format!("DTRACK signing key location unavailable: {error}"))?;
    if !approved.is_file() || approved.file_type().is_symlink() {
        return Err("DTRACK signing key must be a regular file without symbolic links".into());
    }
    Ok(ApprovedSigningKeyLocation {
        _file: approved_file,
        device: approved.dev(),
        inode: approved.ino(),
    })
}

#[cfg(unix)]
fn verify_signing_key_handle_location(
    file: &fs::File,
    approved_location: &ApprovedSigningKeyLocation,
    approved_path: &Path,
    workspace: &Path,
) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::AsRawFd;

    let opened = file
        .metadata()
        .map_err(|error| format!("DTRACK signing key location unavailable: {error}"))?;
    if opened.dev() != approved_location.device || opened.ino() != approved_location.inode {
        return Err(
            "DTRACK signing key opened handle location/identity does not match the approved external location"
                .into(),
        );
    }

    match fs::symlink_metadata("/proc/self/fd") {
        Ok(metadata) if metadata.is_dir() => {
            let actual = fs::canonicalize(format!("/proc/self/fd/{}", file.as_raw_fd()))
                .map_err(|error| {
                    format!("DTRACK signing key location unavailable: {error}")
                })?;
            if actual != approved_path || signing_key_path_starts_with(&actual, workspace) {
                return Err(
                    "DTRACK signing key opened handle location/identity does not match the approved external location"
                        .into(),
                );
            }
        }
        Ok(_) => {
            return Err("DTRACK signing key location unavailable: /proc/self/fd is not a directory"
                .into());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "DTRACK signing key location unavailable: {error}"
            ));
        }
    }
    Ok(())
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFinalPathNameByHandleW(
        file: *mut std::ffi::c_void,
        path: *mut u16,
        capacity: u32,
        flags: u32,
    ) -> u32;
    fn CompareStringOrdinal(
        left: *const u16,
        left_len: i32,
        right: *const u16,
        right_len: i32,
        ignore_case: i32,
    ) -> i32;
    fn GetFileInformationByHandle(
        file: *mut std::ffi::c_void,
        information: *mut WindowsFileInformation,
    ) -> i32;
}

#[cfg(windows)]
#[repr(C)]
struct WindowsFileInformation {
    file_attributes: u32,
    creation_time: [u32; 2],
    last_access_time: [u32; 2],
    last_write_time: [u32; 2],
    volume_serial_number: u32,
    file_size_high: u32,
    file_size_low: u32,
    number_of_links: u32,
    file_index_high: u32,
    file_index_low: u32,
}

#[cfg(windows)]
fn windows_final_path(file: &fs::File) -> Result<std::path::PathBuf, String> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;

    let mut buffer = vec![0_u16; 512];
    loop {
        let len = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0, // FILE_NAME_NORMALIZED | VOLUME_NAME_DOS
            )
        };
        if len == 0 {
            return Err(format!(
                "DTRACK signing key location unavailable: {}",
                std::io::Error::last_os_error()
            ));
        }
        if (len as usize) < buffer.len() {
            buffer.truncate(len as usize);
            return Ok(std::path::PathBuf::from(std::ffi::OsString::from_wide(
                &buffer,
            )));
        }
        buffer.resize(len as usize + 1, 0);
    }
}

#[cfg(windows)]
fn windows_os_str_eq(left: &std::ffi::OsStr, right: &std::ffi::OsStr) -> bool {
    use std::os::windows::ffi::OsStrExt;

    let left: Vec<u16> = left.encode_wide().collect();
    let right: Vec<u16> = right.encode_wide().collect();
    if left == right {
        return true;
    }
    let left_len = i32::try_from(left.len()).unwrap_or(i32::MAX);
    let right_len = i32::try_from(right.len()).unwrap_or(i32::MAX);
    unsafe { CompareStringOrdinal(left.as_ptr(), left_len, right.as_ptr(), right_len, 1) == 2 }
}

#[cfg(windows)]
fn windows_path_eq(left: &Path, right: &Path) -> bool {
    let mut left = left.components();
    let mut right = right.components();
    loop {
        match (left.next(), right.next()) {
            (None, None) => return true,
            (Some(a), Some(b)) => {
                let equal = match (a, b) {
                    (std::path::Component::Prefix(a), std::path::Component::Prefix(b)) => {
                        a == b
                    }
                    (std::path::Component::RootDir, std::path::Component::RootDir) => true,
                    (std::path::Component::Normal(a), std::path::Component::Normal(b)) => {
                        windows_os_str_eq(a, b)
                    }
                    _ => false,
                };
                if !equal {
                    return false;
                }
            }
            _ => return false,
        }
    }
}

#[cfg(windows)]
fn windows_file_identity(file: &fs::File) -> Result<(u32, u64), String> {
    use std::os::windows::io::AsRawHandle;

    let mut information = WindowsFileInformation {
        file_attributes: 0,
        creation_time: [0; 2],
        last_access_time: [0; 2],
        last_write_time: [0; 2],
        volume_serial_number: 0,
        file_size_high: 0,
        file_size_low: 0,
        number_of_links: 0,
        file_index_high: 0,
        file_index_low: 0,
    };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0 {
        return Err(format!(
            "DTRACK signing key location unavailable: {}",
            std::io::Error::last_os_error()
        ));
    }
    let index = (u64::from(information.file_index_high) << 32)
        | u64::from(information.file_index_low);
    Ok((information.volume_serial_number, index))
}

#[cfg(windows)]
struct ApprovedSigningKeyLocation {
    _file: fs::File,
    identity: (u32, u64),
}

#[cfg(windows)]
fn approve_signing_key_location(path: &Path) -> Result<ApprovedSigningKeyLocation, String> {
    let approved_file = open_signing_key_file(path)?;
    let identity = windows_file_identity(&approved_file)?;
    Ok(ApprovedSigningKeyLocation {
        _file: approved_file,
        identity,
    })
}

#[cfg(windows)]
fn verify_signing_key_handle_location(
    file: &fs::File,
    approved_location: &ApprovedSigningKeyLocation,
    approved_path: &Path,
    workspace: &Path,
) -> Result<(), String> {
    // Compare stable file IDs as well as paths so substitution cannot pass merely
    // by presenting the approved pathname after the handle has been opened.
    let opened_identity = windows_file_identity(file)?;
    let actual = windows_final_path(file)?;
    if opened_identity != approved_location.identity
        || !windows_path_eq(&actual, approved_path)
        || signing_key_path_starts_with(&actual, workspace)
    {
        return Err(
            "DTRACK signing key opened handle location/identity does not match the approved external location"
                .into(),
        );
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
struct ApprovedSigningKeyLocation;

#[cfg(not(any(unix, windows)))]
fn approve_signing_key_location(_path: &Path) -> Result<ApprovedSigningKeyLocation, String> {
    Err("DTRACK signing key loading is unsupported on this platform".into())
}

#[cfg(not(any(unix, windows)))]
fn verify_signing_key_handle_location(
    _file: &fs::File,
    _approved_location: &ApprovedSigningKeyLocation,
    _approved_path: &Path,
    _workspace: &Path,
) -> Result<(), String> {
    Err("DTRACK signing key loading is unsupported on this platform".into())
}

/// Supported SBOM wire standards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SbomDocumentFormat {
    CycloneDx1_6,
    Spdx3_0,
}

/// Normalized software component extracted from CycloneDX 1.6 or SPDX 3.0.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SbomComponent {
    pub name: String,
    pub version: String,
    pub purl: String,
    pub spdx_license: String,
}

/// VEX exploitability status per CycloneDX VEX / OASIS CSAF 2.0 / BSI TR-03183-2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VexStatus {
    NotAffected,
    Affected,
    Fixed,
    UnderInvestigation,
}

/// Machine-readable VEX justification when status is `NotAffected` or `Fixed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VexJustification {
    CodeNotReachable,
    ProtectedByCompiler,
    MitigatedByLokahiGate,
    SymbolicAstPatchApplied,
}

/// A single VEX statement linking a CVE/CWE to a component PURL and its exploitability justification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VexStatement {
    pub vulnerability_id: String,
    pub cwe_id: String,
    pub product_purl: String,
    pub status: VexStatus,
    pub justification: Option<VexJustification>,
    pub remediation_detail: String,
}

/// Caller-signed CSAF 2.0 / VEX attestation bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CsafVexAttestation {
    pub csaf_version: String,
    pub profile: String,
    pub project_name: String,
    pub project_version: String,
    pub sbom_format: SbomDocumentFormat,
    pub components: Vec<SbomComponent>,
    pub vex_statements: Vec<VexStatement>,
    pub attestation_blake3: String,
    pub ed25519_pubkey_hex: String,
    pub ed25519_sig_hex: String,
}

/// Parse either a **CycloneDX 1.6** JSON document or an **SPDX 3.0** JSON document into normalized `SbomComponent`s.
pub fn parse_sbom_document(json_str: &str) -> Result<(SbomDocumentFormat, Vec<SbomComponent>), String> {
    let root: Value = serde_json::from_str(json_str).map_err(|e| format!("Invalid SBOM JSON: {e}"))?;
    let mut components = Vec::new();

    if root.get("spdxVersion").is_some() || root.get("@context").is_some() {
        // SPDX 3.0 / 2.3 JSON
        if let Some(pkgs) = root["packages"].as_array().or_else(|| root["elements"].as_array()) {
            for p in pkgs {
                let name = p["name"].as_str().unwrap_or("unknown").to_string();
                let version = p["versionInfo"]
                    .as_str()
                    .or_else(|| p["packageVersion"].as_str())
                    .unwrap_or("0.0.0")
                    .to_string();
                let purl = p["purl"]
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("pkg:cargo/{name}@{version}"));
                let spdx_license = p["licenseConcluded"]
                    .as_str()
                    .or_else(|| p["licenseDeclared"].as_str())
                    .unwrap_or("MIT OR Apache-2.0")
                    .to_string();
                components.push(SbomComponent {
                    name,
                    version,
                    purl,
                    spdx_license,
                });
            }
        }
        Ok((SbomDocumentFormat::Spdx3_0, components))
    } else {
        // CycloneDX 1.6 JSON
        if let Some(comps) = root["components"].as_array() {
            for c in comps {
                let name = c["name"].as_str().unwrap_or("unknown").to_string();
                let version = c["version"].as_str().unwrap_or("0.0.0").to_string();
                let purl = c["purl"]
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("pkg:cargo/{name}@{version}"));
                let spdx_license = c["licenses"]
                    .as_array()
                    .and_then(|l| l.first())
                    .and_then(|l| l["license"]["id"].as_str())
                    .unwrap_or("MIT OR Apache-2.0")
                    .to_string();
                components.push(SbomComponent {
                    name,
                    version,
                    purl,
                    spdx_license,
                });
            }
        }
        Ok((SbomDocumentFormat::CycloneDx1_6, components))
    }
}

/// Parse a Rust `Cargo.lock` or Node.js `package-lock.json` text into normalized `SbomComponent`s
/// so enterprise users can generate CycloneDX 1.6 & CSAF 2.0 VEX attestations directly from repository lockfiles.
pub fn parse_lockfile_to_components(lockfile_text: &str) -> Vec<SbomComponent> {
    let trimmed = lockfile_text.trim();
    if trimmed.starts_with('{') {
        // Node.js `package-lock.json`
        let mut out = Vec::new();
        if let Ok(root) = serde_json::from_str::<Value>(trimmed) {
            if let Some(pkgs) = root["packages"].as_object() {
                for (path_key, meta) in pkgs {
                    let name = meta["name"]
                        .as_str()
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| path_key.trim_start_matches("node_modules/").to_string());
                    if name.is_empty() {
                        continue;
                    }
                    let version = meta["version"].as_str().unwrap_or("0.0.0").to_string();
                    let spdx_license = meta["license"].as_str().unwrap_or("MIT").to_string();
                    out.push(SbomComponent {
                        purl: format!("pkg:npm/{name}@{version}"),
                        name,
                        version,
                        spdx_license,
                    });
                }
            }
        }
        return out;
    }

    // Rust `Cargo.lock` (`[[package]]` blocks)
    let mut components = Vec::new();
    for block in trimmed.split("[[package]]").skip(1) {
        let mut name = String::new();
        let mut version = String::new();
        for line in block.lines() {
            let l = line.trim();
            if let Some(rest) = l.strip_prefix("name = ") {
                name = rest.trim_matches('"').to_string();
            } else if let Some(rest) = l.strip_prefix("version = ") {
                version = rest.trim_matches('"').to_string();
            }
        }
        if !name.is_empty() && !version.is_empty() {
            components.push(SbomComponent {
                purl: format!("pkg:cargo/{name}@{version}"),
                name,
                version,
                spdx_license: "MIT OR Apache-2.0".to_string(),
            });
        }
    }
    components
}

/// Construct an OWASP Dependency-Track `/api/v1/bom` PUT payload (`DTrackAuditor` protocol compatible).
pub fn build_dependency_track_bom_payload(
    project_name: &str,
    project_version: &str,
    auto_create: bool,
    cyclonedx_json: &str,
) -> Value {
    json!({
        "projectName": project_name,
        "projectVersion": project_version,
        "autoCreate": auto_create,
        "bom": cyclonedx_json
    })
}

/// Generate a caller-signed CSAF 2.0 / VEX attestation from supplied components and VEX evidence.
pub fn generate_csaf_2_0_vex_attestation(
    project_name: &str,
    project_version: &str,
    sbom_format: SbomDocumentFormat,
    components: Vec<SbomComponent>,
    vex_statements: Vec<VexStatement>,
    signing_key: &SigningKey,
) -> CsafVexAttestation {
    let comps_json = serde_json::to_string(&components).unwrap_or_default();
    let vex_json = serde_json::to_string(&vex_statements).unwrap_or_default();
    let material = format!(
        "CSAF-2.0:{project_name}:{project_version}:{sbom_format:?}:{comps_json}:{vex_json}"
    );
    let attestation_blake3 = blake3::hash(material.as_bytes()).to_hex().to_string();

    let verifying_key = signing_key.verifying_key();
    let sig: Signature = signing_key.sign(attestation_blake3.as_bytes());

    CsafVexAttestation {
        csaf_version: "2.0".into(),
        profile: "csaf_vex".into(),
        project_name: project_name.into(),
        project_version: project_version.into(),
        sbom_format,
        components,
        vex_statements,
        attestation_blake3,
        ed25519_pubkey_hex: hex::encode(verifying_key.to_bytes()),
        ed25519_sig_hex: hex::encode(sig.to_bytes()),
    }
}

impl CsafVexAttestation {
    /// Verify the `BLAKE3` digest and `Ed25519` signature against an explicitly trusted verifying key.
    pub fn verify_signature_with_trusted_key(&self, trusted_key: &VerifyingKey) -> bool {
        let comps_json = serde_json::to_string(&self.components).unwrap_or_default();
        let vex_json = serde_json::to_string(&self.vex_statements).unwrap_or_default();
        let material = format!(
            "CSAF-2.0:{}:{}:{:?}:{}:{}",
            self.project_name, self.project_version, self.sbom_format, comps_json, vex_json
        );
        let expected_hash = blake3::hash(material.as_bytes()).to_hex().to_string();
        if expected_hash != self.attestation_blake3 {
            return false;
        }
        let Ok(sig_bytes) = hex::decode(&self.ed25519_sig_hex) else {
            return false;
        };
        let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
            return false;
        };
        let sig = Signature::from_bytes(&sig_arr);
        trusted_key.verify(self.attestation_blake3.as_bytes(), &sig).is_ok()
    }

    /// Verify internal digest/signature consistency only; this does not establish external trust.
    pub fn verify_signature(&self) -> bool {
        let Ok(pk_bytes) = hex::decode(&self.ed25519_pubkey_hex) else {
            return false;
        };
        let Ok(pk_arr): Result<[u8; 32], _> = pk_bytes.try_into() else {
            return false;
        };
        let Ok(vk) = VerifyingKey::from_bytes(&pk_arr) else {
            return false;
        };
        self.verify_signature_with_trusted_key(&vk)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::process::Command;

    #[test]
    fn test_cyclonedx_spdx_parsing_and_csaf_2_0_vex_ed25519_signature() {
        let cdx = r#"{
            "bomFormat": "CycloneDX",
            "specVersion": "1.6",
            "components": [
                {"name": "lokahi-gate", "version": "0.2.0", "purl": "pkg:cargo/lokahi-gate@0.2.0"},
                {"name": "arniko-audit", "version": "0.2.0", "purl": "pkg:cargo/arniko-audit@0.2.0"}
            ]
        }"#;
        let (fmt, comps) = parse_sbom_document(cdx).unwrap();
        assert_eq!(fmt, SbomDocumentFormat::CycloneDx1_6);
        assert_eq!(comps.len(), 2);

        let spdx = r#"{
            "spdxVersion": "SPDX-3.0",
            "packages": [
                {"name": "dirgha-core", "versionInfo": "0.2.0", "licenseConcluded": "MIT OR Apache-2.0"}
            ]
        }"#;
        let (spdx_fmt, spdx_comps) = parse_sbom_document(spdx).unwrap();
        assert_eq!(spdx_fmt, SbomDocumentFormat::Spdx3_0);
        assert_eq!(spdx_comps.len(), 1);

        let dtrack_payload = build_dependency_track_bom_payload("dirgha-kernel", "0.2.0", true, cdx);
        assert_eq!(dtrack_payload["projectName"], "dirgha-kernel");

        let vex = vec![VexStatement {
            vulnerability_id: "CVE-2026-4091".into(),
            cwe_id: "CWE-295".into(),
            product_purl: "pkg:cargo/lokahi-gate@0.2.0".into(),
            status: VexStatus::Fixed,
            justification: Some(VexJustification::SymbolicAstPatchApplied),
            remediation_detail: "Patched via ARNIKO-AST-CWE295-TLS-STRICT".into(),
        }];

        let signing_key = SigningKey::from_bytes(&[7u8; 32]);
        let attestation = generate_csaf_2_0_vex_attestation(
            "dirgha-kernel",
            "0.2.0",
            fmt,
            comps,
            vex,
            &signing_key,
        );
        assert_eq!(attestation.profile, "csaf_vex");
        assert!(attestation.verify_signature());
        assert!(attestation.verify_signature_with_trusted_key(&signing_key.verifying_key()));
        assert!(!attestation.verify_signature_with_trusted_key(&SigningKey::from_bytes(&[8u8; 32]).verifying_key()));
        let mut tampered = attestation.clone();
        tampered.project_name = "tampered".into();
        assert!(!tampered.verify_signature());

        let cargo_lock = r#"
[[package]]
name = "lokahi-gate"
version = "0.2.0"

[[package]]
name = "dirgha-core"
version = "0.2.0"
"#;
        let parsed_cargo = parse_lockfile_to_components(cargo_lock);
        assert_eq!(parsed_cargo.len(), 2);
        assert_eq!(parsed_cargo[0].purl, "pkg:cargo/lokahi-gate@0.2.0");

        let pkg_lock = r#"{
            "name": "dirgha",
            "packages": {
                "node_modules/commander": { "version": "12.1.0", "license": "MIT" }
            }
        }"#;
        let parsed_npm = parse_lockfile_to_components(pkg_lock);
        assert_eq!(parsed_npm.len(), 1);
        assert_eq!(parsed_npm[0].purl, "pkg:npm/commander@12.1.0");
    }

    fn make_key_private(path: &Path) {
        #[cfg(windows)]
        dirgha_core::harden_private_paths(&[path.to_path_buf()], &[]).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
        }
    }

    fn key_test_root(label: &str) -> std::path::PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "dirgha-dtrack-{label}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(root.join("workspace")).unwrap();
        fs::create_dir_all(root.join("external")).unwrap();
        root
    }

    #[test]
    fn external_signing_key_is_required_private_and_confined_outside_workspace() {
        let root = key_test_root("key-test");
        let workspace = root.join("workspace");
        let external = root.join("external");

        let signing_key = SigningKey::from_bytes(&[9u8; 32]);
        let external_key = external.join("dtrack.key");
        fs::write(&external_key, hex::encode(signing_key.to_bytes())).unwrap();
        make_key_private(&external_key);
        let loaded = load_external_signing_key(&external_key, &workspace).unwrap();
        assert_eq!(loaded.to_bytes(), signing_key.to_bytes());

        let workspace_key = workspace.join("dtrack.key");
        fs::write(&workspace_key, hex::encode(signing_key.to_bytes())).unwrap();
        let error = load_external_signing_key(&workspace_key, &workspace).unwrap_err();
        assert!(error.contains("outside the workspace"));

        let error = load_external_signing_key(&external.join("missing.key"), &workspace).unwrap_err();
        assert!(error.contains("unavailable"));

        let directory_key = external.join("directory.key");
        fs::create_dir(&directory_key).unwrap();
        let error = load_external_signing_key(&directory_key, &workspace).unwrap_err();
        assert!(
            error.contains("regular file") || error.contains("unavailable"),
            "{error}"
        );

        fs::write(&external_key, "0".repeat(257)).unwrap();
        let error = load_external_signing_key(&external_key, &workspace).unwrap_err();
        assert!(error.contains("too large"), "{error}");

        for size in [31, 33] {
            fs::write(&external_key, hex::encode(vec![19u8; size])).unwrap();
            let error = load_external_signing_key(&external_key, &workspace).unwrap_err();
            assert!(error.contains("exactly 32 bytes"), "{error}");
        }
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(windows)]
    #[test]
    fn external_signing_key_rejects_permissive_windows_acl() {
        let root = key_test_root("key-acl-test");
        let workspace = root.join("workspace");
        let external_key = root.join("external/dtrack.key");
        let signing_key = SigningKey::from_bytes(&[10u8; 32]);
        fs::write(&external_key, hex::encode(signing_key.to_bytes())).unwrap();

        let system_root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let status = Command::new(std::path::PathBuf::from(system_root).join("System32/icacls.exe"))
            .arg(&external_key)
            .arg("/grant:r")
            .arg("*S-1-1-0:(F)")
            .status()
            .unwrap();
        assert!(status.success());

        let error = load_external_signing_key(&external_key, &workspace).unwrap_err();
        assert!(error.contains("permissions rejected"), "{error}");

        make_key_private(&external_key);
        let loaded = load_external_signing_key(&external_key, &workspace).unwrap();
        assert_eq!(loaded.to_bytes(), signing_key.to_bytes());
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn external_signing_key_rejects_group_or_other_readable_file() {
        use std::os::unix::fs::PermissionsExt;

        let root = key_test_root("key-mode-test");
        let workspace = root.join("workspace");
        let external_key = root.join("external/dtrack.key");
        let signing_key = SigningKey::from_bytes(&[11u8; 32]);
        fs::write(&external_key, hex::encode(signing_key.to_bytes())).unwrap();

        for mode in [0o640, 0o604, 0o644] {
            fs::set_permissions(&external_key, fs::Permissions::from_mode(mode)).unwrap();
            let error = load_external_signing_key(&external_key, &workspace).unwrap_err();
            assert!(error.contains("permissions"), "mode {mode:o}: {error}");
        }

        make_key_private(&external_key);
        assert_eq!(
            load_external_signing_key(&external_key, &workspace)
                .unwrap()
                .to_bytes(),
            signing_key.to_bytes()
        );
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn external_signing_key_rejects_non_current_user_owner() {
        use std::os::unix::io::AsRawFd;

        if unsafe { libc::geteuid() } != 0 {
            eprintln!("skipping non-owner test: chown requires root");
            return;
        }

        let root = key_test_root("key-owner-test");
        let workspace = root.join("workspace");
        let external_key = root.join("external/dtrack.key");
        fs::write(
            &external_key,
            hex::encode(SigningKey::from_bytes(&[12u8; 32]).to_bytes()),
        )
        .unwrap();
        make_key_private(&external_key);

        let file = fs::OpenOptions::new().read(true).open(&external_key).unwrap();
        let unchanged_group = (-1_i32) as libc::gid_t;
        let status = unsafe { libc::fchown(file.as_raw_fd(), 1, unchanged_group) };
        assert_eq!(status, 0, "fchown failed: {}", std::io::Error::last_os_error());
        drop(file);

        let error = load_external_signing_key(&external_key, &workspace).unwrap_err();
        assert!(error.contains("owned by the current user"), "{error}");
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn external_signing_key_rejects_parent_symlink_substitution() {
        let root = key_test_root("key-parent-link-test");
        let workspace = root.join("workspace");
        let external = root.join("external");
        let external_key = external.join("dtrack.key");
        fs::write(
            &external_key,
            hex::encode(SigningKey::from_bytes(&[13u8; 32]).to_bytes()),
        )
        .unwrap();
        make_key_private(&external_key);
        let approved_key = fs::canonicalize(&external_key).unwrap();
        let workspace = fs::canonicalize(&workspace).unwrap();
        let approved_location = approve_signing_key_location(&approved_key).unwrap();

        fs::rename(&external, root.join("external-original")).unwrap();
        let redirected = root.join("redirected");
        fs::create_dir_all(&redirected).unwrap();
        let redirected_key = redirected.join("dtrack.key");
        fs::write(
            &redirected_key,
            hex::encode(SigningKey::from_bytes(&[14u8; 32]).to_bytes()),
        )
        .unwrap();
        make_key_private(&redirected_key);
        // The loader walks every path component with O_NOFOLLOW, so it rejects a path under a
        // symlinked directory. On macOS $TMPDIR sits under /var, itself a symlink to
        // /private/var, so the raw test path was rejected before the substitution under test
        // was even reached. Canonicalise, as the approved key and workspace already are.
        let redirected_key = fs::canonicalize(&redirected_key).unwrap();
        std::os::unix::fs::symlink(&redirected, &external).unwrap();

        let error = load_signing_key_from_approved_path(&approved_key, &workspace).unwrap_err();
        assert!(error.contains("unavailable"), "{error}");

        let redirected_file = open_signing_key_file(&redirected_key).unwrap();
        let error = verify_signing_key_handle_location(
            &redirected_file,
            &approved_location,
            &approved_key,
            &workspace,
        )
        .unwrap_err();
        assert!(error.contains("location/identity"), "{error}");
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(windows)]
    #[test]
    fn external_signing_key_rejects_parent_junction_substitution() {
        let root = key_test_root("key-parent-junction-test");
        let workspace = root.join("workspace");
        let external = root.join("external");
        let external_key = external.join("dtrack.key");
        fs::write(
            &external_key,
            hex::encode(SigningKey::from_bytes(&[15u8; 32]).to_bytes()),
        )
        .unwrap();
        make_key_private(&external_key);
        let approved_key = fs::canonicalize(&external_key).unwrap();
        let workspace = fs::canonicalize(&workspace).unwrap();

        fs::rename(&external, root.join("external-original")).unwrap();
        let redirected = root.join("redirected");
        fs::create_dir_all(&redirected).unwrap();
        fs::write(
            redirected.join("dtrack.key"),
            hex::encode(SigningKey::from_bytes(&[16u8; 32]).to_bytes()),
        )
        .unwrap();
        make_key_private(&redirected.join("dtrack.key"));

        let status = Command::new("cmd.exe")
            .args(["/D", "/S", "/C", "mklink", "/J"])
            .arg(&external)
            .arg(&redirected)
            .status()
            .unwrap();
        if !status.success() {
            eprintln!("skipping parent-junction test: mklink /J is unavailable");
            let _ = fs::remove_dir_all(&root);
            return;
        }

        let error = load_signing_key_from_approved_path(&approved_key, &workspace).unwrap_err();
        assert!(error.contains("reparse point"), "{error}");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn external_signing_key_rejects_windows_handle_identity_substitution() {
        let root = key_test_root("key-identity-test");
        let workspace = root.join("workspace");
        let external_key = root.join("external/dtrack.key");
        fs::write(
            &external_key,
            hex::encode(SigningKey::from_bytes(&[17u8; 32]).to_bytes()),
        )
        .unwrap();
        make_key_private(&external_key);
        let approved_key = fs::canonicalize(&external_key).unwrap();
        let workspace = fs::canonicalize(&workspace).unwrap();
        let approved_location = approve_signing_key_location(&approved_key).unwrap();

        let replacement_key = root.join("external/replacement.key");
        fs::write(
            &replacement_key,
            hex::encode(SigningKey::from_bytes(&[18u8; 32]).to_bytes()),
        )
        .unwrap();
        make_key_private(&replacement_key);
        fs::rename(&approved_key, root.join("external/original.key")).unwrap();
        fs::rename(&replacement_key, &approved_key).unwrap();

        let substituted_file = open_signing_key_file(&approved_key).unwrap();
        let error = verify_signing_key_handle_location(
            &substituted_file,
            &approved_location,
            &approved_key,
            &workspace,
        )
        .unwrap_err();
        assert!(error.contains("location/identity"), "{error}");
        drop(substituted_file);
        drop(approved_location);
        let _ = fs::remove_dir_all(&root);
    }
}
