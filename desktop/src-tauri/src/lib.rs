mod agent_mailbox;
mod browser_bridge;
mod diagnostics;
mod extensions;
mod handoff;
mod local_models;
mod lsp;
mod notifications;
mod science_runs;
mod sidecar;
mod sso;

use agent_mailbox::run_agent_cli;
use diagnostics::export_report;
use serde_json::Value;
use sidecar::{BridgeError, RpcBridge, SidecarStatus};
use std::sync::Arc;
use tauri::{Manager, State};

#[tauri::command]
async fn rpc_request(
    bridge: State<'_, Arc<RpcBridge>>,
    method: String,
    params: Value,
) -> Result<Value, BridgeError> {
    let bridge = Arc::clone(bridge.inner());
    tauri::async_runtime::spawn_blocking(move || bridge.request(&method, params))
        .await
        .map_err(|error| {
            BridgeError::new(
                "BRIDGE_TASK_FAILED",
                format!("RPC bridge task failed: {error}"),
                true,
            )
        })?
}

/// Run the `dirgha agent ...` CLI for the desktop agent panel (dirgha-M20).
/// The argument is an argv array, never a shell string; see
/// `agent_mailbox.rs` for the validation shape.
#[tauri::command]
async fn agent_cli(argv: Vec<String>) -> Result<agent_mailbox::AgentCliOutput, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || run_agent_cli(argv))
        .await
        .map_err(|error| {
            BridgeError::new(
                "BRIDGE_TASK_FAILED",
                format!("agent CLI task failed: {error}"),
                true,
            )
        })?
}

/// List `<root>/<task>/<run>/receipt.json` (dirgha-M37). Read-only; see
/// `science_runs.rs` for the confinement rules.
#[tauri::command]
async fn science_runs_list(
    root: String,
) -> Result<Vec<science_runs::ScienceRunEntry>, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || science_runs::list_runs(&root))
        .await
        .map_err(|error| {
            BridgeError::new(
                "BRIDGE_TASK_FAILED",
                format!("science runs list task failed: {error}"),
                true,
            )
        })?
}

/// Read one run's fixed manifest/receipt/events files (dirgha-M37).
#[tauri::command]
async fn science_runs_detail(
    root: String,
    task: String,
    run: String,
) -> Result<science_runs::ScienceRunDetail, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || science_runs::read_run(&root, &task, &run))
        .await
        .map_err(|error| {
            BridgeError::new(
                "BRIDGE_TASK_FAILED",
                format!("science run detail task failed: {error}"),
                true,
            )
        })?
}

/// Read one run's fixed evidence files (dirgha-M39). Read-only; the
/// allowlist and confinement live in `science_runs.rs`.
#[tauri::command]
async fn science_runs_evidence(
    root: String,
    task: String,
    run: String,
) -> Result<science_runs::ScienceEvidence, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || science_runs::read_evidence(&root, &task, &run))
        .await
        .map_err(|error| {
            BridgeError::new(
                "BRIDGE_TASK_FAILED",
                format!("science evidence task failed: {error}"),
                true,
            )
        })?
}

/// Run the allowlisted `science verify <run>` / `science problems list`
/// (dirgha-M37). argv is an array; see `science_runs.rs` for the allowlist.
#[tauri::command]
async fn science_cli(
    root: String,
    argv: Vec<String>,
) -> Result<agent_mailbox::AgentCliOutput, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || science_runs::run_science_cli(&root, argv))
        .await
        .map_err(|error| {
            BridgeError::new(
                "BRIDGE_TASK_FAILED",
                format!("science CLI task failed: {error}"),
                true,
            )
        })?
}

#[tauri::command]
fn sidecar_status(bridge: State<'_, Arc<RpcBridge>>) -> SidecarStatus {
    bridge.status()
}

#[tauri::command]
async fn sidecar_restart(bridge: State<'_, Arc<RpcBridge>>) -> Result<SidecarStatus, BridgeError> {
    let bridge = Arc::clone(bridge.inner());
    tauri::async_runtime::spawn_blocking(move || bridge.restart())
        .await
        .map_err(|error| {
            BridgeError::new(
                "BRIDGE_TASK_FAILED",
                format!("sidecar restart task failed: {error}"),
                true,
            )
        })?
}

#[tauri::command]
async fn export_diagnostics(
    app: tauri::AppHandle,
    bridge: State<'_, Arc<RpcBridge>>,
    diagnostics: Value,
) -> Result<Option<String>, BridgeError> {
    export_report(app, bridge.status(), diagnostics).await
}

