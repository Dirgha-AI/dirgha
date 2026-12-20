//! OS notifications and the system tray for the desktop shell.
//!
//! The renderer never talks to the notification plugin directly. It resolves
//! the injectable ports declared in
//! `src/features/notifications/os/types.ts` (`OsNativeHost`) and
//! `src/features/notifications/os/trayAdapter.ts` (`TrayNativeHost`) from
//! `window.__DIRGHA_DESKTOP__`, which this module injects via
//! [`init_script_plugin`]. The injected host forwards to the commands here:
//!
//! - `os_notifications_permission` / `os_notifications_request_permission`
//! - `os_notifications_show` / `os_notifications_dismiss`
//! - `os_tray_apply`
//!
//! and subscribes to two events: `os-notification-clicked` (the `OsClickEvent`
//! shape `{ id, deepLink }`) and `os-tray-action` (the `TrayCommand` object of
//! the pressed menu item).
//!
//! Every command answers with the explicit envelope the ports expect
//! (`{ ok: true, value }` or `{ ok: false, reason, message? }`), except the
//! permission probes, which answer with `"granted" | "denied" | "default" |
//! "unsupported"`.
//!
//! Because all native work happens in Rust behind these app commands, the
//! webview needs no notification-plugin permissions: `core:default` already
//! grants the `plugin:event|listen` / `plugin:event|unlisten` calls the
//! injected host uses.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, Once, PoisonError};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::PermissionState;

/// Event emitted when the user activates a delivered notification.
const NOTIFICATION_CLICKED_EVENT: &str = "os-notification-clicked";
/// Event emitted when the user presses a tray menu item.
const TRAY_ACTION_EVENT: &str = "os-tray-action";
/// Id of the single tray icon this shell owns.
const TRAY_ID: &str = "dirgha-tray";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn success(value: Value) -> Value {
    json!({ "ok": true, "value": value })
}

fn failure(reason: &str, message: &str) -> Value {
    json!({ "ok": false, "reason": reason, "message": message })
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/// One delivered notification, recalled when its click comes back.
#[derive(Clone)]
struct ShownAlert {
    id: String,
    deep_link: Value,
}

/// The OS reports clicks by the numeric id the notification was shown with,
/// so the string id and the deep-link payload are kept here until the click.
static SHOWN_ALERTS: LazyLock<Mutex<HashMap<i32, ShownAlert>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The plugin's action handler is installed once per process.
static CLICK_HANDLER: Once = Once::new();

/// What the renderer hands to `os_notifications_show` (the shape of
/// `OsNotificationPayload`; `category`/`tag` are carried but not needed here).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct NotificationPayload {
    id: String,
    title: String,
    body: String,
    silent: bool,
    /// Self-contained deep-link payload, or null when there is no destination.
    deep_link: Option<Value>,
}

/// The notification plugin's state, when `tauri_plugin_notification::init()`
/// was registered on the builder. Missing means "honestly unsupported", never
/// a panic.
fn notification_state(
    app: &AppHandle,
) -> Option<tauri::State<'_, tauri_plugin_notification::Notification<tauri::Wry>>> {
    app.try_state::<tauri_plugin_notification::Notification<tauri::Wry>>()
}

fn permission_label(state: PermissionState) -> &'static str {
    match state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Prompt | PermissionState::PromptWithRationale => "default",
    }
}

/// A stable numeric id for the OS layer (FNV-1a, so it does not depend on the
/// std hasher's seed). Collisions only merge two alerts' click records.
fn numeric_id(id: &str) -> i32 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    (hash & 0x7fff_ffff) as i32
}

