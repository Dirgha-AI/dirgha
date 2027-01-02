use crate::sidecar::BridgeError;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

const MAX_FILENAME_CHARS: usize = 120;

/// Where the save dialog opens: the user's Downloads folder when the platform
/// has one, else the home folder. Never the app's install directory.
pub(crate) fn default_export_dir(
    downloads: Option<PathBuf>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    downloads.or(home)
}

/// Reduce a suggested handoff file name to one safe path segment ending in
/// `.json`. The dialog still owns the final destination; this only seeds the
/// file-name field.
pub(crate) fn handoff_file_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let mut cleaned: String = base
        .chars()
        .map(|c| if c.is_control() || c == ':' { '_' } else { c })
        .collect();
    cleaned = cleaned.trim().trim_start_matches('.').to_string();
    if cleaned.is_empty() {
        cleaned = "dirgha-handoff".to_string();
    }
    if cleaned.chars().count() > MAX_FILENAME_CHARS {
        cleaned = cleaned.chars().take(MAX_FILENAME_CHARS).collect();
    }
    if !cleaned.to_ascii_lowercase().ends_with(".json") {
        cleaned.push_str(".json");
    }
    cleaned
}

fn write_bundle(path: &Path, text: &str) -> Result<(), BridgeError> {
    let mut options = OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|error| {
        BridgeError::new(
            "HANDOFF_EXPORT_FAILED",
            format!("failed to create the handoff file: {error}"),
            true,
        )
    })?;
    file.write_all(text.as_bytes()).map_err(|error| {
        BridgeError::new(
            "HANDOFF_EXPORT_FAILED",
            format!("failed to write the handoff file: {error}"),
            true,
        )
    })?;
    file.sync_all().map_err(|error| {
        BridgeError::new(
            "HANDOFF_EXPORT_FAILED",
            format!("failed to flush the handoff file: {error}"),
            true,
        )
    })?;
    Ok(())
}

fn export_handoff_blocking(
    app: AppHandle,
    text: String,
    filename: String,
) -> Result<Option<String>, BridgeError> {
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Save session handoff")
        .set_file_name(handoff_file_name(&filename))
        .add_filter("Dirgha handoff", &["json"]);
    if let Some(dir) = default_export_dir(app.path().download_dir().ok(), app.path().home_dir().ok())
    {
        dialog = dialog.set_directory(dir);
    }
    let Some(selected) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let path = selected.into_path().map_err(|error| {
        BridgeError::new(
            "HANDOFF_EXPORT_FAILED",
            format!("the selected handoff path is invalid: {error}"),
            false,
        )
    })?;
    write_bundle(&path, &text)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Save the open session's handoff bundle to a dialog-chosen path.
/// Returns `None` when the user cancels, else the written path.
#[tauri::command]
pub(crate) async fn export_handoff(
    app: AppHandle,
    text: String,
    filename: String,
) -> Result<Option<String>, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || export_handoff_blocking(app, text, filename))
        .await
        .map_err(|error| {
            BridgeError::new(
                "HANDOFF_EXPORT_FAILED",
                format!("handoff export task failed: {error}"),
                true,
            )
        })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_dir_prefers_downloads_then_home() {
        let downloads = Some(PathBuf::from("/home/u/Downloads"));
        let home = Some(PathBuf::from("/home/u"));
        assert_eq!(default_export_dir(downloads, home.clone()), Some(PathBuf::from("/home/u/Downloads")));
        assert_eq!(default_export_dir(None, home.clone()), Some(PathBuf::from("/home/u")));
        assert_eq!(default_export_dir(None, None), None);
    }

    #[test]
    fn file_name_is_one_safe_json_segment() {
        assert_eq!(handoff_file_name("dirgha-handoff-a.json"), "dirgha-handoff-a.json");
        assert_eq!(handoff_file_name("../../etc/passwd"), "passwd.json");
        assert_eq!(handoff_file_name("C:\\Windows\\evil.json"), "evil.json");
        assert_eq!(handoff_file_name("...."), "dirgha-handoff.json");
        assert_eq!(handoff_file_name("notes"), "notes.json");
    }

    #[test]
    fn long_names_keep_the_json_suffix() {
        let name = handoff_file_name(&"x".repeat(400));
        assert!(name.ends_with("xxxxxxxx.json"));
        assert!(name.chars().count() <= MAX_FILENAME_CHARS + 5);
    }
}