#[tauri::command]
async fn open_path(app: tauri::AppHandle, path: String) -> Result<(), BridgeError> {
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_path(path, None::<&str>).map_err(|error| {
        BridgeError::new(
            "OPEN_PATH_FAILED",
            format!("could not open the file: {error}"),
            false,
        )
    })
}

/// The `extension_registry` bridge (DESK-22). One command, one action per
/// call; see `extensions.rs` for the registry confinement and validation.
#[tauri::command]
async fn extension_registry(
    app: tauri::AppHandle,
    action: String,
    source: Option<String>,
    manifest: Option<Value>,
    path: Option<String>,
    extension_id: Option<String>,
    enabled: Option<bool>,
    acknowledged_capabilities: Option<Vec<String>>,
) -> Result<Value, BridgeError> {
    tauri::async_runtime::spawn_blocking(move || {
        extensions::dispatch(
            &app,
            &action,
            source.as_deref(),
            manifest.as_ref(),
            path.as_deref(),
            extension_id.as_deref(),
            enabled,
            acknowledged_capabilities,
        )
    })
    .await
    .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("extension registry task failed: {error}"), true))?
}

/// Spawn an allowlisted language server (argv-only, no shell). The renderer
/// names a `(command, args)` pair; anything outside the table in `lsp.rs` is
/// refused before a process is started.
#[tauri::command]
async fn lsp_spawn(
    lsp: State<'_, Arc<lsp::LspHost>>,
    command: String,
    args: Vec<String>,
    cwd: String,
) -> Result<lsp::LspSpawned, BridgeError> {
    let host = Arc::clone(lsp.inner());
    tauri::async_runtime::spawn_blocking(move || host.spawn(command, args, cwd))
        .await
        .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("LSP spawn task failed: {error}"), true))?
}

#[tauri::command]
async fn lsp_write(
    lsp: State<'_, Arc<lsp::LspHost>>,
    handle: u64,
    data: String,
) -> Result<(), BridgeError> {
    let host = Arc::clone(lsp.inner());
    tauri::async_runtime::spawn_blocking(move || host.write(handle, &data))
        .await
        .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("LSP write task failed: {error}"), true))?
}

#[tauri::command]
async fn lsp_kill(
    lsp: State<'_, Arc<lsp::LspHost>>,
    handle: u64,
) -> Result<(), BridgeError> {
    let host = Arc::clone(lsp.inner());
    tauri::async_runtime::spawn_blocking(move || host.kill(handle))
        .await
        .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("LSP kill task failed: {error}"), true))?
}

#[tauri::command]
fn lsp_shutdown_all(lsp: State<'_, Arc<lsp::LspHost>>) {
    lsp.kill_all();
}

/// Open the SSO authorization URL in the OS browser (DESK-28).
#[tauri::command]
async fn sso_open_external(app: tauri::AppHandle, url: String) -> Result<(), BridgeError> {
    tauri::async_runtime::spawn_blocking(move || sso::open_external(&app, &url))
        .await
        .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("SSO open task failed: {error}"), true))?
}

#[tauri::command]
async fn sso_listen(
    broker: State<'_, Arc<sso::SsoBroker>>,
    timeout_ms: Option<u64>,
) -> Result<sso::SsoListenerInfo, BridgeError> {
    let broker = Arc::clone(broker.inner());
    let timeout = sso::effective_timeout(timeout_ms);
    tauri::async_runtime::spawn_blocking(move || broker.listen(timeout))
        .await
        .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("SSO listen task failed: {error}"), true))?
}

#[tauri::command]
async fn sso_wait(
    broker: State<'_, Arc<sso::SsoBroker>>,
    handle: u64,
    timeout_ms: Option<u64>,
) -> Result<String, BridgeError> {
    let broker = Arc::clone(broker.inner());
    let timeout = sso::effective_timeout(timeout_ms);
    tauri::async_runtime::spawn_blocking(move || broker.wait(handle, timeout))
        .await
        .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("SSO wait task failed: {error}"), true))?
}

#[tauri::command]
async fn sso_cancel(
    broker: State<'_, Arc<sso::SsoBroker>>,
    handle: u64,
) -> Result<(), BridgeError> {
    let broker = Arc::clone(broker.inner());
    tauri::async_runtime::spawn_blocking(move || broker.cancel(handle))
        .await
        .map_err(|error| BridgeError::new("BRIDGE_TASK_FAILED", format!("SSO cancel task failed: {error}"), true))?
}

