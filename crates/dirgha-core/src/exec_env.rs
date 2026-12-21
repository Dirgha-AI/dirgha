//! Launcher / AppImage environment scrub (`dirgha.exec-env/v1`).
//!
//! The Linux AppImage `AppRun` (linuxdeploy gtk hook) exports `PYTHONHOME`,
//! `PYTHONPATH`, `LD_LIBRARY_PATH`, `PATH` and GTK module paths that point
//! into the mounted `squashfs-root`. The frozen Python sidecar does not need
//! them, but every child tool it spawns inherits them — so a user's own
//! `python3` fails to find its standard library and system binaries resolve
//! bundled libraries. This module is the single Rust implementation of the
//! scrub rules; it returns a delta instead of mutating a process, so callers
//! can apply either the complete delta or nothing.
//!
//! Semantics (pinned by `fixtures/exec-env/launcher-scrub-v1.json`):
//!
//! 1. `PYTHONHOME`, `PYTHONPATH`, `PYTHONSTARTUP` are always removed when
//!    present, AppImage or not.
//! 2. `PATH`, `LD_LIBRARY_PATH`, `XDG_DATA_DIRS` are split on the supplied
//!    path separator (`:` POSIX, `;` Windows). Empty entries and
//!    AppImage-scoped entries are dropped. The variable is removed when
//!    nothing remains, rewritten when the filtered value differs from the
//!    input, and left out of the delta (inherited) when unchanged. An empty
//!    input value is left untouched.
//! 3. The eight AppImage-scoped GTK/GLib variables are removed only when
//!    non-empty and AppImage-scoped.
//! 4. An entry is AppImage-scoped when it contains `squashfs-root`, contains
//!    `/.mount_`, equals `appdir` after trimming trailing `/`, or starts
//!    with `appdir` followed by `/`. Matching is boundary-exact: a sibling
//!    such as `/tmp/app.AppDir2` is a host path and is kept.
//!
//! The delta lists only keys present in the input: `remove` is sorted, and
//! `set` is a `BTreeMap` so serialized keys are sorted as well.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Wire schema tag for the `scrub-env` JSON contract.
pub const EXEC_ENV_SCHEMA: &str = "dirgha.exec-env/v1";

/// Variables removed unconditionally so spawned tools never inherit the
/// sidecar's interpreter setup.
pub const INTERPRETER_VARS: [&str; 3] = ["PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP"];

/// Path-list variables filtered entry by entry.
pub const PATH_LIST_VARS: [&str; 3] = ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS"];

/// GTK/GLib variables removed only when their value is AppImage-scoped.
pub const APPIMAGE_SCOPED_VARS: [&str; 8] = [
    "GTK_DATA_PREFIX",
    "GTK_EXE_PREFIX",
    "GTK_PATH",
    "GTK_IM_MODULE_FILE",
    "GDK_PIXBUF_MODULE_FILE",
    "GSETTINGS_SCHEMA_DIR",
    "GI_TYPELIB_PATH",
    "GIO_MODULE_DIR",
];

/// The environment change a scrub asks the caller to apply.
///
/// `remove` lists keys to delete (sorted). `set` lists keys whose value must
/// be rewritten (sorted by key via `BTreeMap`). Any key in neither list stays
/// inherited with its original value.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScrubDelta {
    pub remove: Vec<String>,
    pub set: BTreeMap<String, String>,
}

