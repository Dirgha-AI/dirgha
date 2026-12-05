mod agent_mailbox;
mod diagnostics;
mod science_runs;
mod sidecar;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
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
            open_path
        ])
        .setup(|app| {
            let bridge = Arc::new(RpcBridge::new(app.handle().clone()));
            app.manage(Arc::clone(&bridge));
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = bridge.start() {
                    eprintln!("failed to start DeepCode App Server: {error}");
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build DeepCode desktop");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(bridge) = app_handle.try_state::<Arc<RpcBridge>>() {
                bridge.shutdown();
            }
        }
    });
}