/// Host-side memory tuning applied before Tauri/WebKit start on Linux.
///
/// `MALLOC_ARENA_MAX=2` caps glibc's per-thread malloc arenas (default: up to
/// 8 * cores). Each arena reserves a 64 MiB address-space chunk and retains
/// freed pages, which inflates RSS in a process that spawns many short-lived
/// threads (Tauri async runtime, sidecar bridge, LSP/SSO workers). Two arenas
/// keep contention low while bounding that bloat.
///
/// On X11 hosts with no DRM render node (headless CI, Xvfb, software-only
/// VMs) WebKitGTK still probes GLX/EGL at startup, which loads Mesa's
/// llvmpipe and LLVM (~37 MB RSS) only to fall back to software rendering.
/// `GDK_GL=disable` skips GTK's GLX probe. On WebKitGTK 2.54+ an empty glvnd
/// vendor list (`__EGL_VENDOR_LIBRARY_FILENAMES=/dev/null`) also makes
/// WebKit's EGL probe fail fast without loading Mesa; WebKitGTK 2.52 (Ubuntu
/// 26.04) aborts the web process when EGL is unavailable, so it keeps EGL
/// and disables accelerated compositing instead. Hosts with a GPU
/// (`/dev/dri/renderD*`) and Wayland sessions keep GL.
fn linux_memory_env_defaults(
    software_gl_only: bool,
    webkit_minor: u32,
) -> Vec<(&'static str, &'static str)> {
    let mut defaults = vec![("MALLOC_ARENA_MAX", "2")];
    if software_gl_only {
        defaults.push(("GDK_GL", "disable"));
        if webkit_minor >= 54 {
            defaults.push(("__EGL_VENDOR_LIBRARY_FILENAMES", "/dev/null"));
        } else {
            defaults.push(("WEBKIT_DISABLE_COMPOSITING_MODE", "1"));
        }
    }
    defaults
}

/// True when GL probing can only reach a software renderer: no Wayland
/// session and no DRM render node on the host.
fn linux_software_gl_only(wayland_display: bool, has_render_node: bool) -> bool {
    !wayland_display && !has_render_node
}

fn has_drm_render_node<I>(names: I) -> bool
where
    I: IntoIterator<Item = String>,
{
    names.into_iter().any(|name| name.starts_with("renderD"))
}

#[cfg(target_os = "linux")]
fn host_has_drm_render_node() -> bool {
    let Ok(entries) = std::fs::read_dir("/dev/dri") else {
        return false;
    };
    has_drm_render_node(
        entries
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned()),
    )
}

fn missing_linux_memory_env_defaults(
    defaults: &[(&'static str, &'static str)],
    is_set: impl Fn(&str) -> bool,
) -> Vec<(&'static str, &'static str)> {
    defaults
        .iter()
        .copied()
        .filter(|(key, _)| !is_set(key))
        .collect()
}

/// Apply Linux memory defaults only when the user has not already set them.
/// Edition 2021: `std::env::set_var` is safe here (it became `unsafe` only in
/// edition 2024). Called at the top of `run()`, before any thread is spawned,
/// so no concurrent environment access is possible. Child processes (sidecar,
/// LSPs) inherit the value.
#[cfg(target_os = "linux")]
fn apply_linux_memory_env_defaults() {
    let software_gl_only = linux_software_gl_only(
        std::env::var_os("WAYLAND_DISPLAY").is_some(),
        host_has_drm_render_node(),
    );
    // SAFETY: pure version getter from the linked libwebkit2gtk; no pointers.
    let webkit_minor = unsafe { webkit2gtk::ffi::webkit_get_minor_version() };
    let defaults = linux_memory_env_defaults(software_gl_only, webkit_minor);
    for (key, value) in missing_linux_memory_env_defaults(&defaults, |key| {
        std::env::var_os(key).is_some()
    }) {
        std::env::set_var(key, value);
    }
}

/// wry's default WebView2 arguments, which are dropped when `additionalBrowserArgs`
/// is set explicitly (see tauri-utils `WindowConfig::additional_browser_args`).
#[cfg(any(target_os = "windows", test))]
const WRY_DEFAULT_WEBVIEW2_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// Merge `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` into the window's WebView2 browser
/// arguments. msedgedriver injects `--remote-debugging-port` through that variable,
/// but WebView2 Runtime 150+ ignores it in elevated host processes (GitHub-hosted
/// Windows runners); arguments passed through the WebView2 API still apply.
#[cfg(any(target_os = "windows", test))]
fn merge_windows_browser_args(
    configured: Option<&str>,
    environment: Option<&str>,
) -> Option<String> {
    let environment = environment?.trim();
    if environment.is_empty() {
        return None;
    }
    let configured = configured.map(str::trim).filter(|value| !value.is_empty());
    Some(match configured {
        Some(configured) => format!("{configured} {environment}"),
        None => format!("{WRY_DEFAULT_WEBVIEW2_ARGS} {environment}"),
    })
}