/// Registers the click handler on first use: the plugin reports `tap` actions
/// on a background thread, and this turns the numeric id back into the string
/// id plus the deep link recorded at show time.
fn ensure_click_handler(app: &AppHandle) {
    if notification_state(app).is_none() {
        return;
    }
    CLICK_HANDLER.call_once(|| {
        let Some(notification) = notification_state(app) else {
            return;
        };
        let handle = app.clone();
        let _ = notification.on_action(move |performed| {
            if performed.action_id() != "tap" {
                return;
            }
            let Some(active) = performed.notification() else {
                return;
            };
            let extra = active.extra();
            let recorded = lock(&SHOWN_ALERTS).get(&active.id()).cloned();
            let id = extra
                .get("dirghaId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| recorded.as_ref().map(|alert| alert.id.clone()))
                .unwrap_or_else(|| active.id().to_string());
            let deep_link = extra
                .get("deepLink")
                .cloned()
                .or_else(|| recorded.map(|alert| alert.deep_link))
                .unwrap_or(Value::Null);
            let _ = handle.emit(
                NOTIFICATION_CLICKED_EVENT,
                json!({ "id": id, "deepLink": deep_link }),
            );
        });
    });
}

/// Current notification permission. Desktop OSes do not gate notifications,
/// so this is `"granted"` once the plugin is registered.
#[tauri::command]
pub(crate) fn os_notifications_permission(app: AppHandle) -> String {
    match notification_state(&app) {
        Some(notification) => match notification.permission_state() {
            Ok(state) => permission_label(state).to_owned(),
            Err(_) => "unsupported".to_owned(),
        },
        None => "unsupported".to_owned(),
    }
}

/// Ask the OS on a user gesture. On desktop the plugin reports the permission
/// as granted without prompting; on mobile this is a real prompt.
#[tauri::command]
pub(crate) fn os_notifications_request_permission(app: AppHandle) -> String {
    match notification_state(&app) {
        Some(notification) => match notification.request_permission() {
            Ok(state) => permission_label(state).to_owned(),
            Err(_) => "unsupported".to_owned(),
        },
        None => "unsupported".to_owned(),
    }
}

/// Show an OS notification for an `OsNotificationPayload`.
///
/// The payload's string id is mapped to a numeric id (the OS layer's identity)
/// and the deep link is stashed in the notification's extra data so a click can
/// report it back even after this process forgot the alert.
#[tauri::command]
pub(crate) fn os_notifications_show(app: AppHandle, payload: NotificationPayload) -> Value {
    let Some(notification) = notification_state(&app) else {
        return failure(
            "unsupported",
            "the notification plugin is not registered in this shell",
        );
    };
    match notification.permission_state() {
        Ok(PermissionState::Granted) => {}
        Ok(PermissionState::Denied) => {
            return failure("denied", "the OS denied notifications");
        }
        Ok(_) => return failure("denied", "notification permission was not granted"),
        Err(error) => return failure("unsupported", &error.to_string()),
    }

    ensure_click_handler(&app);

    let deep_link = payload.deep_link.clone().unwrap_or(Value::Null);
    let numeric = numeric_id(&payload.id);
    lock(&SHOWN_ALERTS).insert(
        numeric,
        ShownAlert {
            id: payload.id.clone(),
            deep_link: deep_link.clone(),
        },
    );

    let mut builder = notification
        .builder()
        .id(numeric)
        .title(payload.title)
        .body(payload.body)
        .extra("dirghaId", payload.id.clone())
        .extra("deepLink", deep_link);
    if payload.silent {
        builder = builder.silent();
    }
    match builder.show() {
        Ok(()) => success(json!({ "id": payload.id })),
        Err(error) => {
            lock(&SHOWN_ALERTS).remove(&numeric);
            failure("failed", &error.to_string())
        }
    }
}

/// Remove a delivered notification.
///
/// The plugin can only close notifications on Linux/BSD; on Windows and macOS
/// the OS keeps the toast, so this reports `unsupported` instead of pretending.
#[tauri::command]
pub(crate) fn os_notifications_dismiss(app: AppHandle, id: String) -> Value {
    let Some(notification) = notification_state(&app) else {
        return failure(
            "unsupported",
            "the notification plugin is not registered in this shell",
        );
    };
    let numeric = lock(&SHOWN_ALERTS)
        .iter()
        .find(|(_, alert)| alert.id == id)
        .map(|(numeric, _)| *numeric);
    let Some(numeric) = numeric else {
        return failure("not-found", "no notification with that id is shown");
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Err(error) = notification.remove_active(vec![numeric]) {
            return failure("failed", &error.to_string());
        }
        lock(&SHOWN_ALERTS).remove(&numeric);
        success(json!({ "id": id }))
    }

    #[cfg(any(windows, target_os = "macos"))]
    {
        let _ = (notification, numeric);
        failure(
            "unsupported",
            "this OS cannot remove a delivered notification; it clears when the user dismisses it",
        )
    }
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------

/// The command each tray menu item carries, keyed by menu item id. Replaced on
/// every `os_tray_apply`, read by the tray's menu event handler.
static TRAY_COMMANDS: LazyLock<Mutex<HashMap<String, Value>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The subset of `TraySnapshot` the native tray mirrors.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct TraySnapshot {
    indicator: Option<TrayIndicator>,
    menu: Vec<TrayMenuItem>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct TrayIndicator {
    visible: Option<bool>,
    tooltip: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct TrayMenuItem {
    kind: String,
    id: String,
    label: String,
    enabled: bool,
    command: Option<Value>,
}

/// Mirror a `TraySnapshot` into the OS tray: rebuild the menu, remember each
/// action's command, and update the tooltip/visibility. Menu presses are
/// forwarded to the renderer as `os-tray-action`.
#[tauri::command]
pub(crate) fn os_tray_apply(app: AppHandle, snapshot: TraySnapshot) -> Value {
    let mut commands = HashMap::new();
    let mut items: Vec<MenuItem<tauri::Wry>> = Vec::new();
    for entry in &snapshot.menu {
        let is_action = entry.kind == "action" && entry.command.is_some();
        let item = match MenuItem::with_id(
            &app,
            entry.id.clone(),
            entry.label.clone(),
            is_action && entry.enabled,
            None::<&str>,
        ) {
            Ok(item) => item,
            Err(error) => {
                return failure("failed", &format!("could not build the tray menu: {error}"));
            }
        };
        if let (true, Some(command)) = (is_action, entry.command.clone()) {
            commands.insert(entry.id.clone(), command);
        }
        items.push(item);
    }
    if items.is_empty() {
        match MenuItem::with_id(&app, "dirgha-tray-idle", "Dirgha", false, None::<&str>) {
            Ok(item) => items.push(item),
            Err(error) => {
                return failure("failed", &format!("could not build the tray menu: {error}"));
            }
        }
    }
    *lock(&TRAY_COMMANDS) = commands;

    let menu = match Menu::new(&app) {
        Ok(menu) => menu,
        Err(error) => return failure("failed", &format!("could not build the tray menu: {error}")),
    };
    for item in &items {
        if let Err(error) = menu.append(item) {
            return failure("failed", &format!("could not build the tray menu: {error}"));
        }
    }

    let tray = match app.tray_by_id(TRAY_ID) {
        Some(tray) => tray,
        None => {
            let builder = TrayIconBuilder::with_id(TRAY_ID)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| {
                    let id = event.id.as_ref();
                    let command = lock(&TRAY_COMMANDS).get(id).cloned();
                    if let Some(command) = command {
                        let _ = app.emit(TRAY_ACTION_EVENT, command);
                    }
                });
            let builder = match app.default_window_icon().cloned() {
                Some(icon) => builder.icon(icon),
                None => builder,
            };
            match builder.build(&app) {
                Ok(tray) => tray,
                Err(error) => {
                    return failure(
                        "failed",
                        &format!("could not create the tray icon: {error}"),
                    );
                }
            }
        }
    };

    if let Err(error) = tray.set_menu(Some(menu)) {
        return failure("failed", &format!("could not set the tray menu: {error}"));
    }
    let indicator = snapshot.indicator.unwrap_or_default();
    let tooltip = if indicator.tooltip.trim().is_empty() {
        "Dirgha".to_owned()
    } else {
        indicator.tooltip
    };
    if let Err(error) = tray.set_tooltip(Some(tooltip)) {
        return failure(
            "failed",
            &format!("could not set the tray tooltip: {error}"),
        );
    }
    if let Err(error) = tray.set_visible(indicator.visible.unwrap_or(true)) {
        return failure(
            "failed",
            &format!("could not set the tray visibility: {error}"),
        );
    }

    success(json!({ "applied": true }))
}

// ---------------------------------------------------------------------------
// Renderer host injection
// ---------------------------------------------------------------------------

/// Defines `window.__DIRGHA_DESKTOP__` (`notifications` + `tray`) on top of the
/// Tauri IPC, using only what the webview already has: `invoke`, callback
/// registration and `plugin:event` listen/unlisten.
#[allow(dead_code)] // consumed by `init_script_plugin`; see the wiring note there
const INIT_SCRIPT: &str = r#"(function () {
  "use strict";
  var internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") return;

  function invoke(command, args) {
    return internals.invoke(command, args || {});
  }

  function subscribe(event, handler) {
    var stop = null;
    var stopped = false;
    invoke("plugin:event|listen", {
      event: event,
      target: { kind: "Any" },
      handler: internals.transformCallback(function (envelope) {
        if (!stopped && envelope) handler(envelope.payload);
      })
    }).then(function (eventId) {
      stop = function () {
        return invoke("plugin:event|unlisten", { event: event, eventId: eventId });
      };
      if (stopped) stop();
    }).catch(function () {});
    return function () {
      stopped = true;
      if (stop) { stop(); stop = null; }
    };
  }

  var scope = window.__DIRGHA_DESKTOP__ || {};
  scope.notifications = {
    permission: function () { return invoke("os_notifications_permission"); },
    requestPermission: function () { return invoke("os_notifications_request_permission"); },
    show: function (payload) { return invoke("os_notifications_show", { payload: payload }); },
    dismiss: function (id) { return invoke("os_notifications_dismiss", { id: id }); },
    onClick: function (listener) { return subscribe("os-notification-clicked", listener); }
  };
  scope.tray = {
    apply: function (snapshot) { return invoke("os_tray_apply", { snapshot: snapshot }); },
    onAction: function (listener) { return subscribe("os-tray-action", listener); }
  };
  window.__DIRGHA_DESKTOP__ = scope;
})();"#;

/// The plugin that injects [`INIT_SCRIPT`] into the webview.
///
/// Register it on the builder in `lib.rs`:
/// `.plugin(notifications::init_script_plugin())` (and
/// `.plugin(tauri_plugin_notification::init())` for the native alerts).
#[allow(dead_code)] // registered from `lib.rs`; that builder line is owned by another lane
pub fn init_script_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("dirgha-os")
        .js_init_script(INIT_SCRIPT)
        .build()
}