/// True when `value` is empty or points into an AppImage mount / extracted
/// AppDir. `appdir` is the launcher directory as the caller knows it; an
/// empty or absent appdir still lets `squashfs-root` / `/.mount_` match.
pub fn is_appimage_path(value: &str, appdir: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    if value.contains("squashfs-root") || value.contains("/.mount_") {
        return true;
    }
    let appdir = appdir.trim_end_matches('/');
    if appdir.is_empty() {
        return false;
    }
    value == appdir
        || value
            .strip_prefix(appdir)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Compute the launcher environment scrub delta for `env`.
///
/// `appdir` is the AppImage mount directory (`APPDIR`); pass `None` or an
/// empty string when not running from an AppImage. `path_separator` is `:`
/// on POSIX and `;` on Windows.
pub fn scrub_launcher_env(
    env: &BTreeMap<String, String>,
    appdir: Option<&str>,
    path_separator: char,
) -> ScrubDelta {
    let appdir = appdir.unwrap_or("");
    let separator = path_separator.to_string();
    let mut remove = Vec::new();
    let mut set = BTreeMap::new();

    for name in INTERPRETER_VARS {
        if env.contains_key(name) {
            remove.push(name.to_string());
        }
    }

    for name in PATH_LIST_VARS {
        let Some(raw) = env.get(name) else {
            continue;
        };
        if raw.is_empty() {
            continue;
        }
        let kept: Vec<&str> = raw
            .split(path_separator)
            .filter(|part| !part.is_empty() && !is_appimage_path(part, appdir))
            .collect();
        if kept.is_empty() {
            remove.push(name.to_string());
        } else {
            let filtered = kept.join(separator.as_str());
            if filtered != *raw {
                set.insert(name.to_string(), filtered);
            }
        }
    }

    for name in APPIMAGE_SCOPED_VARS {
        if let Some(value) = env.get(name) {
            if !value.is_empty() && is_appimage_path(value, appdir) {
                remove.push(name.to_string());
            }
        }
    }

    remove.sort();
    ScrubDelta { remove, set }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn env_of(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    #[test]
    fn removes_interpreter_vars_even_without_appdir() {
        let env = env_of(&[
            ("PATH", "/usr/bin:/bin"),
            ("PYTHONHOME", "/opt/python"),
            ("PYTHONPATH", ""),
            ("PYTHONSTARTUP", "/opt/python/startup.py"),
        ]);
        let delta = scrub_launcher_env(&env, None, ':');
        assert_eq!(
            delta.remove,
            vec!["PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP"]
        );
        assert!(delta.set.is_empty());
    }

    #[test]
    fn absent_interpreter_vars_are_not_in_the_delta() {
        let env = env_of(&[("PATH", "/usr/bin")]);
        let delta = scrub_launcher_env(&env, Some("/tmp/app.AppDir"), ':');
        assert!(delta.remove.is_empty());
        assert!(delta.set.is_empty());
    }

    #[test]
    fn filters_bundled_path_entries_and_keeps_host_entries() {
        let env = env_of(&[
            (
                "PATH",
                "/tmp/app.AppDir/bin:/usr/local/bin:/tmp/app-other/bin:/usr/bin",
            ),
            ("LD_LIBRARY_PATH", "/tmp/.mount_abc/lib:/usr/lib"),
            ("XDG_DATA_DIRS", "/usr/local/share:/usr/share"),
        ]);
        let delta = scrub_launcher_env(&env, Some("/tmp/app.AppDir"), ':');
        assert!(delta.remove.is_empty());
        assert_eq!(
            delta.set.get("PATH").map(String::as_str),
            Some("/usr/local/bin:/tmp/app-other/bin:/usr/bin")
        );
        assert_eq!(
            delta.set.get("LD_LIBRARY_PATH").map(String::as_str),
            Some("/usr/lib")
        );
        // Unchanged host value stays inherited rather than re-exported.
        assert!(!delta.set.contains_key("XDG_DATA_DIRS"));
    }

    #[test]
    fn removes_path_list_vars_when_all_entries_are_bundled() {
        let env = env_of(&[
            ("PATH", "/tmp/app.AppDir/bin:/home/user/squashfs-root/bin"),
            ("LD_LIBRARY_PATH", "/opt/squashfs-root/lib"),
            ("XDG_DATA_DIRS", "/tmp/.mount_abc/share"),
        ]);
        let delta = scrub_launcher_env(&env, Some("/tmp/app.AppDir"), ':');
        assert_eq!(delta.remove, vec!["LD_LIBRARY_PATH", "PATH", "XDG_DATA_DIRS"]);
        assert!(delta.set.is_empty());
    }

    #[test]
    fn appdir_matching_is_boundary_exact_and_trims_trailing_slash() {
        let env = env_of(&[
            (
                "PATH",
                "/tmp/app.AppDir/bin:/tmp/app.AppDir:/tmp/app-other/bin:/tmp/app.AppDir2/bin:/usr/bin",
            ),
            ("GTK_DATA_PREFIX", "/tmp/app.AppDir2"),
            ("GTK_PATH", "/tmp/app.AppDir2/lib/gtk-3.0"),
            ("GTK_EXE_PREFIX", "/usr"),
        ]);
        let delta = scrub_launcher_env(&env, Some("/tmp/app.AppDir/"), ':');
        assert!(delta.remove.is_empty());
        assert_eq!(
            delta.set.get("PATH").map(String::as_str),
            Some("/tmp/app-other/bin:/tmp/app.AppDir2/bin:/usr/bin")
        );
    }

    #[test]
    fn drops_empty_path_entries_but_leaves_empty_values_untouched() {
        let env = env_of(&[
            ("PATH", ":/usr/bin::/tmp/.mount_abc/bin:"),
            ("LD_LIBRARY_PATH", ""),
            ("XDG_DATA_DIRS", "/usr/share:"),
            ("PYTHONHOME", ""),
            ("GTK_PATH", ""),
        ]);
        let delta = scrub_launcher_env(&env, Some("/tmp/.mount_abc"), ':');
        assert_eq!(delta.remove, vec!["PYTHONHOME"]);
        assert_eq!(
            delta.set.get("PATH").map(String::as_str),
            Some("/usr/bin")
        );
        assert_eq!(
            delta.set.get("XDG_DATA_DIRS").map(String::as_str),
            Some("/usr/share")
        );
        assert!(!delta.set.contains_key("LD_LIBRARY_PATH"));
        assert!(!delta.remove.iter().any(|name| name == "LD_LIBRARY_PATH"));
        assert!(!delta.remove.iter().any(|name| name == "GTK_PATH"));
    }

    #[test]
    fn removes_scoped_gtk_vars_only_when_non_empty_and_scoped() {
        let env = env_of(&[
            ("GTK_DATA_PREFIX", "/tmp/.mount_abc/usr"),
            ("GTK_EXE_PREFIX", "/usr"),
            ("GTK_PATH", "/opt/squashfs-root/lib/gtk-3.0"),
            ("GTK_IM_MODULE_FILE", "/usr/lib/gtk-3.0/immodules.cache"),
            ("GDK_PIXBUF_MODULE_FILE", "/tmp/app.AppDir/lib/loaders.cache"),
            ("GSETTINGS_SCHEMA_DIR", "/usr/share/glib-2.0/schemas"),
            ("GI_TYPELIB_PATH", "/tmp/app.AppDir/usr/lib/girepository-1.0"),
            ("GIO_MODULE_DIR", "/tmp/app.AppDir/usr/lib/gio/modules"),
        ]);
        let delta = scrub_launcher_env(&env, Some("/tmp/app.AppDir"), ':');
        assert_eq!(
            delta.remove,
            vec![
                "GDK_PIXBUF_MODULE_FILE",
                "GIO_MODULE_DIR",
                "GI_TYPELIB_PATH",
                "GTK_DATA_PREFIX",
                "GTK_PATH",
            ]
        );
        assert!(delta.set.is_empty());
    }

    #[test]
    fn respects_the_supplied_path_separator() {
        let env = env_of(&[
            ("PATH", "C:/app.AppDir/bin;C:/Program Files/Dirgha/bin;C:/Windows/System32"),
            ("PYTHONHOME", "C:/app.AppDir/python"),
            ("GTK_PATH", "C:/app.AppDir/lib/gtk-3.0"),
        ]);
        let delta = scrub_launcher_env(&env, Some("C:/app.AppDir"), ';');
        assert_eq!(delta.remove, vec!["GTK_PATH", "PYTHONHOME"]);
        assert_eq!(
            delta.set.get("PATH").map(String::as_str),
            Some("C:/Program Files/Dirgha/bin;C:/Windows/System32")
        );

        // With ':' the same-looking value is two entries: the bundled
        // appdir entry is dropped and PATH is rewritten to the rest. The
        // separator, not the platform, decides the split (a var is removed
        // only when every entry is bundled - see
        // removes_path_list_vars_when_all_entries_are_bundled).
        let colon_env = env_of(&[
            ("PATH", "/app.AppDir/bin:/usr/bin"),
            ("PYTHONHOME", "/app.AppDir/python"),
        ]);
        let posix = scrub_launcher_env(&colon_env, Some("/app.AppDir"), ':');
        assert!(!posix.remove.iter().any(|name| name == "PATH"));
        assert_eq!(posix.set.get("PATH").map(String::as_str), Some("/usr/bin"));
    }

    #[test]
    fn recognises_squashfs_root_and_mount_prefix_without_appdir() {
        let env = env_of(&[
            ("PATH", "/usr/bin:/opt/squashfs-root/usr/bin"),
            ("LD_LIBRARY_PATH", "/opt/squashfs-root/usr/lib:/usr/lib"),
            ("GTK_DATA_PREFIX", "/opt/squashfs-root/usr"),
            ("GTK_PATH", "/usr/lib/x86_64-linux-gnu/gtk-3.0"),
        ]);
        let delta = scrub_launcher_env(&env, None, ':');
        assert_eq!(delta.remove, vec!["GTK_DATA_PREFIX"]);
        assert_eq!(
            delta.set.get("PATH").map(String::as_str),
            Some("/usr/bin")
        );
        assert_eq!(
            delta.set.get("LD_LIBRARY_PATH").map(String::as_str),
            Some("/usr/lib")
        );
        assert!(!delta.remove.iter().any(|name| name == "GTK_PATH"));
    }

    /// Shared corpus: `fixtures/exec-env/launcher-scrub-v1.json`.
    const PARITY_FIXTURE: &str = include_str!("../../../fixtures/exec-env/launcher-scrub-v1.json");

    #[test]
    fn matches_all_fixture_cases() {
        let fixture: Value =
            serde_json::from_str(PARITY_FIXTURE).expect("parity fixture must be valid JSON");
        assert_eq!(
            fixture["schema"].as_str(),
            Some(EXEC_ENV_SCHEMA),
            "unexpected parity fixture schema"
        );
        let cases = fixture["cases"]
            .as_array()
            .expect("parity fixture must contain a cases array");
        assert_eq!(cases.len(), 7, "the parity corpus has seven cases");

        for case in cases {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let appdir = case["appdir"].as_str().unwrap_or_default();
            let separator = case["pathSeparator"]
                .as_str()
                .and_then(|value| value.chars().next())
                .unwrap_or(':');
            let env: BTreeMap<String, String> = case["env"]
                .as_object()
                .unwrap_or_else(|| panic!("{name}: env must be an object"))
                .iter()
                .map(|(key, value)| {
                    (
                        key.clone(),
                        value
                            .as_str()
                            .unwrap_or_else(|| panic!("{name}: env value for {key} must be a string"))
                            .to_string(),
                    )
                })
                .collect();
            let expected = &case["expected"];
            let expected_remove: Vec<String> = expected["remove"]
                .as_array()
                .unwrap_or_else(|| panic!("{name}: expected.remove must be an array"))
                .iter()
                .map(|key| {
                    key.as_str()
                        .unwrap_or_else(|| panic!("{name}: removed keys must be strings"))
                        .to_string()
                })
                .collect();
            let expected_set: BTreeMap<String, String> = expected["set"]
                .as_object()
                .unwrap_or_else(|| panic!("{name}: expected.set must be an object"))
                .iter()
                .map(|(key, value)| {
                    (
                        key.clone(),
                        value
                            .as_str()
                            .unwrap_or_else(|| panic!("{name}: set value for {key} must be a string"))
                            .to_string(),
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
}