/// Logical space kept free at the screen edge so a clamped first window
/// never touches the bezel or the taskbar.
const WINDOW_FIT_MARGIN: f64 = 16.0;

/// Height reserved for the OS taskbar when clamping the initial window.
const WINDOW_TASKBAR_ALLOWANCE: f64 = 48.0;

/// Clamp the requested inner window size to the monitor work area.
fn fit_window_to_work_area(
    width: f64,
    height: f64,
    work_width: f64,
    work_height: f64,
) -> (f64, f64) {
    let max_w = (work_width - WINDOW_FIT_MARGIN).max(0.0);
    let max_h = (work_height - WINDOW_FIT_MARGIN).max(0.0);
    (width.min(max_w), height.min(max_h))
}

/// Shrink the first window to fit the current monitor and centre it. Without
/// this the configured 1440x900 opens clipped on a 1366x768 screen.
fn clamp_initial_window_to_monitor<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let Ok(scale) = window.scale_factor() else {
        return;
    };
    let Ok(inner) = window.inner_size() else {
        return;
    };
    let inner = inner.to_logical::<f64>(scale);
    let monitor_w = monitor.size().width as f64 / monitor.scale_factor();
    let monitor_h = monitor.size().height as f64 / monitor.scale_factor();
    let (width, height) = fit_window_to_work_area(
        inner.width,
        inner.height,
        monitor_w,
        monitor_h - WINDOW_TASKBAR_ALLOWANCE,
    );
    if width < inner.width || height < inner.height {
        let _ = window.set_size(tauri::LogicalSize::new(width, height));
        let _ = window.center();
    }
}

/// Installs the process-wide rustls crypto provider once.
///
/// Architecture note: `tauri-plugin-updater` enables reqwest's
/// `rustls-no-provider` feature across the Cargo graph, so reqwest 0.13 panics
/// in `Client::builder().build()` (previously crashing Settings -> Agent config)
/// unless a default `CryptoProvider` has been installed in the process. Calling
/// this once at `run()` — and defensively before constructing any reqwest client
/// in `local_models` — guarantees the ring provider is active regardless of
/// entry point or test execution order.
pub(crate) fn install_rustls_crypto_provider() {
    static INSTALLED: std::sync::Once = std::sync::Once::new();
    INSTALLED.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_rustls_crypto_provider();
    #[cfg(target_os = "linux")]
    apply_linux_memory_env_defaults();

    let mut context = tauri::generate_context!();
    #[cfg(target_os = "windows")]
    if let Some(environment) = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok() {
        for window in &mut context.config_mut().app.windows {
            window.additional_browser_args = merge_windows_browser_args(
                window.additional_browser_args.as_deref(),
                Some(environment.as_str()),
            );
        }
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_notification::init())
    .plugin(notifications::init_script_plugin())
        .invoke_handler(tauri::generate_handler![
            rpc_request,
            agent_cli,
            science_runs_list,
            science_runs_detail,
            science_runs_evidence,
            science_cli,
            sidecar_status,
            sidecar_restart,
            export_diagnostics,
            handoff::export_handoff,
            open_path,
            extension_registry,
            lsp_spawn,
            lsp_write,
            lsp_kill,
            lsp_shutdown_all,
            sso_open_external,
            sso_listen,
            sso_wait,
            sso_cancel,
            notifications::os_notifications_permission,
            notifications::os_notifications_request_permission,
            notifications::os_notifications_show,
            notifications::os_notifications_dismiss,
            notifications::os_tray_apply,
            browser_bridge::browser_bridge_load,
            browser_bridge::browser_bridge_set_agent_control,
            browser_bridge::browser_bridge_run_action,
            browser_bridge::browser_bridge_console_entries,
            browser_bridge::browser_bridge_screenshot,
            browser_bridge::browser_bridge_stop,
            local_models::local_hardware,
            local_models::local_runtime_probe,
            local_models::local_model_pull,
            local_models::local_model_pull_cancel,
            local_models::local_open_install_page
        ])
        .setup(|app| {
            let bridge = Arc::new(RpcBridge::new(app.handle().clone()));
            app.manage(Arc::clone(&bridge));
            let lsp = Arc::new(lsp::LspHost::new(app.handle().clone()));
            app.manage(Arc::clone(&lsp));
            app.manage(Arc::new(sso::SsoBroker::new()));
            app.manage(browser_bridge::BrowserBridgeState::default());
            app.manage(local_models::PullRegistry::default());
            // Reap language servers when the main window closes (an app may
            // keep running with other windows open).
            if let Some(window) = app.get_webview_window("main") {
                clamp_initial_window_to_monitor(&window);
                let lsp = Arc::clone(&lsp);
                window.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        lsp.kill_all();
                    }
                });
            }
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = bridge.start() {
                    eprintln!("failed to start DeepCode App Server: {error}");
                }
            });
            Ok(())
        })
        .build(context)
        .expect("failed to build DeepCode desktop");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(bridge) = app_handle.try_state::<Arc<RpcBridge>>() {
                bridge.shutdown();
            }
            if let Some(lsp) = app_handle.try_state::<Arc<lsp::LspHost>>() {
                lsp.kill_all();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_memory_env_defaults_caps_glibc_arenas_and_skips_gl_probe_without_gpu() {
        assert_eq!(
            linux_memory_env_defaults(false, 54),
            vec![("MALLOC_ARENA_MAX", "2")]
        );
        assert_eq!(
            linux_memory_env_defaults(true, 54),
            vec![
                ("MALLOC_ARENA_MAX", "2"),
                ("GDK_GL", "disable"),
                ("__EGL_VENDOR_LIBRARY_FILENAMES", "/dev/null"),
            ]
        );
        // WebKitGTK 2.52 aborts the web process when EGL is unavailable, so
        // older versions keep EGL and disable accelerated compositing.
        assert_eq!(
            linux_memory_env_defaults(true, 52),
            vec![
                ("MALLOC_ARENA_MAX", "2"),
                ("GDK_GL", "disable"),
                ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
            ]
        );
        // Guard against accidental WebKit rendering overrides creeping in.
        for (key, _) in linux_memory_env_defaults(true, 54) {
            assert!(!key.starts_with("WEBKIT_"), "unexpected WebKit override: {key}");
        }
    }

    #[test]
    fn fit_window_to_work_area_clamps_a_1440x900_window_to_a_1366x768_screen() {
        assert_eq!(
            fit_window_to_work_area(1440.0, 900.0, 1366.0, 768.0 - WINDOW_TASKBAR_ALLOWANCE),
            (1350.0, 704.0)
        );
        assert_eq!(
            fit_window_to_work_area(1200.0, 700.0, 1366.0, 768.0 - WINDOW_TASKBAR_ALLOWANCE),
            (1200.0, 700.0)
        );
    }

    #[test]
    fn reqwest_client_builds_after_the_rustls_provider_is_installed() {
        install_rustls_crypto_provider();
        let client = reqwest::Client::builder().build();
        assert!(client.is_ok(), "reqwest client must build: {client:?}");
    }

    #[test]
    fn linux_software_gl_only_requires_no_wayland_and_no_render_node() {
        assert!(linux_software_gl_only(false, false));
        assert!(!linux_software_gl_only(false, true));
        assert!(!linux_software_gl_only(true, false));
        assert!(!linux_software_gl_only(true, true));
    }

    #[test]
    fn linux_memory_env_defaults_preserve_user_values() {
        let defaults = linux_memory_env_defaults(true, 54);
        let missing = missing_linux_memory_env_defaults(&defaults, |key| key == "GDK_GL");
        assert_eq!(
            missing,
            vec![
                ("MALLOC_ARENA_MAX", "2"),
                ("__EGL_VENDOR_LIBRARY_FILENAMES", "/dev/null"),
            ]
        );
    }

    #[test]
    fn drm_render_node_detection_requires_render_node() {
        assert!(has_drm_render_node(["card0".to_string(), "renderD128".to_string()]));
        assert!(!has_drm_render_node(["card0".to_string()]));
        assert!(!has_drm_render_node(Vec::<String>::new()));
    }

    #[test]
    fn windows_browser_args_forward_webview2_automation_flags() {
        let env = "--allow-pre-commit-input --remote-debugging-port=0 --test-type=webdriver";
        let merged = merge_windows_browser_args(None, Some(env)).expect("merged");
        assert!(merged.starts_with(WRY_DEFAULT_WEBVIEW2_ARGS));
        assert!(merged.ends_with(env));
        assert_eq!(
            merge_windows_browser_args(Some("--existing"), Some(env)).as_deref(),
            Some(format!("--existing {env}").as_str())
        );
        assert_eq!(merge_windows_browser_args(None, Some("   ")), None);
        assert_eq!(merge_windows_browser_args(Some("--existing"), None), None);
    }
}
