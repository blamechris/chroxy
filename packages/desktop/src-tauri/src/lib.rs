// Modules are `pub` (not private) so the `tests/command_integration.rs`
// integration suite can exercise their public functions directly without a
// running Tauri app. The crate is an internal binary support library — no
// external consumer depends on this surface, so exposing it for testing
// carries no API stability cost.
pub mod app_settings;
pub mod config;
pub mod discovery;
pub mod handoff;
pub mod health_proof;
pub mod launch_env;
pub mod node;
pub mod notification_click;
pub mod owned_server;
pub mod platform;
pub mod qrcode;
pub mod runtime_probe;
pub mod server;
mod session_defaults;
pub mod settings;
pub mod setup;
pub mod tray_state;
#[cfg(target_os = "macos")]
pub mod speech;
pub mod window;

use server::{ServerManager, ServerStatus, StartOrigin, StartOutcome};
use settings::DesktopSettings;
use tray_state::{MenuState, PortState, TrayPlan, UserAction};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

/// Lock a Mutex, recovering from poisoning instead of panicking.
/// `pub` so integration tests can drive the same lock-recovery semantics
/// as the production command bodies (see `tests/command_integration.rs`).
pub fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Per-platform "how to install cloudflared" hint for user-facing errors —
/// Windows → winget, macOS → Homebrew, Linux → the Cloudflare package repo
/// (parity with the JS `cloudflaredInstallHint`, #6649).
fn cloudflared_install_hint() -> &'static str {
    if cfg!(target_os = "macos") {
        "brew install cloudflared"
    } else if cfg!(target_os = "windows") {
        "winget install Cloudflare.cloudflared"
    } else {
        "see https://pkg.cloudflare.com/"
    }
}

use tauri::{
    menu::{
        CheckMenuItem, CheckMenuItemBuilder, MenuBuilder, MenuItem, MenuItemBuilder, SubmenuBuilder,
    },
    tray::TrayIconBuilder,
    Emitter, Manager,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
#[cfg(desktop)]
use tauri_plugin_single_instance::init as single_instance_init;

/// Tracks whether this is a first-run (config was just created).
static IS_FIRST_RUN: AtomicBool = AtomicBool::new(false);

/// Menu item handles so we can enable/disable them from anywhere.
struct TrayMenuItems {
    /// Disabled, read-only status line at the top of the server group (#8267).
    status: MenuItem<tauri::Wry>,
    start: MenuItem<tauri::Wry>,
    stop: MenuItem<tauri::Wry>,
    restart: MenuItem<tauri::Wry>,
    dashboard: MenuItem<tauri::Wry>,
    console: MenuItem<tauri::Wry>,
    show_qr: MenuItem<tauri::Wry>,
    check_updates: MenuItem<tauri::Wry>,
    auto_start_login: CheckMenuItem<tauri::Wry>,
    auto_start_server: CheckMenuItem<tauri::Wry>,
    tunnel_quick: CheckMenuItem<tauri::Wry>,
    tunnel_named: CheckMenuItem<tauri::Wry>,
    tunnel_none: CheckMenuItem<tauri::Wry>,
}

/// #4942 — App-menu (macOS menu bar) item handles. Kept separate from
/// `TrayMenuItems` so the two surfaces stay decoupled; only the radio
/// items (tunnel mode) and the server-state-gated entries (Shell items)
/// need cross-menu state sync, and we touch both menus together when a
/// tunnel-mode change OR a server-status change fans out.
#[cfg(target_os = "macos")]
struct AppMenuItems {
    /// Shell submenu entries. Enabled state mirrors the tray menu's
    /// Start/Stop/Restart/Console gating (see `update_menu_state`).
    shell_start: MenuItem<tauri::Wry>,
    shell_stop: MenuItem<tauri::Wry>,
    shell_restart: MenuItem<tauri::Wry>,
    shell_open_console: MenuItem<tauri::Wry>,
    /// Tunnel radios — kept in lockstep with the tray's tunnel radios
    /// via `handle_set_tunnel_mode` so toggling from either surface
    /// updates the other.
    tunnel_quick: CheckMenuItem<tauri::Wry>,
    tunnel_named: CheckMenuItem<tauri::Wry>,
    tunnel_none: CheckMenuItem<tauri::Wry>,
    /// Items that only make sense with a dashboard loaded (#9079): disabled while
    /// the main window shows the bundled page, enabled once it shows a dashboard
    /// (see `set_dashboard_menu_items_enabled`). The ids are listed in
    /// `app_settings::DASHBOARD_ONLY_ACTIONS`.
    /// `(action id, item)`, built in one place; the ids are checked against that
    /// list by `app_settings::dashboard_handles_match` (see tests/app_settings_call_sites.rs).
    dashboard_items: Vec<(&'static str, MenuItem<tauri::Wry>)>,
}

// ── Tauri IPC commands ──────────────────────────────────────────────

/// Which page is calling an IPC command.
#[derive(Debug, Clone, PartialEq, Eq)]
enum CallerPage {
    /// A page this app serves itself (the loading page and the setup wizard).
    App,
    /// Any other page: where it was loaded from (`None` when the URL had no host or port).
    Remote { host: Option<String>, port: Option<u16> },
}

/// True for the app's own origin: `tauri://...`, or `http(s)://tauri.localhost`
/// with the default port and no credentials in the URL. A different port or
/// userinfo, or any other spelling of the host (another suffix, a trailing dot,
/// another case), is a page like any other.
fn is_app_origin(scheme: &str, host: Option<&str>, port: Option<u16>, has_userinfo: bool) -> bool {
    scheme == "tauri"
        || (matches!(scheme, "http" | "https")
            && host == Some("tauri.localhost")
            && port.is_none()
            && !has_userinfo)
}

fn caller_page(url: &tauri::Url) -> CallerPage {
    if is_app_origin(
        url.scheme(),
        url.host_str(),
        url.port(),
        !url.username().is_empty() || url.password().is_some(),
    ) {
        CallerPage::App
    } else {
        CallerPage::Remote {
            host: url.host_str().map(str::to_string),
            port: url.port_or_known_default(),
        }
    }
}

/// The token `get_server_info` may return.
/// - The app's own page reads it from the config.
/// - A page served from `127.0.0.1:<port>`, the endpoint the daemon is proved at,
///   gets the token only if the daemon on `port` proves itself right now, and it is
///   the token that proved.
/// - Any other page (another host, another port, no URL) gets none.
fn server_info_token(
    page: &CallerPage,
    port: u16,
    prove: &dyn Fn(u16) -> Option<String>,
    own_token: &dyn Fn() -> Option<String>,
) -> Option<String> {
    match page {
        CallerPage::App => own_token(),
        CallerPage::Remote { host, port: page_port }
            if host.as_deref() == Some("127.0.0.1") && *page_port == Some(port) =>
        {
            prove(port)
        }
        CallerPage::Remote { .. } => None,
    }
}

/// Whether a command that can point the window at a daemon may act for `page`: only
/// the app's own page (the loading page and the setup wizard). Those actions report
/// their result on that page; a refusal sent to a dashboard would disconnect it, so
/// a dashboard's Start keeps refusing a running daemon, as before.
fn caller_may_hand_off(page: &CallerPage) -> bool {
    matches!(page, CallerPage::App)
}

/// The page a webview is showing, as a command's caller. An unreadable URL is a
/// page with no host.
fn webview_page(webview: &tauri::Webview) -> CallerPage {
    webview
        .url()
        .map(|u| caller_page(&u))
        .unwrap_or(CallerPage::Remote { host: None, port: None })
}

#[tauri::command]
async fn get_server_info(
    app: tauri::AppHandle,
    webview: tauri::Webview,
) -> Result<serde_json::Value, String> {
    // An unreadable URL is a page with no host: it gets no token.
    let page = webview
        .url()
        .map(|u| caller_page(&u))
        .unwrap_or(CallerPage::Remote { host: None, port: None });
    // Blocking (challenge over the network, config and credential store).
    tauri::async_runtime::spawn_blocking(move || {
        // The port this app talks to, not `ServerManager::port()`: that is 0 until
        // the app starts a server of its own, which client mode never does (#9077).
        let port = app_port(&app);
        let (status, tunnel_mode, running) = {
            let state = app.state::<Mutex<ServerManager>>();
            let mgr = lock_or_recover(&state);
            (mgr.status().label().to_string(), mgr.tunnel_mode().to_string(), mgr.is_running())
        };
        let token = server_info_token(
            &page,
            port,
            &|p| tray_state::prove_daemon(p, std::time::Duration::from_secs(2)),
            &|| config::load_config().api_token,
        );
        // The tunnel mode the server actually uses: config.json wins over the
        // app's own setting (#8890), so report that and where it came from.
        // An unrecognised config value is reported as-is, from config.json: the
        // start is refused for it, so it is the value that "applies".
        let (tunnel_effective, tunnel_source) =
            app_settings::effective_tunnel(&config::load_launch_overrides(), &tunnel_mode);
        serde_json::json!({
            "port": port,
            "token": token,
            "status": status,
            "tunnelMode": tunnel_effective,
            "tunnelModeSource": tunnel_source.as_str(),
            "isRunning": running,
        })
    })
    .await
    .map_err(|e| format!("server info task failed: {e}"))
}

/// Open the dashboard's settings panel in the main window, after the daemon on the
/// app's port proves itself.
#[tauri::command]
async fn open_settings(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Not `ServerManager::port()`: it is 0 in client mode (#9077).
        let port = app_port(&app);
        window::open_settings(&app, port)
    })
    .await
    .map_err(|e| format!("open settings task failed: {e}"))
}

/// Connect the main window to the daemon on the app's port (#9078), after it
/// proves itself: the loading page's "Connect" button. Returns whether the window
/// was pointed at it; otherwise the reason is shown on the bundled page.
#[tauri::command]
async fn connect_to_daemon(app: tauri::AppHandle, webview: tauri::Webview) -> Result<bool, String> {
    let page = webview_page(&webview);
    tauri::async_runtime::spawn_blocking(move || {
        // Acts only for the app's own page.
        if !caller_may_hand_off(&page) { return false; }
        connect_to_daemon_now(&app)
    })
        .await
        .map_err(|e| format!("connect task failed: {e}"))
}

fn connect_existing_for_attempt(manager: &Mutex<ServerManager>, generation: u64) -> Option<(bool, u64)> {
    let mut mgr = lock_or_recover(manager);
    window::with_current_attempt(generation, || {
        let owned = mgr.connect_existing_server();
        (owned, mgr.supervision_epoch())
    })
}

fn connect_to_daemon_now(app: &tauri::AppHandle) -> bool {
    // A new attempt: the watcher must not race it, and older handoffs are stale.
    let generation = window::begin_attempt();
    let port = app_port(app);
    // While the app's own server is active the port is its own: the tray must not
    // show it as somebody else's daemon.
    let own = app_server_active(app);
    let observed = tray_state::probe_port(port, std::time::Duration::from_millis(1500));
    if window::attempt_generation() != generation { return false; }
    match observed {
        held @ PortState::Chroxy(p) => {
            let Some((owned, epoch)) = connect_existing_for_attempt(
                &app.state::<Mutex<ServerManager>>(), generation,
            ) else { return false; };
            if owned {
                // Connecting to our own child retires the old UI attempt too,
                // but transfers its lifetime watch rather than abandoning it.
                let handle = app.clone();
                std::thread::spawn(move || monitor_owned_lifetime_with(
                    &AppServerMonitor { app: &handle, manager: handle.state() }, false, epoch));
            } else {
                update_menu_state(app, MenuState::Stopped);
                update_port_state(app, held);
            }
            window::emit_server_ready_for_attempt(app, p, generation)
        }
        held @ PortState::Free => {
            let msg = if own {
                format!("The server on port {} is still starting.", port)
            } else {
                update_port_state(app, held);
                format!("No Chroxy daemon is running on port {}.", port)
            };
            show_on_bundled_page(app, &msg);
            false
        }
        held @ PortState::Foreign(p) => {
            if !own {
                update_port_state(app, held);
            }
            show_on_bundled_page(
                app,
                &format!(
                    "Port {} is in use by another program, or its daemon could not prove its identity.",
                    p
                ),
            );
            false
        }
    }
}

#[tauri::command]
fn start_server(app: tauri::AppHandle, webview: tauri::Webview) {
    // Only the app's own page may have a Start
    // connect the window to a running daemon.
    let adopt_allowed = caller_may_hand_off(&webview_page(&webview));
    handle_start_checked_with(&app, adopt_allowed);
}

/// #5281 ③ — browse the LAN for chroxy daemons advertising `_chroxy._tcp` and
/// return them for the dashboard ServerPicker's "Discover on LAN" list. Runs
/// the blocking mDNS browse off the UI thread; an mDNS failure surfaces as an
/// error string (the picker falls back to manual entry).
#[tauri::command]
async fn discover_lan_servers() -> Result<Vec<discovery::DiscoveredServer>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        discovery::browse_lan(std::time::Duration::from_millis(2000))
    })
    .await
    .map_err(|e| format!("discovery task failed: {e}"))?
}

#[tauri::command]
fn stop_server(app: tauri::AppHandle) {
    handle_stop(&app);
}

#[tauri::command]
fn restart_server(app: tauri::AppHandle) {
    handle_restart(&app);
}

#[tauri::command]
fn get_server_logs(state: tauri::State<'_, Mutex<ServerManager>>) -> Vec<String> {
    let mgr = lock_or_recover(&state);
    mgr.get_logs()
}

/// Return the last `limit` buffered server log lines (stdout + stderr).
/// Used by the loading page / error UI to let the user inspect what the
/// server printed when startup fails (issue #2835 sub-fix C).
#[tauri::command]
fn get_startup_logs(
    state: tauri::State<'_, Mutex<ServerManager>>,
    limit: Option<usize>,
) -> Vec<String> {
    let mgr = lock_or_recover(&state);
    let all = mgr.get_logs();
    let n = limit.unwrap_or(30).min(all.len());
    let start = all.len().saturating_sub(n);
    all[start..].to_vec()
}

#[tauri::command]
async fn get_qr_code_svg(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    // Blocking (keychain, `GET /connect`): keep it off the command's async thread.
    let (svg, url) = tauri::async_runtime::spawn_blocking(move || qr_svg_for_reachable_daemon(&app))
        .await
        .map_err(|e| format!("QR task failed: {e}"))??;
    Ok(serde_json::json!({
        "svg": svg,
        "url": url,
    }))
}

/// Normalise a CLI's `--version` stdout: trimmed text, or `None` when blank.
fn parse_cli_version(stdout: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

const CLI_LOOKUP_BOUND: std::time::Duration = std::time::Duration::from_secs(3);
const CLI_VERSION_BOUND: std::time::Duration = std::time::Duration::from_secs(5);

/// PATH for the provider probes: the same enriched PATH the daemon spawn uses
/// (`server::build_enriched_path`), so a Finder-launched app with a bare GUI
/// PATH still finds Homebrew, `~/.local/bin` and npm-global installs.
fn probe_path(node_bin: &str) -> String {
    let base_path = std::env::var("PATH").unwrap_or_default();
    #[cfg(unix)]
    let path_sep = ":";
    #[cfg(windows)]
    let path_sep = ";";
    server::build_enriched_path(&base_path, node_bin, dirs::home_dir().as_deref(), path_sep)
}

/// Pick the executable from `which`/`where` output. On Windows `where` can list
/// an extensionless npm shim before `codex.cmd`, so prefer the first line that
/// ends in .cmd/.exe/.bat and fall back to the first line.
fn pick_lookup_line(stdout: &str, windows: bool) -> Option<String> {
    let lines: Vec<&str> = stdout.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if windows {
        let runnable = lines.iter().find(|l| {
            let l = l.to_ascii_lowercase();
            l.ends_with(".cmd") || l.ends_with(".exe") || l.ends_with(".bat")
        });
        if let Some(l) = runnable {
            return Some((*l).to_string());
        }
    }
    lines.first().map(|l| (*l).to_string())
}

/// Run `cmd` with stdin closed and stdout captured, giving up after `bound`.
/// On expiry only the child spawned here is killed and reaped; returns `None`.
fn run_bounded(cmd: &mut std::process::Command, bound: std::time::Duration) -> Option<std::process::Output> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    // The read gets the same overall deadline: a grandchild that still holds
    // stdout after the program exits must not hold the first-run screen.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let start = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() >= bound => {
                let _ = child.kill();
                let _ = child.wait();
                // The reader is detached: a grandchild could still hold the pipe.
                return None;
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let remaining = bound.saturating_sub(start.elapsed());
    let stdout = rx.recv_timeout(remaining).ok()?;
    Some(std::process::Output { status, stdout, stderr: Vec::new() })
}

/// Probe a provider CLI: `which`/`where <name>` then `<path> --version`, both
/// bounded and run with `path_env` as PATH. A lookup timeout means not found;
/// a `--version` timeout means found with no version.
fn probe_cli_with(name: &str, path_env: &str) -> (bool, Option<String>) {
    #[cfg(unix)]
    let which_cmd = "which";
    #[cfg(windows)]
    let which_cmd = "where";
    let mut lookup = std::process::Command::new(which_cmd);
    lookup.arg(name).env("PATH", path_env);
    let Some(output) = run_bounded(&mut lookup, CLI_LOOKUP_BOUND) else {
        return (false, None);
    };
    if !output.status.success() {
        return (false, None);
    }
    let Some(path) = pick_lookup_line(&String::from_utf8_lossy(&output.stdout), cfg!(windows)) else {
        return (false, None);
    };
    let mut version = std::process::Command::new(&path);
    version.arg("--version").env("PATH", path_env);
    let version = run_bounded(&mut version, CLI_VERSION_BOUND).and_then(|o| parse_cli_version(&o.stdout));
    (true, version)
}

#[tauri::command]
async fn check_dependencies(
    settings_state: tauri::State<'_, Mutex<DesktopSettings>>,
) -> Result<serde_json::Value, String> {
    let settings = lock_or_recover(&settings_state).clone();
    run_dependency_check(move || check_dependencies_blocking(settings)).await
}

async fn run_dependency_check(
    work: impl FnOnce() -> serde_json::Value + Send + 'static,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await.map_err(|e| format!("Dependency check failed: {e}"))
}

fn check_dependencies_blocking(settings: DesktopSettings) -> serde_json::Value {
    let node_path = settings.node_path;
    let until = std::time::Instant::now() + runtime_probe::SELECTION_BUDGET;
    let mut manager = ServerManager::new();
    let cloudflared_found = ServerManager::check_cloudflared();
    manager.set_tunnel_mode(if settings.tunnel_mode != "none" && !cloudflared_found { "none" } else { &settings.tunnel_mode });
    manager.set_expose_on_lan(settings.expose_on_lan);
    let custom = node_path.as_deref().map(str::trim).filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from);
    let candidates = if custom.is_some() { Vec::new() } else { node::candidates_until(until) };
    let discovered = custom.or_else(|| candidates.first().cloned());
    let (node_result, server_error) = manager.with_node_path(node_path.as_deref(), |m| m.select_dependency_runtime_until(until, || candidates));
    let runtime_not_checked = node_result.as_ref().err().is_some_and(|e| Some(e) == server_error.as_ref());
    let version = node_result.as_ref().ok().and_then(|s| manager.runtime_version_until(&s.node_path, until));
    let mut node_status = node_dependency_status(node_result, discovered, until);
    node_status["version"] = serde_json::json!(version);
    if runtime_not_checked {
        node_status["checked"] = serde_json::json!(false);
        node_status["error"] = serde_json::Value::Null;
    }
    let node_path = node_status["path"].as_str();

    // Provider CLIs (any one is enough; none is required by the daemon itself)
    let node_bin = node_path
        .and_then(|p| std::path::Path::new(p).parent().map(|d| d.display().to_string()))
        .unwrap_or_default();
    let path_env = probe_path(&node_bin);
    let (claude_found, claude_version) = probe_cli_with("claude", &path_env);
    let (codex_found, codex_version) = probe_cli_with("codex", &path_env);
    let (gemini_found, gemini_version) = probe_cli_with("gemini", &path_env);

    serde_json::json!({
        "node22": node_status,
        "serverError": server_error,
        "cloudflared": { "found": cloudflared_found },
        "claude": { "found": claude_found, "version": claude_version },
        "codex": { "found": codex_found, "version": codex_version },
        "gemini": { "found": gemini_found, "version": gemini_version },
    })
}

fn node_dependency_status(
    node_result: Result<server::LaunchSelection, String>,
    discovered: Option<std::path::PathBuf>,
    _until: std::time::Instant,
) -> serde_json::Value {
    match node_result {
        Ok(selection) => {
            let path = &selection.node_path;
            serde_json::json!({ "found": true, "path": path, "version": null, "error": null })
        }
        Err(error) => serde_json::json!({
            "found": discovered.is_some(), "path": discovered, "version": null, "error": error,
        }),
    }
}

#[tauri::command]
fn get_setup_state(
    mgr_state: tauri::State<'_, Mutex<server::ServerManager>>,
    settings_state: tauri::State<'_, Mutex<DesktopSettings>>,
) -> serde_json::Value {
    let config = config::load_config();
    let settings = lock_or_recover(&settings_state);
    let mgr = lock_or_recover(&mgr_state);
    serde_json::json!({
        "isFirstRun": IS_FIRST_RUN.load(std::sync::atomic::Ordering::Relaxed),
        "port": config.port,
        "tunnelMode": settings.tunnel_mode,
        "isRunning": mgr.is_running(),
    })
}

#[tauri::command]
fn save_setup_config(app: tauri::AppHandle, port: u16, tunnel_mode: String) -> Result<(), String> {
    // Update port in config.json first: an invalid port fails before anything else
    // is saved (later steps can still fail after the port is written).
    // The one shared writer (also App Settings' port field): it keeps the other keys
    // and the file's 0600 permissions.
    if let Some(path) = config::config_path() {
        app_settings::set_port_at(&path, port)?;
    }

    // Update settings
    if let Some(settings_state) = app.try_state::<Mutex<DesktopSettings>>() {
        let mut settings = lock_or_recover(&settings_state);
        settings.tunnel_mode = tunnel_mode.clone();
        settings
            .save()
            .map_err(|e| format!("Failed to save settings: {}", e))?;
    }

    // Apply tunnel mode to server manager
    if let Some(mgr_state) = app.try_state::<Mutex<server::ServerManager>>() {
        let mut mgr = lock_or_recover(&mgr_state);
        mgr.set_tunnel_mode(&tunnel_mode);
    }

    // Clear first-run flag
    IS_FIRST_RUN.store(false, std::sync::atomic::Ordering::Relaxed);

    Ok(())
}

#[tauri::command]
fn get_tunnel_mode(settings_state: tauri::State<'_, Mutex<DesktopSettings>>) -> String {
    let settings = lock_or_recover(&settings_state);
    app_settings::normalize_tunnel_mode(&settings.tunnel_mode)
}

#[tauri::command]
fn set_tunnel_mode(app: tauri::AppHandle, mode: String) -> Result<(), String> {
    // Validate mode
    if !["none", "quick", "named"].contains(&mode.as_str()) {
        return Err(format!(
            "Invalid tunnel mode: {}. Must be none, quick, or named.",
            mode
        ));
    }

    // Validate cloudflared for tunnel modes
    if mode != "none" && !ServerManager::check_cloudflared() {
        return Err(format!("cloudflared not found. Install with: {}", cloudflared_install_hint()));
    }

    // Update settings
    if let Some(settings_state) = app.try_state::<Mutex<DesktopSettings>>() {
        let mut settings = lock_or_recover(&settings_state);
        settings.tunnel_mode = mode.clone();
        settings
            .save()
            .map_err(|e| format!("Failed to save settings: {}", e))?;
    }

    // Update ServerManager so next restart uses the new mode
    if let Some(mgr_state) = app.try_state::<Mutex<ServerManager>>() {
        let mut mgr = lock_or_recover(&mgr_state);
        mgr.set_tunnel_mode(&mode);
    }

    // Update tray menu checkboxes
    if let Some(items) = app.try_state::<Mutex<TrayMenuItems>>() {
        let items = lock_or_recover(&items);
        let _ = items.tunnel_quick.set_checked(mode == "quick");
        let _ = items.tunnel_named.set_checked(mode == "named");
        let _ = items.tunnel_none.set_checked(mode == "none");
    }
    // #4942 — also sync the macOS app-menu radios so a dashboard-driven
    // tunnel-mode change keeps both menu surfaces consistent.
    #[cfg(target_os = "macos")]
    if let Some(items) = app.try_state::<Mutex<AppMenuItems>>() {
        let items = lock_or_recover(&items);
        let _ = items.tunnel_quick.set_checked(mode == "quick");
        let _ = items.tunnel_named.set_checked(mode == "named");
        let _ = items.tunnel_none.set_checked(mode == "none");
    }

    emit_app_settings_changed(&app);
    Ok(())
}

/// #6184 (Control Room v2 phase 2 / #5964) — set the macOS dock-tile badge label.
/// `None` clears it. Must run on the main thread (the command below dispatches via
/// `run_on_main_thread`) — AppKit UI calls off the main thread are undefined
/// behaviour. Mirrors the existing cocoa/objc usage (the NSApp window-menu setup).
#[cfg(target_os = "macos")]
fn set_dock_badge(label: Option<String>) {
    use cocoa::appkit::NSApp;
    use cocoa::base::{id, nil};
    use cocoa::foundation::NSString;
    use objc::{msg_send, sel, sel_impl};
    unsafe {
        let ns_app: id = NSApp();
        let dock_tile: id = msg_send![ns_app, dockTile];
        match label {
            Some(text) => {
                // alloc/init returns a +1-retained NSString (NOT autoreleased).
                // setBadgeLabel: keeps its own copy, so release our reference
                // afterwards or it leaks one NSString per badge update.
                let ns_str: id = NSString::alloc(nil).init_str(&text);
                let _: () = msg_send![dock_tile, setBadgeLabel: ns_str];
                let _: () = msg_send![ns_str, release];
            }
            None => {
                let _: () = msg_send![dock_tile, setBadgeLabel: nil];
            }
        }
    }
}

/// #6184 — reflect the cross-session "needs me" count on the dock icon: a red
/// badge with `blocked + failed` (cleared at zero). The dashboard computes the
/// count from the shared `selectCrossSessionActivity` rollup (#6182) and invokes
/// this whenever it changes. macOS only for now (Tauri v2's tray icon exposes no
/// badge API; the dock tile is the native "count" surface); a no-op elsewhere.
#[tauri::command]
fn update_tray_badge(app: tauri::AppHandle, blocked: u32, failed: u32) -> Result<(), String> {
    let count = blocked.saturating_add(failed);
    #[cfg(target_os = "macos")]
    {
        let label = if count == 0 { None } else { Some(count.to_string()) };
        // AppKit must be touched on the main thread.
        app.run_on_main_thread(move || set_dock_badge(label))
            .map_err(|e| format!("Failed to update dock badge: {}", e))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        // No dock/tray badge surface on this platform yet — accept + ignore so the
        // dashboard caller stays platform-agnostic.
        let _ = (&app, count);
    }
    Ok(())
}

/// #7367 — raise a native notification that, where the platform can report it,
/// brings the window forward and selects `session_id` when clicked.
///
/// Returns whether the click will be reported (`true` only on the macOS native
/// route; the plugin route, used on Windows/Linux and unbundled macOS builds,
/// cannot report one — see `notification_click`). A `false` is not a failure:
/// the notification was still shown. The dashboard ignores the value and relies
/// on the `notification_clicked` event.
#[tauri::command]
fn send_session_notification(
    app: tauri::AppHandle,
    title: String,
    body: Option<String>,
    session_id: Option<String>,
) -> Result<bool, String> {
    // Sanitized, never rejected: a rejection would send the dashboard to the
    // plugin fallback, which replaces the app-owned notification delegate.
    let request = notification_click::sanitize_request(title, body, session_id);
    Ok(deliver_notification(&app, request))
}

/// #5356 — current "expose on LAN" setting. False (loopback-only) is the
/// default and the safe posture for the control socket.
#[tauri::command]
fn get_expose_on_lan(settings_state: tauri::State<'_, Mutex<DesktopSettings>>) -> bool {
    lock_or_recover(&settings_state).expose_on_lan
}

/// #5356 — toggle whether the embedded server binds all interfaces (LAN) or
/// loopback-only. Persisted; applied on the next server start/restart (the bind
/// address is fixed at spawn, so the dashboard prompts for a restart).
#[tauri::command]
fn set_expose_on_lan(app: tauri::AppHandle, expose: bool) -> Result<(), String> {
    if let Some(settings_state) = app.try_state::<Mutex<DesktopSettings>>() {
        let mut settings = lock_or_recover(&settings_state);
        settings.expose_on_lan = expose;
        settings
            .save()
            .map_err(|e| format!("Failed to save settings: {}", e))?;
    }

    // Update ServerManager so the next start/restart picks up the new bind host.
    if let Some(mgr_state) = app.try_state::<Mutex<ServerManager>>() {
        let mut mgr = lock_or_recover(&mgr_state);
        mgr.set_expose_on_lan(expose);
    }

    emit_app_settings_changed(&app);
    Ok(())
}

/// #5294 — read the configured summon hotkey accelerator. Returns `None` when
/// unset or blank (i.e. disabled), matching `effective_summon_hotkey()`.
#[tauri::command]
fn get_summon_hotkey(settings_state: tauri::State<'_, Mutex<DesktopSettings>>) -> Option<String> {
    lock_or_recover(&settings_state).effective_summon_hotkey()
}

/// #5294 — set (or clear) the global summon hotkey at runtime and re-register
/// it immediately, so the change takes effect with no restart. Passing `None`
/// or a blank/whitespace string clears the hotkey. A malformed or
/// OS-conflicting accelerator is returned as an error (with the previous
/// binding left intact) instead of being silently swallowed.
#[tauri::command]
fn set_summon_hotkey(app: tauri::AppHandle, accelerator: Option<String>) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    // Normalize blank/whitespace to None (disabled), mirroring
    // effective_summon_hotkey()'s treatment so the two never disagree.
    let new_accel = accelerator
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let settings_state = app
        .try_state::<Mutex<DesktopSettings>>()
        .ok_or("Settings state unavailable")?;

    // The accelerator currently registered (what we must unregister first).
    let old_accel = lock_or_recover(&settings_state).effective_summon_hotkey();

    // Unregister the previously-registered accelerator, if any. Best-effort:
    // if it was never actually registered (e.g. it had failed at startup), the
    // unregister error is irrelevant to the new registration.
    if let Some(ref old) = old_accel {
        let _ = app.global_shortcut().unregister(old.as_str());
    }

    // Register the new accelerator. On failure, restore the old binding so a
    // typo doesn't leave the user with no hotkey, and surface the error.
    if let Some(ref acc) = new_accel {
        if let Err(e) = register_summon_hotkey(&app, acc) {
            if let Some(ref old) = old_accel {
                let _ = register_summon_hotkey(&app, old);
            }
            return Err(format!("{} — the previous hotkey is unchanged.", e));
        }
    }

    // Persist only after a successful (un)register. If the write fails, roll
    // back BOTH the in-memory setting and the registration so disk, memory, and
    // the live shortcut stay consistent — otherwise the new hotkey would work
    // this session but the next restart would load the old, persisted value
    // (and register that), a silent drift Copilot flagged on #5294.
    {
        let mut settings = lock_or_recover(&settings_state);
        settings.summon_hotkey = new_accel.clone();
        if let Err(e) = settings.save() {
            settings.summon_hotkey = old_accel.clone();
            drop(settings);
            if let Some(ref acc) = new_accel {
                let _ = app.global_shortcut().unregister(acc.as_str());
            }
            if let Some(ref old) = old_accel {
                let _ = register_summon_hotkey(&app, old);
            }
            return Err(format!(
                "Failed to save settings: {} — the previous hotkey is unchanged.",
                e
            ));
        }
    }

    Ok(())
}

/// Read `allowAutoPermissionMode` from the daemon's `config.json`
/// (`~/.chroxy/config.json` unless `CHROXY_CONFIG_DIR` relocates the root).
/// Returns `false` if the config file doesn't exist, is empty/whitespace-only,
/// or the key is missing. Surfaces parse errors so the UI can show a meaningful
/// message instead of silently presenting the wrong toggle state.
///
/// Empty/whitespace-only files are treated as `{}` to mirror the writer's
/// behavior (`set_allow_auto_permission_mode_at`) — otherwise a truncated
/// config (e.g. interrupted previous write) would surface as a parse error.
#[tauri::command]
fn get_allow_auto_permission_mode() -> Result<bool, String> {
    let path = config::config_path().ok_or("Could not determine home directory")?;
    if !path.exists() {
        return Ok(false);
    }
    let contents = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read config {}: {}", path.display(), e))?;
    if contents.trim().is_empty() {
        return Ok(false);
    }
    let cfg: serde_json::Value = serde_json::from_str(&contents)
        .map_err(|e| format!("Failed to parse config {}: {}", path.display(), e))?;
    Ok(cfg
        .get("allowAutoPermissionMode")
        .and_then(|v| v.as_bool())
        .unwrap_or(false))
}

/// Write `allowAutoPermissionMode` to the daemon's `config.json`, preserving
/// other keys and 0o600 permissions. Creates the file (and parent dir) if
/// missing. The server picks up the new value on next restart.
#[tauri::command]
fn set_allow_auto_permission_mode(value: bool) -> Result<(), String> {
    let path = config::config_path().ok_or("Could not determine home directory")?;
    set_allow_auto_permission_mode_at(&path, value)
}

/// This setting belongs to the daemon on this desktop. A dashboard opened
/// elsewhere or a non-dashboard page in the main window cannot write it.
fn local_session_defaults_path(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
) -> Result<(std::path::PathBuf, u16), String> {
    let port = app_port(app);
    if window.label() != window::MAIN_LABEL
        || !window.url().is_ok_and(|url| session_defaults::is_local_dashboard(&url, port))
    {
        return Err("Default permissions can only be changed in the local Chroxy dashboard".into());
    }
    let dir = config::config_dir().ok_or("Could not determine Chroxy settings directory")?;
    Ok((dir.join("session-defaults.json"), port))
}

#[tauri::command]
fn get_default_permission_mode(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<session_defaults::PermissionMode, String> {
    let (path, _) = local_session_defaults_path(&app, &window)?;
    session_defaults::read(&path)
}

#[tauri::command]
async fn set_default_permission_mode(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    mode: session_defaults::PermissionMode,
) -> Result<bool, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let (path, port) = local_session_defaults_path(&app, &window)?;
    tauri::async_runtime::spawn_blocking(move || {
        if tray_state::prove_daemon(port, std::time::Duration::from_secs(2)).is_none() {
            return Err("Could not verify the local Chroxy daemon".into());
        }
        if mode == session_defaults::PermissionMode::Auto && !get_allow_auto_permission_mode()? {
            return Err("Enable Auto in Settings → Security before selecting it as the default".into());
        }
        let mut message = format!("Set default permissions for new sessions on this computer to {}?", mode.label());
        if mode == session_defaults::PermissionMode::Auto {
            message.push_str(" Auto approves eligible tool requests automatically. Protected requests sent to Chroxy still ask for approval.");
        }
        let confirmed = app.dialog().message(message)
            .title("Default permissions")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("Save Default".into(), "Cancel".into()))
            .parent(&window)
            .blocking_show();
        // If the host configuration changed during the prompt, do not save a
        // dormant Auto choice that might take effect at a later restart.
        if confirmed && mode == session_defaults::PermissionMode::Auto && !get_allow_auto_permission_mode()? {
            return Err("Auto is no longer enabled in Settings → Security".into());
        }
        session_defaults::save_after_confirmation(&path, mode, confirmed)
    })
    .await
    .map_err(|err| format!("Default permissions task failed: {err}"))?
}

/// Helper that does the actual file read/merge/write, parameterised on path
/// so unit tests can target a temp file instead of `~/.chroxy/config.json`.
/// `pub` so the integration test suite can drive it directly without a
/// running Tauri app (see `tests/command_integration.rs`).
pub fn set_allow_auto_permission_mode_at(
    path: &std::path::Path,
    value: bool,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create config dir {}: {}", parent.display(), e))?;
    }

    let mut cfg: serde_json::Value = if path.exists() {
        let contents = std::fs::read_to_string(path)
            .map_err(|e| format!("Failed to read config {}: {}", path.display(), e))?;
        if contents.trim().is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(&contents)
                .map_err(|e| format!("Failed to parse config {}: {}", path.display(), e))?
        }
    } else {
        serde_json::json!({})
    };

    if !cfg.is_object() {
        return Err(format!(
            "Config file {} is not a JSON object",
            path.display()
        ));
    }

    cfg["allowAutoPermissionMode"] = serde_json::Value::Bool(value);

    let json_str = serde_json::to_string_pretty(&cfg)
        .map_err(|e| format!("Failed to serialize config: {}", e))?;

    platform::write_restricted(path, &json_str)
        .map_err(|e| format!("Failed to write config: {}", e))?;

    Ok(())
}

#[tauri::command]
async fn pick_directory(
    app: tauri::AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app.dialog().file();
    if let Some(ref path) = default_path {
        builder = builder.set_directory(path);
    }
    builder.pick_folder(move |folder| {
        let _ = tx.send(folder.map(|p| p.to_string()));
    });
    let result = rx.await.map_err(|e| e.to_string())?;
    Ok(result)
}

/// Tile the main window to left/right half or maximize.
/// Works around WKWebView consuming keyboard events before macOS WindowServer
/// can process them as system tiling shortcuts (fn+ctrl+arrow).
#[tauri::command]
fn tile_window(window: tauri::Window, direction: String) -> Result<(), String> {
    let monitor = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("No monitor found")?;
    let screen = monitor.size();
    let pos = monitor.position();
    let scale = monitor.scale_factor();

    // Account for menu bar (~25 logical pixels on macOS)
    let menu_bar_height = (25.0 * scale) as i32;
    let usable_height = screen.height as i32 - menu_bar_height;
    let half_width = screen.width / 2;

    match direction.as_str() {
        "left" => {
            window
                .set_position(tauri::PhysicalPosition::new(pos.x, pos.y + menu_bar_height))
                .map_err(|e| e.to_string())?;
            window
                .set_size(tauri::PhysicalSize::new(half_width, usable_height as u32))
                .map_err(|e| e.to_string())?;
        }
        "right" => {
            window
                .set_position(tauri::PhysicalPosition::new(
                    pos.x + half_width as i32,
                    pos.y + menu_bar_height,
                ))
                .map_err(|e| e.to_string())?;
            window
                .set_size(tauri::PhysicalSize::new(half_width, usable_height as u32))
                .map_err(|e| e.to_string())?;
        }
        "maximize" => {
            window
                .set_position(tauri::PhysicalPosition::new(pos.x, pos.y + menu_bar_height))
                .map_err(|e| e.to_string())?;
            window
                .set_size(tauri::PhysicalSize::new(screen.width, usable_height as u32))
                .map_err(|e| e.to_string())?;
        }
        _ => return Err(format!("Unknown direction: {}", direction)),
    }
    Ok(())
}

/// Reveal a path in the OS file manager (Finder on macOS, Explorer on
/// Windows, the default xdg handler on Linux). Used by the sidebar
/// right-click context menu (#4045) to jump to a session's cwd.
///
/// Selects the path itself (rather than opening its parent and leaving the
/// item unselected) on macOS and Windows; Linux's xdg-open does not have a
/// standard "select item" affordance, so we open the directory directly —
/// if the path is a file, we fall back to its parent dir so xdg doesn't
/// launch the default app for that file type.
///
/// Restricted to the `main` window via `require_main_window` so the
/// `dashboard` / `qr_popup` capability surface can't silently shell out to
/// `open` / `explorer` / `xdg-open` (#4045 review).
#[tauri::command]
fn reveal_in_finder(window: tauri::Window, path: String) -> Result<(), String> {
    use std::path::Path;
    use std::process::Command;

    require_main_window(&window)?;

    if path.is_empty() {
        return Err("path is empty".into());
    }
    if !Path::new(&path).exists() {
        return Err(format!("path does not exist: {}", path));
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| format!("failed to spawn open: {}", e))?;
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        // `explorer /select,<path>` is parsed by explorer.exe itself, NOT
        // by CommandLineToArgvW — Rust's normal arg quoting would wrap the
        // whole `/select,...` string in quotes and break the parser. Use
        // `raw_arg` to bypass quoting and wrap only the path in inner
        // quotes so paths containing spaces (e.g. `C:\Program Files\...`)
        // are selected as a single item. See #4045 review.
        use std::os::windows::process::CommandExt;
        Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", path.replace('"', "")))
            .spawn()
            .map_err(|e| format!("failed to spawn explorer: {}", e))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if Path::new(&path).is_dir() {
            path.clone()
        } else {
            Path::new(&path)
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or(path.clone())
        };
        Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("failed to spawn xdg-open: {}", e))?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", unix)))]
    {
        Err("reveal_in_finder is not supported on this platform".into())
    }
}

/// Reject an IPC call that did not originate from the `main` window.
///
/// Used by commands that access privileged resources (microphone, clipboard
/// image data) — restricting them to the main window prevents a compromised
/// `dashboard` or `qr_popup` window from silently invoking the capability
/// after the initial user-granted permission. Generic message so it reads
/// correctly for every caller (#3796).
fn require_main_window(window: &tauri::Window) -> Result<(), String> {
    if window.label() != "main" {
        return Err("this command is restricted to the main window".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn voice_available(window: tauri::Window) -> Result<bool, String> {
    require_main_window(&window)?;
    Ok(speech::is_available())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn start_voice_input(
    window: tauri::Window,
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<speech::SpeechState>>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let s = lock_or_recover(&state);
    speech::start(&s, &app)
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn stop_voice_input(
    window: tauri::Window,
    state: tauri::State<'_, Mutex<speech::SpeechState>>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let s = lock_or_recover(&state);
    speech::stop(&s);
    Ok(())
}

/// #4956 — reset macOS TCC permissions for Microphone + Speech Recognition
/// so a user upgrading past a codesign-hash change (e.g. v0.9.40 shipped
/// the helper-entitlement fix from #4954, but the macOS TCC database
/// remembered the entitlement-less hash) doesn't have to know `tccutil`
/// exists. Surfaced in Settings → Voice Input as a button.
///
/// Runs both `tccutil reset Microphone com.chroxy.desktop` and
/// `tccutil reset SpeechRecognition com.chroxy.desktop`. Either failing
/// individually still returns Err so the UI surfaces the real problem
/// (most likely: macOS prompted for admin elevation and the user
/// cancelled). On success the dashboard surfaces a one-shot confirmation
/// reminding the user to re-grant on the next mic click.
#[cfg(target_os = "macos")]
#[tauri::command]
fn reset_speech_permissions(window: tauri::Window) -> Result<(), String> {
    require_main_window(&window)?;
    // The bundle id is fixed at compile-time in tauri.conf.json; keeping it
    // hard-coded here matches verify-entitlements.sh and the troubleshooting
    // docs so the three references stay aligned by sight.
    const BUNDLE_ID: &str = "com.chroxy.desktop";

    for service in ["Microphone", "SpeechRecognition"] {
        let output = std::process::Command::new("tccutil")
            .args(["reset", service, BUNDLE_ID])
            .output()
            .map_err(|e| format!("Failed to invoke tccutil for {service}: {e}"))?;
        if !output.status.success() {
            // Some tccutil failures only write diagnostics to stdout (or
            // stderr is empty); include both so the UI never shows a blank
            // error string when the exit status is non-zero (#4998 review).
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Err(format!(
                "tccutil reset {service} {BUNDLE_ID} exited with status {}: stderr={} stdout={}",
                output.status.code().unwrap_or(-1),
                stderr.trim(),
                stdout.trim()
            ));
        }
    }
    Ok(())
}

/// Read the current clipboard image and return it as a base64-encoded PNG.
///
/// Returns `Ok(None)` when the clipboard does not currently hold an image —
/// the JS-side Ctrl+V handler surfaces this as a "No image on clipboard"
/// toast (#3748). Returns `Err(...)` only for real platform failures.
#[tauri::command]
fn read_clipboard_image(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<Option<String>, String> {
    use base64::{engine::general_purpose, Engine as _};
    use image::{ColorType, ImageEncoder};
    use tauri_plugin_clipboard_manager::ClipboardExt;

    require_main_window(&window)?;

    let img = match app.clipboard().read_image() {
        Ok(img) => img,
        // The plugin returns Err when the clipboard holds anything other
        // than an image (including empty). Distinguishing those from real
        // backend failures is unreliable across platforms, so we treat
        // every read_image failure as "no image" to give the user a
        // consistent toast. Log the underlying cause to stderr so genuine
        // backend issues (permission denial, platform driver failure)
        // remain diagnosable from the desktop logs (#3796 review).
        Err(e) => {
            eprintln!("[clipboard] read_image returned no image: {}", e);
            return Ok(None);
        }
    };

    let rgba = img.rgba();
    let width = img.width();
    let height = img.height();
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "clipboard image dimensions overflow".to_string())?;
    if rgba.len() != expected {
        return Err(format!(
            "clipboard image buffer size {} does not match {}x{}x4",
            rgba.len(),
            width,
            height
        ));
    }

    let mut png_bytes: Vec<u8> = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut png_bytes);
    encoder
        .write_image(rgba, width, height, ColorType::Rgba8.into())
        .map_err(|e| format!("PNG encode failed: {}", e))?;

    Ok(Some(general_purpose::STANDARD.encode(&png_bytes)))
}

pub fn run() {
    let server_manager = ServerManager::new();
    let ui_supervision_epoch = server_manager.ui_supervision_epoch();
    let mut builder = tauri::Builder::default();

    #[cfg(desktop)]
    {
        builder = builder.plugin(single_instance_init(
            |app: &tauri::AppHandle, _args, _cwd| {
                // Second instance launched: bring the existing main window
                // forward. Shares the one summon path so the two can't drift.
                window::show_window(app);
            },
        ));
    }

    builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        // #5281 ② — global "summon" shortcut. Any registered shortcut (we only
        // ever register the one summon accelerator) brings the main window
        // forward. Registration is opt-in via DesktopSettings.summon_hotkey,
        // done in setup() below.
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        window::show_window(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_server_info,
            open_settings,
            connect_to_daemon,
            get_server_logs,
            get_startup_logs,
            start_server,
            stop_server,
            restart_server,
            discover_lan_servers,
            get_qr_code_svg,
            pick_directory,
            check_dependencies,
            get_setup_state,
            save_setup_config,
            get_tunnel_mode,
            set_tunnel_mode,
            get_expose_on_lan,
            set_expose_on_lan,
            get_app_settings,
            set_auto_start_server,
            set_start_at_login,
            set_app_port,
            get_summon_hotkey,
            set_summon_hotkey,
            get_allow_auto_permission_mode,
            set_allow_auto_permission_mode,
            get_default_permission_mode,
            set_default_permission_mode,
            update_tray_badge,
            send_session_notification,
            #[cfg(target_os = "macos")]
            voice_available,
            #[cfg(target_os = "macos")]
            start_voice_input,
            #[cfg(target_os = "macos")]
            stop_voice_input,
            #[cfg(target_os = "macos")]
            reset_speech_permissions,
            tile_window,
            read_clipboard_image,
            reveal_in_finder,
        ])
        .manage(ui_supervision_epoch)
        .manage(Mutex::new(server_manager))
        .manage(Mutex::new(DesktopSettings::load()))
        .manage(Mutex::new(TrayRuntime::default()))
        .manage({
            #[cfg(target_os = "macos")]
            { Mutex::new(speech::SpeechState::new()) }
            #[cfg(not(target_os = "macos"))]
            { Mutex::new(()) }
        })
        .on_menu_event(|app, event| {
            // #4695 / #4942 — app-menu (macOS menu bar) item dispatch.
            // Tray menu events are handled by their own builder-scoped
            // closure (`on_menu_event` in build_tray_menu). The two
            // surfaces intentionally use disjoint id namespaces:
            //   - tray:    "start", "stop", "dashboard", …
            //   - app-menu: "app_menu:<action>" (this match)
            // The `app_menu:` prefix means stray cross-fires would
            // simply no-op rather than accidentally invoke the wrong
            // tray handler.
            //
            // Two routing classes:
            //   1. Server-control / tunnel / Help-browser actions —
            //      call the existing tray handlers directly. No
            //      dashboard round-trip is needed; the tray handlers
            //      already know how to keep both menus' state in sync.
            //   2. Dashboard-state actions (new session, sidebar
            //      toggle, plan mode, etc.) — emit `menu://<action>`
            //      so the dashboard's `useTauriMenuEvents` hook can
            //      route to a React-side callback supplied by App.tsx.
            //      Whether that callback is shared with another UI
            //      affordance (button, palette entry, …) is decided
            //      by App.tsx, not here.
            let id = event.id().as_ref();
            if let Some(action) = id.strip_prefix("app_menu:") {
                // The app-menu surface emitting these ids is itself
                // macOS-only today (see the menu builder block below),
                // so gate the arms that call macOS-only helpers to
                // match.
                #[cfg(target_os = "macos")]
                {
                    match action {
                        "shell-start" => { handle_start_checked(app); return; }
                        "shell-stop" => { handle_stop(app); return; }
                        "shell-restart" => { handle_restart(app); return; }
                        "shell-open-in-finder" => {
                            handle_open_config_in_finder(app);
                            return;
                        }
                        "shell-open-console" => { handle_console(app); return; }
                        "tunnel-quick" => {
                            handle_set_tunnel_mode(app, "quick");
                            return;
                        }
                        "tunnel-named" => {
                            handle_set_tunnel_mode(app, "named");
                            return;
                        }
                        "tunnel-none" => {
                            handle_set_tunnel_mode(app, "none");
                            return;
                        }
                        "help-documentation" => {
                            handle_open_url(
                                app,
                                "https://github.com/blamechris/chroxy#readme",
                            );
                            return;
                        }
                        "help-report-issue" => {
                            handle_open_url(
                                app,
                                "https://github.com/blamechris/chroxy/issues/new",
                            );
                            return;
                        }
                        "help-check-updates" => {
                            handle_check_updates(app);
                            return;
                        }
                        // #4942 — Window > Bring All to Front. Handled
                        // Rust-side because the dashboard has no state
                        // to mutate AND because the unconditional
                        // `window::show_window(app)` below only raises
                        // the `main` webview — it misses secondary
                        // windows like `qr_popup` (built by
                        // `handle_show_qr`). Iterate every webview
                        // window and call `show()` + `set_focus()` so
                        // a click here actually brings ALL Chroxy
                        // windows forward.
                        "window-bring-all-to-front" => {
                            handle_bring_all_to_front(app);
                            return;
                        }
                        _ => {}
                    }
                }
                // #9079 — on the bundled page there is no dashboard to hear
                // `menu://…`: Preferences…, Tunnel › Settings… and Connect to
                // Server… are acted on by the page itself.
                if let app_settings::MenuRoute::AppPage { action: page_action, section } =
                    app_settings::route_app_menu(action, main_window_on_app_page(app))
                {
                    let _ = app.emit_to(
                        window::MAIN_LABEL,
                        app_settings::PAGE_ACTION_EVENT,
                        serde_json::json!({ "action": page_action, "section": section }),
                    );
                    window::show_window(app);
                    return;
                }
                // Default route: emit `menu://<action>` for the
                // dashboard's `useTauriMenuEvents` hook to consume.
                // Covers File > New Session, File > Connect to Server…,
                // File > Disconnect, View > *, Tunnel > Settings…,
                // Chroxy > Preferences…, etc.
                let event_name = format!("menu://{}", action);
                let _ = app.emit(&event_name, ());
                // Make sure the main window is foregrounded so the
                // user sees the dashboard react (otherwise a menu
                // click with the window minimized would silently
                // no-op).
                window::show_window(app);
            }
        })
        // #9079 — the menu items that need a dashboard follow what the main window
        // shows: enabled for a dashboard, disabled for the bundled page.
        .on_page_load(|webview, payload| {
            if app_settings::page_load_syncs_menu(
                webview.label(),
                payload.event() == tauri::webview::PageLoadEvent::Finished,
            ) {
                #[cfg(target_os = "macos")]
                set_dashboard_menu_items_enabled(
                    webview.app_handle(),
                    app_settings::dashboard_items_enabled(payload.url()),
                );
            }
        })
        .setup(|app| {
            // #7367 — own the notification centre's delegate from launch, not from
            // the first notification, so a click on a card left over from before
            // a relaunch has a delegate (and the click sink) to land on. Same gate
            // as the delivery route; idempotent with the per-delivery re-assert.
            #[cfg(target_os = "macos")]
            if notification_click::macos::available() {
                install_notification_click_sink(app.handle());
                if let Err(e) = notification_click::macos::install_delegate() {
                    eprintln!("[notifications] could not install the click delegate: {e}");
                }
            }
            // App menu bar — required for macOS Sequoia window tiling keyboard shortcuts.
            // macOS routes fn+ctrl+arrow through the Window menu's "Move & Resize" items.
            // Without a Window submenu, those shortcuts silently do nothing.
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::AboutMetadata;
                // #4942 — "Preferences…" appended to the Chroxy
                // submenu so ⌘, opens the dashboard SettingsPanel from
                // the menu bar (the dashboard already binds ⌘, via
                // `settings.open`; macOS will route the chord through
                // the menu bar first once an item with that accelerator
                // is installed).
                let preferences_item = MenuItemBuilder::with_id(
                    "app_menu:preferences",
                    "Preferences…",
                )
                .accelerator("CmdOrCtrl+,")
                .build(app)?;
                let app_menu = SubmenuBuilder::new(app, "Chroxy")
                    .about(Some(AboutMetadata::default()))
                    .separator()
                    .item(&preferences_item)
                    .separator()
                    .quit()
                    .build()?;
                // #4695 — File menu. v1 ships with a single item ("New
                // Session") so the most-used action has a menu-bar entry
                // matching Terminal.app / iTerm / VS Code muscle memory.
                // The accelerator is `Cmd+N`, matching the dashboard's
                // `session.new` shortcut definition; macOS routes the
                // chord through the menu bar first when one is
                // installed, so this entry also serves as the system-
                // level Cmd+N hint.
                // The dashboard-only items start disabled: the window starts on the
                // bundled page, and `on_page_load` enables them once a dashboard
                // loads (#9079).
                let new_session_item = MenuItemBuilder::with_id("app_menu:new-session", "New Session")
                    .accelerator("CmdOrCtrl+N")
                    .enabled(false)
                    .build(app)?;
                // #4942 — Connect to Server… / Disconnect siblings.
                // Cmd+O matches "open a connection" muscle memory from
                // Terminal.app / iTerm; Shift+Cmd+D mirrors Apple's HIG
                // for disconnect actions.
                let connect_item = MenuItemBuilder::with_id(
                    "app_menu:connect-to-server",
                    "Connect to Server…",
                )
                .accelerator("CmdOrCtrl+O")
                .build(app)?;
                let disconnect_item = MenuItemBuilder::with_id(
                    "app_menu:disconnect",
                    "Disconnect",
                )
                .accelerator("Shift+CmdOrCtrl+D")
                .enabled(false)
                .build(app)?;
                let file_menu = SubmenuBuilder::new(app, "File")
                    .item(&new_session_item)
                    .separator()
                    .item(&connect_item)
                    .item(&disconnect_item)
                    .build()?;
                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                // #4942 — Shell submenu. Items mirror tray entries
                // (Start / Stop / Restart / Open Console). "Open in
                // Finder" reveals ~/.chroxy/ so the user can inspect
                // server config / logs without leaving the app. All
                // five items dispatch to existing handlers in
                // `on_menu_event` (no dashboard round-trip).
                let shell_start = MenuItemBuilder::with_id(
                    "app_menu:shell-start",
                    "Start Server",
                )
                .build(app)?;
                let shell_stop = MenuItemBuilder::with_id(
                    "app_menu:shell-stop",
                    "Stop Server",
                )
                .build(app)?;
                let shell_restart = MenuItemBuilder::with_id(
                    "app_menu:shell-restart",
                    "Restart Server",
                )
                .build(app)?;
                let shell_open_in_finder = MenuItemBuilder::with_id(
                    "app_menu:shell-open-in-finder",
                    "Open in Finder",
                )
                .build(app)?;
                let shell_open_console = MenuItemBuilder::with_id(
                    "app_menu:shell-open-console",
                    "Open Console",
                )
                .build(app)?;
                let shell_menu = SubmenuBuilder::new(app, "Shell")
                    .item(&shell_start)
                    .item(&shell_stop)
                    .item(&shell_restart)
                    .separator()
                    .item(&shell_open_in_finder)
                    .item(&shell_open_console)
                    .build()?;
                // #4942 — View submenu. Items dispatch to the
                // dashboard (the toggles all live in App-level React
                // state). The accelerators intentionally match the
                // dashboard shortcut registry defaults so the menu-
                // bar entry serves as the canonical key-binding hint:
                //   - Toggle Sidebar:    ⌘B  (`sidebar.toggle`)
                //   - Cycle Permission Mode: ⇧⌥P (`session.togglePlanMode`;
                //     #6761 — it cycles the permission modes the header
                //     select offers; the id keeps its old name so stored
                //     rebindings and the menu event keep working
                //     — #8084: the registry default used to be
                //     Shift+Tab, which broke reverse-tab focus
                //     navigation everywhere outside a text input and
                //     macOS menus couldn't represent it anyway; this
                //     menu already used Shift+Alt+P as the
                //     non-colliding chord, and the registry default
                //     was moved to match it)
                //   - Show QR:           ⇧⌘Q
                //   - Reload:            ⌘R  (Tauri webview reload)
                // Cmd+\ ("cycle split") from the proposal collides
                // with the existing `view.cycleSplit` registry binding
                // and is not duplicated here — the dashboard already
                // handles that chord via the registry.
                let view_toggle_sidebar = MenuItemBuilder::with_id(
                    "app_menu:view-toggle-sidebar",
                    "Toggle Sidebar",
                )
                .accelerator("CmdOrCtrl+B")
                .enabled(false)
                .build(app)?;
                let view_toggle_plan_mode = MenuItemBuilder::with_id(
                    "app_menu:view-toggle-plan-mode",
                    "Cycle Permission Mode",
                )
                .accelerator("Shift+Alt+P")
                .enabled(false)
                .build(app)?;
                let view_show_qr = MenuItemBuilder::with_id(
                    "app_menu:view-show-qr",
                    "Show QR Code",
                )
                .accelerator("Shift+CmdOrCtrl+Q")
                .enabled(false)
                .build(app)?;
                let view_reload = MenuItemBuilder::with_id(
                    "app_menu:view-reload",
                    "Reload",
                )
                .accelerator("CmdOrCtrl+R")
                .enabled(false)
                .build(app)?;
                let view_menu = SubmenuBuilder::new(app, "View")
                    .item(&view_toggle_sidebar)
                    .item(&view_toggle_plan_mode)
                    .separator()
                    .item(&view_show_qr)
                    .item(&view_reload)
                    .build()?;
                // #4942 — Tunnel submenu. Radios mirror the tray
                // menu's tunnel-mode submenu (`tunnel_quick` /
                // `tunnel_named` / `tunnel_none`) and dispatch to the
                // same Rust handler (`handle_set_tunnel_mode`), which
                // keeps both menus' checked state in sync. "Tunnel
                // Settings…" routes to the dashboard so it can open
                // the Settings panel.
                let current_tunnel = {
                    let s = app.state::<Mutex<DesktopSettings>>();
                    let g = lock_or_recover(&s);
                    g.tunnel_mode.clone()
                };
                let tunnel_quick_app = CheckMenuItemBuilder::with_id(
                    "app_menu:tunnel-quick",
                    "Quick Tunnel",
                )
                .checked(current_tunnel == "quick")
                .build(app)?;
                let tunnel_named_app = CheckMenuItemBuilder::with_id(
                    "app_menu:tunnel-named",
                    "Named Tunnel",
                )
                .checked(current_tunnel == "named")
                .build(app)?;
                let tunnel_none_app = CheckMenuItemBuilder::with_id(
                    "app_menu:tunnel-none",
                    "No Tunnel",
                )
                .checked(current_tunnel == "none")
                .build(app)?;
                let tunnel_settings_item = MenuItemBuilder::with_id(
                    "app_menu:tunnel-settings",
                    "Tunnel Settings…",
                )
                .build(app)?;
                let tunnel_menu = SubmenuBuilder::new(app, "Tunnel")
                    .item(&tunnel_quick_app)
                    .item(&tunnel_named_app)
                    .item(&tunnel_none_app)
                    .separator()
                    .item(&tunnel_settings_item)
                    .build()?;
                // #4942 — Window submenu. Append "Bring All to Front"
                // as a custom item — Tauri's SubmenuBuilder doesn't
                // expose a predefined `bring_all_to_front()` today.
                let bring_all_to_front = MenuItemBuilder::with_id(
                    "app_menu:window-bring-all-to-front",
                    "Bring All to Front",
                )
                .build(app)?;
                let window_menu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .close_window()
                    .separator()
                    .item(&bring_all_to_front)
                    .build()?;
                // #4942 — Help submenu. Documentation / Report Issue
                // open browser URLs Rust-side; Check for Updates
                // reuses the tray's `handle_check_updates`.
                let help_documentation = MenuItemBuilder::with_id(
                    "app_menu:help-documentation",
                    "Documentation",
                )
                .build(app)?;
                let help_report_issue = MenuItemBuilder::with_id(
                    "app_menu:help-report-issue",
                    "Report Issue",
                )
                .build(app)?;
                let help_check_updates = MenuItemBuilder::with_id(
                    "app_menu:help-check-updates",
                    "Check for Updates",
                )
                .build(app)?;
                let help_menu = SubmenuBuilder::new(app, "Help")
                    .item(&help_documentation)
                    .item(&help_report_issue)
                    .separator()
                    .item(&help_check_updates)
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .item(&app_menu)
                    .item(&file_menu)
                    .item(&edit_menu)
                    .item(&shell_menu)
                    .item(&view_menu)
                    .item(&tunnel_menu)
                    .item(&window_menu)
                    .item(&help_menu)
                    .build()?;
                app.set_menu(menu)?;

                // #4942 — Track app-menu item handles so we can keep
                // the Shell submenu's enabled state in sync with the
                // server status (via `update_menu_state`) and the
                // Tunnel radios in sync with `handle_set_tunnel_mode`.
                app.manage(Mutex::new(AppMenuItems {
                    shell_start: shell_start.clone(),
                    shell_stop: shell_stop.clone(),
                    shell_restart: shell_restart.clone(),
                    shell_open_console: shell_open_console.clone(),
                    tunnel_quick: tunnel_quick_app.clone(),
                    tunnel_named: tunnel_named_app.clone(),
                    tunnel_none: tunnel_none_app.clone(),
                    dashboard_items: vec![
                        ("new-session", new_session_item.clone()),
                        ("disconnect", disconnect_item.clone()),
                        ("view-toggle-sidebar", view_toggle_sidebar.clone()),
                        ("view-toggle-plan-mode", view_toggle_plan_mode.clone()),
                        ("view-show-qr", view_show_qr.clone()),
                        ("view-reload", view_reload.clone()),
                    ],
                }));
                // The window may already have loaded something other than the
                // bundled page by now; follow its URL rather than assume.
                if let Some(url) = app.get_webview_window(window::MAIN_LABEL).and_then(|w| w.url().ok()) {
                    set_dashboard_menu_items_enabled(app.handle(), app_settings::dashboard_items_enabled(&url));
                }

                // Workaround for Tauri bug #13605: Tauri's SubmenuBuilder doesn't
                // register the Window submenu with NSApp.windowsMenu, so macOS
                // never adds "Move & Resize" tiling items. We set it manually via
                // the cocoa crate to enable fn+ctrl+arrow tiling shortcuts.
                unsafe {
                    use cocoa::base::{id, nil};
                    use cocoa::appkit::NSApp;
                    use objc::{msg_send, sel, sel_impl};

                    let ns_app: id = NSApp();
                    let main_menu: id = msg_send![ns_app, mainMenu];
                    if main_menu != nil {
                        let count: isize = msg_send![main_menu, numberOfItems];
                        for i in 0..count {
                            let item: id = msg_send![main_menu, itemAtIndex:i];
                            if item != nil {
                                let submenu: id = msg_send![item, submenu];
                                if submenu != nil {
                                    let title: id = msg_send![submenu, title];
                                    if title == nil { continue; }
                                    let utf8: *const std::os::raw::c_char = msg_send![title, UTF8String];
                                    if utf8.is_null() { continue; }
                                    let title_str = std::ffi::CStr::from_ptr(utf8)
                                        .to_str().unwrap_or("");
                                    if title_str == "Window" {
                                        let _: () = msg_send![ns_app, setWindowsMenu:submenu];
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // First-run: generate config if needed
            let is_first_run = setup::ensure_config();
            IS_FIRST_RUN.store(is_first_run, Ordering::Relaxed);

            // Restore saved window position and size
            if let Some(win) = app.get_webview_window("main") {
                let settings = app.state::<Mutex<DesktopSettings>>();
                let s = lock_or_recover(&settings);
                if let (Some(x), Some(y)) = (s.last_window_x, s.last_window_y) {
                    // Validate position is on a visible monitor before restoring
                    let on_screen = win.available_monitors().map(|monitors| {
                        monitors.iter().any(|m| {
                            let pos = m.position();
                            let size = m.size();
                            let mx = pos.x as f64;
                            let my = pos.y as f64;
                            let mw = size.width as f64;
                            let mh = size.height as f64;
                            x >= mx && x < mx + mw && y >= my && y < my + mh
                        })
                    }).unwrap_or(false);
                    if on_screen {
                        let _ = win.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
                    }
                    // If off-screen, fall through to Tauri's default center behavior
                }
                if let (Some(w), Some(h)) = (s.last_window_width, s.last_window_height) {
                    let w = w.max(200.0) as u32;
                    let h = h.max(200.0) as u32;
                    let _ = win.set_size(tauri::PhysicalSize::new(w, h));
                }
            }

            // Enable macOS Sequoia window tiling (Fn+Ctrl+Arrow shortcuts).
            // Tauri/tao doesn't set FullScreenPrimary by default, so macOS
            // doesn't consider the window a tiling candidate.
            #[cfg(target_os = "macos")]
            if let Some(win) = app.get_webview_window("main") {
                use cocoa::appkit::NSWindow;
                use cocoa::base::id;
                if let Ok(raw) = win.ns_window() {
                    let ns_win = raw as id;
                    unsafe {
                        let mut behavior = ns_win.collectionBehavior();
                        // FullScreenPrimary (1 << 7): enables green-button fullscreen + tiling
                        behavior |= cocoa::appkit::NSWindowCollectionBehavior::NSWindowCollectionBehaviorFullScreenPrimary;
                        // FullScreenAllowsTiling (1 << 11): added in macOS 15 Sequoia
                        // for keyboard-driven tiling (Fn+Ctrl+Arrow). Not in the cocoa
                        // crate yet, so we set the raw bit directly.
                        let bits = behavior.bits() | (1 << 11);
                        behavior = cocoa::appkit::NSWindowCollectionBehavior::from_bits_retain(bits);
                        ns_win.setCollectionBehavior_(behavior);
                    }
                }
            }

            setup_tray(app)?;

            // #5281 ② — register the opt-in global summon hotkey, if configured.
            {
                let settings = app.state::<Mutex<DesktopSettings>>();
                let settings_guard = lock_or_recover(&settings);
                let accel = settings_guard.effective_summon_hotkey();
                drop(settings_guard);
                if let Some(accel) = accel {
                    match register_summon_hotkey(app.handle(), &accel) {
                        Ok(()) => eprintln!("[hotkey] summon shortcut registered: {}", accel),
                        Err(e) => eprintln!("[hotkey] {}", e),
                    }
                }
            }

            // Auto-start server on launch if configured (skip on first run — wizard handles it)
            if !is_first_run {
                let settings = app.state::<Mutex<DesktopSettings>>();
                let auto_start = lock_or_recover(&settings).auto_start_server;
                drop(settings);
                let config = config::load_config();
                match startup_action(auto_start, config.api_token.is_some()) {
                    StartupAction::StartOwn => {
                        // With a chroxy service installed the start may wait up to
                        // 30 s for it (#8890); keep that off the setup thread.
                        if tray_state::chroxy_service_installed() {
                            let app_handle = app.handle().clone();
                            std::thread::spawn(move || handle_start(&app_handle, StartOrigin::Launch));
                        } else {
                            handle_start(app.handle(), StartOrigin::Launch)
                        }
                    }
                    // #6015 — client mode: adopt an already-running external server
                    // instead of hanging on the splash. Probe /health on the
                    // configured port; navigate to its dashboard on success, or
                    // surface an actionable error (not an indefinite spinner).
                    StartupAction::AdoptExternal => {
                        let app_handle = app.handle().clone();
                        let port = config.port;
                        std::thread::spawn(move || {
                            if probe_external_health(port) {
                                show_adopted_daemon(&app_handle, port);
                            } else {
                                window::emit_server_error(
                                    &app_handle,
                                    &format!(
                                        "No Chroxy daemon that proves its identity was found on port {}. Start a server, or enable Auto-start Server in Settings.",
                                        port
                                    ),
                                );
                            }
                        });
                    }
                    // #6124 — auto-start is on but no token yet. The pairing /
                    // first-run flow normally mints one, but if it never
                    // completes (wizard dismissed, token expected-but-absent)
                    // the splash would hang forever — the same failure class
                    // #6015 fixes on the client branch. Surface an actionable
                    // message instead of a silent spinner.
                    StartupAction::Skip => window::emit_server_error(
                        app.handle(),
                        "Auto-start is on but no access token was found. Complete pairing, or paste a token in Settings.",
                    ),
                }
            }

            // #8267 — keep the tray in step with an externally managed daemon on
            // the configured port. Started after the launch-time start/adopt
            // decision so the first probe sees the app-managed server's state.
            spawn_port_watcher(app.handle().clone());

            // Silent update check on launch
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use tauri_plugin_updater::UpdaterExt;
                if let Ok(updater) = app_handle.updater() {
                    if let Ok(Some(update)) = updater.check().await {
                        let _ = app_handle.emit("update_available", &update.version);
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            // Save window position/size on move or resize
            if let tauri::WindowEvent::Moved(pos) = event {
                let app = window.app_handle();
                if let Some(settings) = app.try_state::<Mutex<DesktopSettings>>() {
                    let mut s = lock_or_recover(&settings);
                    s.last_window_x = Some(pos.x as f64);
                    s.last_window_y = Some(pos.y as f64);
                    let _ = s.save();
                }
            }
            if let tauri::WindowEvent::Resized(size) = event {
                let app = window.app_handle();
                if let Some(settings) = app.try_state::<Mutex<DesktopSettings>>() {
                    let mut s = lock_or_recover(&settings);
                    s.last_window_width = Some(size.width as f64);
                    s.last_window_height = Some(size.height as f64);
                    let _ = s.save();
                }
            }
            // Closing the main window stops the server and quits the app;
            // auxiliary windows (the QR popup) just close (#9942).
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let app = window.app_handle();
                handle_close_request(
                    window.label(),
                    || {
                        if let Some(mgr) = app.try_state::<Mutex<ServerManager>>() {
                            let mut mgr = lock_or_recover(&mgr);
                            mgr.stop();
                        }
                    },
                    || app.exit(0),
                );
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // Catch all app-exit paths (Cmd+Q, app menu Quit, AppleScript
            // `tell application "Chroxy" to quit`, etc.) so the spawned Node
            // server child gets a graceful SIGTERM and releases port 8765
            // before Tauri tears down. Without this, the child gets
            // reparented to launchd on macOS and holds the port, blocking
            // the next launch with "Port 8765 is already in use" (#3696).
            //
            // The WindowEvent::CloseRequested handler above already covers
            // window-close-driven exits, but those events do not fire for
            // tray-only quit paths. Routing through ExitRequested gives us
            // a single chokepoint that ServerManager::stop() — which already
            // implements SIGTERM + 5s grace + SIGKILL fallback — can use to
            // flush session-state.json before the process dies.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                if let Some(mgr) = app_handle.try_state::<Mutex<ServerManager>>() {
                    let mut mgr = lock_or_recover(&mgr);
                    mgr.stop();
                }
            }
        });
}

/// Whether a close request on the window labelled `label` shuts the daemon down
/// and quits the app. Only the main window does; auxiliary windows such as the
/// QR popup close on their own without touching the daemon (#9942).
fn close_request_quits_app(label: &str) -> bool {
    label == window::MAIN_LABEL
}

/// The close-request policy: only a quitting window runs `stop` then `exit`;
/// any other window runs neither and simply closes (#9942).
fn handle_close_request(label: &str, stop: impl FnOnce(), exit: impl FnOnce()) {
    if close_request_quits_app(label) {
        stop();
        exit();
    }
}

/// Register the opt-in global summon shortcut, returning any registration
/// error (malformed accelerator or OS-level conflict) so the caller can decide
/// how to handle it: surface it to the user for a runtime change
/// (`set_summon_hotkey`), or just log it for the best-effort startup
/// registration — the tray "Show Chroxy" item is always available as a
/// fallback. (#5281 ②, #5294)
fn register_summon_hotkey(app: &tauri::AppHandle, accelerator: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    app.global_shortcut()
        .register(accelerator)
        .map_err(|e| format!("failed to register summon shortcut '{}': {}", accelerator, e))
}

fn setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // #5281 ② — always-available "summon" affordance: bring the main window
    // forward from the tray, regardless of server state or any global hotkey.
    let show_window_item =
        MenuItemBuilder::with_id("show_window", "Show Chroxy").build(app)?;
    let status = MenuItemBuilder::with_id("server_status", "Server stopped")
        .enabled(false)
        .build(app)?;
    let start = MenuItemBuilder::with_id("start", "Start Server").build(app)?;
    let stop = MenuItemBuilder::with_id("stop", "Stop Server")
        .enabled(false)
        .build(app)?;
    let restart = MenuItemBuilder::with_id("restart", "Restart Server")
        .enabled(false)
        .build(app)?;
    let dashboard = MenuItemBuilder::with_id("dashboard", "Open Dashboard")
        .enabled(false)
        .build(app)?;
    let console = MenuItemBuilder::with_id("console", "Console")
        .enabled(false)
        .build(app)?;
    let show_qr = MenuItemBuilder::with_id("show_qr", "Show QR Code")
        .enabled(false)
        .build(app)?;

    // Settings toggles
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
    let auto_start_login = CheckMenuItemBuilder::with_id("auto_start_login", "Start at Login")
        .checked(autostart_enabled)
        .build(app)?;

    let settings = app.state::<Mutex<DesktopSettings>>();
    let settings_guard = lock_or_recover(&settings);
    let auto_start_server_checked = settings_guard.auto_start_server;
    let current_tunnel = settings_guard.tunnel_mode.clone();
    drop(settings_guard);

    let auto_start_server = CheckMenuItemBuilder::with_id("auto_start_server", "Auto-start Server")
        .checked(auto_start_server_checked)
        .build(app)?;

    // Tunnel mode submenu
    let tunnel_quick = CheckMenuItemBuilder::with_id("tunnel_quick", "Quick Tunnel")
        .checked(current_tunnel == "quick")
        .build(app)?;
    let tunnel_named = CheckMenuItemBuilder::with_id("tunnel_named", "Named Tunnel")
        .checked(current_tunnel == "named")
        .build(app)?;
    let tunnel_none = CheckMenuItemBuilder::with_id("tunnel_none", "Local Only")
        .checked(current_tunnel == "none")
        .build(app)?;

    let tunnel_submenu = SubmenuBuilder::with_id(app, "tunnel_mode", "Tunnel Mode")
        .item(&tunnel_quick)
        .item(&tunnel_named)
        .item(&tunnel_none)
        .build()?;

    let check_updates =
        MenuItemBuilder::with_id("check_updates", "Check for Updates").build(app)?;

    let quit = MenuItemBuilder::with_id("quit", "Quit Chroxy").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&show_window_item])
        .separator()
        .items(&[&status, &start, &stop, &restart])
        .separator()
        .items(&[&dashboard, &console, &show_qr])
        .separator()
        .item(&auto_start_login)
        .item(&auto_start_server)
        .item(&tunnel_submenu)
        .separator()
        .item(&check_updates)
        .separator()
        .items(&[&quit])
        .build()?;

    app.manage(Mutex::new(TrayMenuItems {
        status: status.clone(),
        start: start.clone(),
        stop: stop.clone(),
        restart: restart.clone(),
        dashboard: dashboard.clone(),
        console: console.clone(),
        show_qr: show_qr.clone(),
        check_updates: check_updates.clone(),
        auto_start_login: auto_start_login.clone(),
        auto_start_server: auto_start_server.clone(),
        tunnel_quick: tunnel_quick.clone(),
        tunnel_named: tunnel_named.clone(),
        tunnel_none: tunnel_none.clone(),
    }));

    // Load tray icon from embedded PNG (not from config — avoids dual tray icon conflict)
    let icon_bytes = include_bytes!("../icons/tray-icon.png");
    let img = image::load_from_memory(icon_bytes)
        .expect("decode tray icon")
        .to_rgba8();
    let (w, h) = img.dimensions();
    let icon = tauri::image::Image::new_owned(img.into_raw(), w, h);

    let tray = TrayIconBuilder::new()
        .icon(icon)
        .icon_as_template(false)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip("Chroxy")
        .on_menu_event(move |app, event| {
            let id = event.id().as_ref();
            match id {
                "show_window" => window::show_window(app),
                "start" => handle_start_checked(app),
                "stop" => handle_stop(app),
                "restart" => handle_restart(app),
                "dashboard" => handle_dashboard(app),
                "console" => handle_console(app),
                "show_qr" => handle_show_qr(app),
                "auto_start_login" => handle_toggle_login(app),
                "auto_start_server" => handle_toggle_auto_start(app),
                "tunnel_quick" => handle_set_tunnel_mode(app, "quick"),
                "tunnel_named" => handle_set_tunnel_mode(app, "named"),
                "tunnel_none" => handle_set_tunnel_mode(app, "none"),
                "check_updates" => handle_check_updates(app),
                "quit" => {
                    if let Some(mgr) = app.try_state::<Mutex<ServerManager>>() {
                        let mut mgr = lock_or_recover(&mgr);
                        mgr.stop();
                    }
                    app.exit(0);
                }
                _ => {}
            }
        })
        .build(app)?;

    // Keep tray icon alive for the entire app lifetime.
    // TrayIcon is registered with the app but the local reference must not be dropped
    // on older Tauri versions where Drop removes the tray.
    std::mem::forget(tray);

    Ok(())
}

/// What the tray last rendered from: the app-managed server's state plus what the
/// configured port looked like when it was not ours (#8267). Kept together so any
/// change to either re-derives the whole menu from [`tray_state::tray_plan`]
/// instead of patching individual items.
#[derive(Clone, Copy)]
struct TrayRuntime {
    menu: MenuState,
    port: PortState,
    /// A verified daemon missed one observation; the next one confirms it
    /// ([`tray_state::next_external`]).
    pending_downgrade: bool,
}

impl Default for TrayRuntime {
    fn default() -> Self {
        Self { menu: MenuState::Stopped, port: PortState::Free, pending_downgrade: false }
    }
}

fn tray_runtime(app: &tauri::AppHandle) -> TrayRuntime {
    app.try_state::<Mutex<TrayRuntime>>()
        .map(|s| *lock_or_recover(&s))
        .unwrap_or_default()
}

/// The port of a verified chroxy daemon this app did not start, if there is one.
/// Only meaningful while the app-managed server is not itself active.
fn external_daemon_port(app: &tauri::AppHandle) -> Option<u16> {
    let rt = tray_runtime(app);
    tray_state::external_port(rt.menu, rt.port)
}

fn update_menu_state(app: &tauri::AppHandle, state: MenuState) {
    let Some(runtime) = app.try_state::<Mutex<TrayRuntime>>() else {
        return;
    };
    lock_or_recover(&runtime).menu = state;
    render_tray(app);
}

/// Record what is listening on the configured port and re-render the menu.
fn update_port_state(app: &tauri::AppHandle, port: PortState) {
    let Some(runtime) = app.try_state::<Mutex<TrayRuntime>>() else {
        return;
    };
    {
        let mut rt = lock_or_recover(&runtime);
        rt.pending_downgrade = false;
        if rt.port == port {
            return;
        }
        rt.port = port;
    }
    render_tray(app);
}

/// Fold one observation of the configured port into the tray's state through
/// [`tray_state::next_external`]: leaving `Chroxy` takes two observations, so one
/// missed challenge does not flip a daemon the tray was showing. The watcher and a
/// refused handoff both report through here and share the count.
// Stays a `()` wrapper: callers that only record an observation do not use the
// folded state, and the pin `the_window_hands_over_only_through_the_handoff_steps`
// (tests/start_origin_call_sites.rs) matches `refuse_handoff`'s exact spelling,
// `crate::observe_port(app, crate::tray_state::PortState::Foreign(port))`; the
// qr path's `&|p| observe_port(app, PortState::Foreign(p))` is pinned there too.
pub(crate) fn observe_port(app: &tauri::AppHandle, observed: PortState) {
    observe_port_folded(app, observed);
}

/// [`observe_port`] that returns the FOLDED state (what the tray now shows), so a
/// caller that acts on a verified daemon (the watcher's handoff, #9078) acts only
/// after the two-observation rule, never on a single raw reading.
pub(crate) fn observe_port_folded(app: &tauri::AppHandle, observed: PortState) -> PortState {
    let Some(runtime) = app.try_state::<Mutex<TrayRuntime>>() else {
        return observed;
    };
    let (changed, folded) = {
        let mut rt = lock_or_recover(&runtime);
        let (next, pending) = tray_state::next_external(rt.port, observed, rt.pending_downgrade);
        rt.pending_downgrade = pending;
        let changed = rt.port != next;
        rt.port = next;
        (changed, next)
    };
    if changed {
        render_tray(app);
    }
    folded
}

/// Re-render the menu from the CURRENT [`TrayRuntime`], on the main thread.
///
/// Tauri's menu setters, called off the main thread, block until the main thread
/// has run them. Holding a lock that main-thread handlers also take across those
/// calls would deadlock (the watcher waits on main, main waits on the lock), so no
/// lock is held across a setter: the render reads the runtime, copies the item
/// handles out, releases both locks, and only then sets. Rendering always reads
/// the latest state when it runs, so two renders queued out of order still end on
/// the newest plan.
fn render_tray(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let rt = tray_runtime(&handle);
        apply_tray_plan(&handle, &tray_state::tray_plan(rt.menu, rt.port));
    });
}

fn apply_tray_plan(app: &tauri::AppHandle, plan: &TrayPlan) {
    // Clone the (Arc-backed) handles out and drop the lock before touching them.
    let tray = app.try_state::<Mutex<TrayMenuItems>>().map(|items| {
        let i = lock_or_recover(&items);
        (
            i.status.clone(),
            i.start.clone(),
            i.stop.clone(),
            i.restart.clone(),
            i.dashboard.clone(),
            i.console.clone(),
            i.show_qr.clone(),
        )
    });
    if let Some((status, start, stop, restart, dashboard, console, show_qr)) = tray {
        let _ = status.set_text(&plan.status_label);
        let _ = start.set_text(&plan.start_label);
        let _ = stop.set_text(&plan.stop_label);
        let _ = restart.set_text(&plan.restart_label);
        let _ = start.set_enabled(plan.start);
        let _ = stop.set_enabled(plan.stop);
        let _ = restart.set_enabled(plan.restart);
        let _ = dashboard.set_enabled(plan.dashboard);
        let _ = console.set_enabled(plan.console);
        let _ = show_qr.set_enabled(plan.show_qr);
    }
    // #4942 — mirror the gating on the macOS app-menu Shell submenu so
    // the menu-bar entries reflect server status the same way the tray
    // items do. The "Open in Finder" item is intentionally always
    // enabled (it just reveals ~/.chroxy/), so it's omitted here.
    #[cfg(target_os = "macos")]
    {
        let shell = app.try_state::<Mutex<AppMenuItems>>().map(|items| {
            let i = lock_or_recover(&items);
            (
                i.shell_start.clone(),
                i.shell_stop.clone(),
                i.shell_restart.clone(),
                i.shell_open_console.clone(),
            )
        });
        if let Some((start, stop, restart, console)) = shell {
            let _ = start.set_enabled(plan.start);
            let _ = stop.set_enabled(plan.stop);
            let _ = restart.set_enabled(plan.restart);
            let _ = console.set_enabled(plan.console);
        }
    }
}

/// How often the tray re-checks what holds the configured port.
const PORT_WATCH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

/// Watch the configured port for an externally managed daemon (#8267) and keep
/// the tray in step with it, so it follows a daemon that goes away or comes back.
/// While the app's own server is active the port is ours and nothing is probed.
fn spawn_port_watcher(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        // Consecutive refused handoffs to the daemon the tray is showing (#9078).
        let mut state = tray_state::WatchState::default();
        let mut owned_recovery = tray_state::WatchState::default();
        loop {
            // One iteration is `tray_state::watch_step`, so the sequencing (and the
            // handoff to a daemon that comes up after the launch adopt gave up) is
            // driven by a test with closures.
            tray_state::watch_step(
                app_server_active(&app),
                || {
                    update_port_state(&app, PortState::Free);
                    observe_owned_recovery(&app, &mut owned_recovery);
                },
                || tray_state::probe_port(config::load_port(), std::time::Duration::from_millis(1500)),
                |observed| observe_port_folded(&app, observed),
                || tray_state::WindowView {
                    awaiting: window::awaiting_daemon(),
                    on_app_page: main_window_on_app_page(&app),
                    first_run: IS_FIRST_RUN.load(Ordering::Relaxed),
                    user_attempts: window::user_attempts(),
                },
                |port| match window::claim_awaiting() {
                    // An attempt began since the view was read: not a refusal.
                    None => true,
                    // Every effect of this handoff is dropped if a newer attempt began.
                    Some(generation) => window::emit_server_ready_for_attempt(&app, port, generation),
                },
                &mut state,
            );
            std::thread::sleep(PORT_WATCH_INTERVAL);
        }
    });
}

// The startup monitor may have timed out, including after a manual Restart.
fn observe_owned_recovery(app: &tauri::AppHandle, state: &mut tray_state::WatchState) {
    let (status, live, port) = {
        let manager = app.state::<Mutex<ServerManager>>();
        let mut manager = lock_or_recover(&manager);
        (manager.status(), manager.has_live_child(), manager.port())
    };
    if watch_owned_recovery(&status, live, port,
        || tray_state::WindowView {
            awaiting: window::awaiting_daemon(), on_app_page: main_window_on_app_page(app),
            first_run: IS_FIRST_RUN.load(Ordering::Relaxed), user_attempts: window::user_attempts(),
        },
        |port| match window::claim_awaiting() {
            None => true,
            Some(generation) => window::emit_server_ready_for_attempt(app, port, generation),
        }, state) {
        update_menu_state(app, MenuState::Running);
    }
}

fn watch_owned_recovery(status: &ServerStatus, live: bool, port: u16, view: impl FnOnce() -> tray_state::WindowView, handoff: impl FnOnce(u16) -> bool, state: &mut tray_state::WatchState) -> bool {
    let healthy = live && *status == ServerStatus::Running;
    tray_state::watch_step(false, || {}, || if healthy { PortState::Chroxy(port) } else { PortState::Free }, |p| p, view, handoff, state);
    healthy
}

/// How many times `monitor_startup` asks for the handoff before it shows a refusal.
const HANDOFF_ATTEMPTS: u32 = 3;
const HANDOFF_RETRY_PAUSE: std::time::Duration = std::time::Duration::from_secs(2);

/// Whether `monitor_startup` is watching an initial start or a restart.
#[derive(Clone, Copy)]
enum StartupContext {
    Start,
    Restart,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum StartupOutcome {
    Ready,
    ReportedDead,
    Observe,
}

/// Queued UI effects check ownership immediately before acting, without taking
/// the process manager lock on the main thread. A newer Restart queues its own
/// updates after any effect that already passed this check.
fn supervision_effect<T>(current: &AtomicU64, epoch: u64, action: impl FnOnce() -> T) -> Option<T> {
    if current.load(Ordering::SeqCst) != epoch { return None; }
    Some(action())
}

fn supervision_current(app: &tauri::AppHandle, epoch: u64) -> bool {
    app.state::<std::sync::Arc<AtomicU64>>().load(Ordering::SeqCst) == epoch
}

fn emit_supervised(app: &tauri::AppHandle, epoch: u64, action: impl FnOnce(&tauri::AppHandle) + Send + 'static) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        supervision_effect(&handle.state::<std::sync::Arc<AtomicU64>>(), epoch, || action(&handle));
    });
}

/// A handoff checks ownership after BOTH proofs, including after the navigation
/// pause. Unlike an unguarded ready event it cannot navigate for a newer child.
struct OwnedServerSink<'a> { app: &'a tauri::AppHandle, epoch: u64 }
impl handoff::Sink for OwnedServerSink<'_> {
    fn announce(&self, port: u16, token: &str, url: &str) {
        let payload = window::ServerReadyPayload { port, token: token.into(), url: url.into() };
        emit_supervised(self.app, self.epoch, move |app| {
            window::clear_awaiting();
            let _ = app.emit("server_ready", payload);
            window::show_window(app);
            // Keep the native fallback for a loading page whose scripts did not run.
            if let Some(window) = app.get_webview_window(window::MAIN_LABEL) {
                let _ = window.eval("try { var s = document.getElementById('status'); if (s) { s.textContent = 'Connected!'; s.className = 'status'; } var sp = document.getElementById('spinner'); if (sp) sp.style.display = 'none'; } catch(e) {}");
            }
        });
    }
    fn navigate(&self, url: &str) {
        let script = format!("window.location.href = {}", serde_json::to_string(url).unwrap());
        emit_supervised(self.app, self.epoch, move |app| {
            if let Some(window) = app.get_webview_window(window::MAIN_LABEL) {
                let _ = window.eval(script);
            }
        });
    }
    fn refuse(&self, port: u16) {
        emit_supervised(self.app, self.epoch, move |app| window::show_handoff_refusal(app, port));
    }
}

fn handoff_owned_server(app: &tauri::AppHandle, port: u16, epoch: u64) -> bool {
    let sink = OwnedServerSink { app, epoch };
    let prove = |port| tray_state::prove_daemon(port, std::time::Duration::from_secs(2));
    for attempt in 0..HANDOFF_ATTEMPTS {
        if !supervision_current(app, epoch) { return false; }
        if handoff::begin(&prove, &sink, port) {
            if !supervision_current(app, epoch) { return false; }
            std::thread::sleep(std::time::Duration::from_millis(800));
            if !supervision_current(app, epoch) { return false; }
            return handoff::finish(&prove, &sink, port) && supervision_current(app, epoch);
        }
        if !supervision_current(app, epoch) { return false; }
        if attempt + 1 < HANDOFF_ATTEMPTS {
            std::thread::sleep(HANDOFF_RETRY_PAUSE);
        }
    }
    emit_supervised(app, epoch, move |app| window::show_handoff_refusal(app, port));
    false
}

/// Poll `ServerStatus` every 1s for up to 60 seconds after a start or restart.
///
/// On `Running`: emits `server_ready`, updates menu to Running.
/// Errors and timeouts retain live children as unresponsive and show a notice.
/// A later healthy answer is picked up by the port watcher.
///
/// Records whether a dead child was reported, so its failure is not repeated.
fn monitor_startup(app: &tauri::AppHandle, context: StartupContext, epoch: u64) -> StartupOutcome {
    monitor_startup_with(&AppServerMonitor { app, manager: app.state() }, context, epoch)
}

fn monitor_startup_with(host: &impl OwnedServerMonitor, context: StartupContext, epoch: u64) -> StartupOutcome {
    let (error_title, timeout_title, action) = match context {
        StartupContext::Start => ("Server Error", "Server Timeout", "start"),
        StartupContext::Restart => ("Restart Failed", "Restart Timeout", "restart"),
    };
    for second in 1..=60 {
        host.startup_sleep();
        let (status, live, port) = {
            let mut mgr = lock_or_recover(host.manager());
            if !mgr.supervises(epoch) { return StartupOutcome::Observe; }
            mgr.check_startup_child_exit();
            let live = mgr.has_live_child();
            (mgr.status(), live, mgr.port())
        };
        match status {
            ServerStatus::Running => {
                host.emit(epoch, SupervisionEvent::Ready(port));
                return StartupOutcome::Ready;
            }
            ServerStatus::Error(msg) => {
                host.emit(epoch, SupervisionEvent::Menu(if live { MenuState::Unresponsive } else { MenuState::Stopped }));
                host.emit(epoch, SupervisionEvent::Failure(error_title, msg, live));
                return if live { StartupOutcome::Observe } else { StartupOutcome::ReportedDead };
            }
            ServerStatus::Stopped => return StartupOutcome::Observe,
            // Report the timeout from this same look. A later exit is its own failure.
            _ if second == 60 => {
                host.emit(epoch, SupervisionEvent::Menu(if live { MenuState::Unresponsive } else { MenuState::Stopped }));
                host.emit(epoch, SupervisionEvent::Failure(timeout_title, format!("Server failed to {action} within 60 seconds."), live));
                return if live { StartupOutcome::Observe } else { StartupOutcome::ReportedDead };
            }
            _ => {}
        }
    }
    StartupOutcome::Observe
}

/// The lifetime loop has only these I/O seams so tests exercise the actual
/// restart wiring, with deterministic sleeps and only their own child processes.
trait OwnedServerMonitor {
    fn manager(&self) -> &Mutex<ServerManager>;
    fn startup(&self, context: StartupContext, epoch: u64) -> StartupOutcome;
    fn startup_sleep(&self);
    fn sleep(&self, duration: std::time::Duration);
    fn service(&self) -> tray_state::ServiceDetection;
    fn wait_service(&self, service: tray_state::ServiceDetection) -> tray_state::ServiceWait;
    fn probe(&self, probe: &mut ServerManager) -> Result<server::LaunchSelection, String>;
    fn restart(&self, mgr: &mut ServerManager, selection: Result<server::LaunchSelection, String>) -> Result<StartOutcome, String>;
    fn emit(&self, epoch: u64, event: SupervisionEvent);
}

enum SupervisionEvent {
    Menu(MenuState),
    Failure(&'static str, String, bool),
    Notice(&'static str, String),
    Adopt(u16),
    Ready(u16),
    Restarting(u32),
}

struct AppServerMonitor<'a> {
    app: &'a tauri::AppHandle,
    manager: tauri::State<'a, Mutex<ServerManager>>,
}
impl OwnedServerMonitor for AppServerMonitor<'_> {
    fn manager(&self) -> &Mutex<ServerManager> { &self.manager }
    fn startup(&self, context: StartupContext, epoch: u64) -> StartupOutcome { monitor_startup(self.app, context, epoch) }
    fn startup_sleep(&self) { std::thread::sleep(std::time::Duration::from_secs(1)); }
    fn sleep(&self, duration: std::time::Duration) { std::thread::sleep(duration); }
    fn service(&self) -> tray_state::ServiceDetection { tray_state::chroxy_service_detection() }
    fn wait_service(&self, service: tray_state::ServiceDetection) -> tray_state::ServiceWait { wait_for_service(service) }
    fn probe(&self, probe: &mut ServerManager) -> Result<server::LaunchSelection, String> { probe.select_and_probe_launch() }
    fn restart(&self, mgr: &mut ServerManager, selection: Result<server::LaunchSelection, String>) -> Result<StartOutcome, String> { mgr.try_auto_restart_checked(selection) }
    fn emit(&self, epoch: u64, event: SupervisionEvent) {
        if let SupervisionEvent::Ready(port) = event {
            emit_supervised(self.app, epoch, |app| update_menu_state(app, MenuState::Running));
            handoff_owned_server(self.app, port, epoch);
            return;
        }
        if let SupervisionEvent::Adopt(port) = event {
            let adopted = handoff_owned_server(self.app, port, epoch);
            emit_supervised(self.app, epoch, |app| update_menu_state(app, MenuState::Stopped));
            if adopted {
                emit_supervised(self.app, epoch, move |app| {
                    update_port_state(app, PortState::Chroxy(port));
                    let (title, body) = adoption_notice(port, None);
                    send_notification(app, title, &body);
                });
            }
            return;
        }
        emit_supervised(self.app, epoch, move |app| match event {
            SupervisionEvent::Menu(menu) => update_menu_state(app, menu),
            SupervisionEvent::Failure(title, message, live) => report_server_failure(app, title, &message, live),
            SupervisionEvent::Notice(title, message) => send_notification(app, title, &message),
            SupervisionEvent::Restarting(attempt) => {
                update_menu_state(app, MenuState::Restarting);
                window::emit_server_restarting(app, attempt, ServerManager::MAX_RESTART_ATTEMPTS, 0);
            }
            SupervisionEvent::Adopt(_) | SupervisionEvent::Ready(_) => unreachable!(),
        });
    }
}

fn supervise_owned_server(app: &tauri::AppHandle, context: StartupContext, epoch: u64) {
    supervise_owned_server_with(&AppServerMonitor { app, manager: app.state() }, context, epoch);
}

fn supervise_owned_server_with(host: &impl OwnedServerMonitor, context: StartupContext, epoch: u64) {
    let failure_reported = host.startup(context, epoch) == StartupOutcome::ReportedDead;
    monitor_owned_lifetime_with(host, failure_reported, epoch);
}

fn monitor_owned_lifetime_with(host: &impl OwnedServerMonitor, mut failure_reported: bool, epoch: u64) {
    loop {
        host.sleep(std::time::Duration::from_secs(2));
        let mut mgr = lock_or_recover(host.manager());
        if !mgr.supervises(epoch) { return; }
        mgr.take_exited_child();
        let live = mgr.has_live_child();
        let status = mgr.status();
        let decision = mgr.restart_decision();
        drop(mgr);
        match (status, decision) {
            (ServerStatus::Stopped, _) => return,
            (_, server::RestartDecision::Exhausted(message)) => {
                host.emit(epoch, SupervisionEvent::Menu(if live { MenuState::Unresponsive } else { MenuState::Stopped }));
                host.emit(epoch, SupervisionEvent::Failure("Restart Failed", with_retry_advice(&message, live), live));
                failure_reported = !live;
                if !live { return; }
            }
            (ServerStatus::Error(_), server::RestartDecision::Retry { attempt, backoff }) => {
                let service = host.service();
                let live = {
                    let mut mgr = lock_or_recover(host.manager());
                    if !mgr.supervises(epoch) { return; }
                    mgr.take_exited_child();
                    if !(mgr.is_auto_restart_pending() && matches!(mgr.status(), ServerStatus::Error(_))) { continue; }
                    if service.blocks_spawn() {
                        mgr.release_for_service();
                    }
                    mgr.has_live_child()
                };
                host.emit(epoch, SupervisionEvent::Menu(restart_backoff_menu(live)));
                host.emit(epoch, SupervisionEvent::Notice(if live { "Server Not Responding" } else { "Server Crashed" }, format!(
                    "Runtime check in {}s (attempt {}/{}). Restart requires a passing check.", backoff.as_secs(), attempt, ServerManager::MAX_RESTART_ATTEMPTS)));
                host.sleep(backoff);
                if !lock_or_recover(host.manager()).supervises(epoch) { return; }
                // Slow service discovery/probes stay outside the manager lock.
                let service_wait = host.wait_service(service);
                let mut mgr = lock_or_recover(host.manager());
                if !mgr.supervises(epoch) { return; }
                mgr.take_exited_child();
                if !(mgr.is_auto_restart_pending() && matches!(mgr.status(), ServerStatus::Error(_))) { continue; }
                match service_wait {
                    tray_state::ServiceWait::Adopt(port) => {
                        mgr.adopt_service_after_crash();
                        let adopted_epoch = mgr.supervision_epoch();
                        drop(mgr);
                        host.emit(adopted_epoch, SupervisionEvent::Menu(MenuState::Stopped));
                        host.emit(adopted_epoch, SupervisionEvent::Adopt(port));
                        return;
                    }
                    tray_state::ServiceWait::Refuse(_, error) => {
                        drop(mgr);
                        host.emit(epoch, SupervisionEvent::Menu(MenuState::Stopped));
                        host.emit(epoch, SupervisionEvent::Failure("Server Unrecoverable", with_retry_advice(&format!("Auto-restart failed: {error}"), false), false));
                        return;
                    }
                    tray_state::ServiceWait::NotInstalled => {}
                }
                let Some(permit) = START_RESTART_GATE.try_acquire() else { continue; };
                let mut probe = mgr.launch_probe();
                drop(mgr);
                let selection = host.probe(&mut probe);
                let mut mgr = lock_or_recover(host.manager());
                if !mgr.supervises(epoch) { return; }
                mgr.take_exited_child();
                if !(mgr.is_auto_restart_pending() && matches!(mgr.status(), ServerStatus::Error(_))) { continue; }
                mgr.apply_launch_probe(&probe, &selection);
                // Revalidated under the same lock immediately before spawn.
                let outcome = host.restart(&mut mgr, selection);
                let next_epoch = mgr.supervision_epoch();
                drop(mgr);
                drop(permit);
                match outcome {
                    Ok(StartOutcome::Adopted(port)) => {
                        host.emit(next_epoch, SupervisionEvent::Menu(MenuState::Stopped));
                        host.emit(next_epoch, SupervisionEvent::Adopt(port));
                        return;
                    }
                    Ok(StartOutcome::Spawned) => {
                        host.emit(epoch, SupervisionEvent::Restarting(attempt));
                        let startup = host.startup(StartupContext::Restart, epoch);
                        let recovered = startup == StartupOutcome::Ready;
                        failure_reported = startup == StartupOutcome::ReportedDead;
                        let mut mgr = lock_or_recover(host.manager());
                        if !mgr.supervises(epoch) { return; }
                        // Exit classification owns the pending flag for dead children.
                        if !recovered && mgr.has_live_child() { mgr.signal_auto_restart(); }
                        drop(mgr);
                        if recovered {
                            host.emit(epoch, SupervisionEvent::Notice("Server Recovered", "Auto-restart successful".into()));
                        }
                    }
                    Err(error) => {
                        let mut mgr = lock_or_recover(host.manager());
                        if !mgr.supervises(epoch) { return; }
                        let live = mgr.has_live_child();
                        let menu = restart_failure_menu(&mgr.status(), live);
                        drop(mgr);
                        host.emit(epoch, SupervisionEvent::Menu(menu));
                        host.emit(epoch, SupervisionEvent::Failure("Restart Failed", with_retry_advice(&format!("Auto-restart failed: {error}"), live), live));
                        failure_reported = !live;
                        if !live { return; }
                    }
                }
            }
            (ServerStatus::Error(message), _) => {
                host.emit(epoch, SupervisionEvent::Menu(if live { MenuState::Unresponsive } else { MenuState::Stopped }));
                if live { continue; }
                if !failure_reported {
                    host.emit(epoch, SupervisionEvent::Failure("Server Error", message, false));
                }
                return;
            }
            (ServerStatus::Running, _) => {
                failure_reported = false;
                host.emit(epoch, SupervisionEvent::Menu(MenuState::Running));
            }
            _ => {}
        }
    }
}

fn with_retry_advice(problem: &str, live: bool) -> String {
    let advice = if live { "Use Restart in the tray menu to try again." }
        else { "Fix the problem above, then click Start Server in the tray menu." };
    format!("{}. {advice}", problem.trim_end().trim_end_matches('.'))
}

/// #6015 — what to do for the embedded server at a (non-first-run) launch. The
/// pure decision is split out from the I/O (probe + navigate) so it is unit
/// testable.
#[derive(Debug, PartialEq, Eq)]
enum StartupAction {
    /// Auto-start is on and a token exists — launch the bundled server.
    StartOwn,
    /// Auto-start is off — act as a CLIENT: probe for an already-running
    /// external server (e.g. an always-on launchd daemon) and navigate to its
    /// dashboard, instead of hanging on the "Still starting…" splash forever.
    AdoptExternal,
    /// Auto-start is on but no token yet — do NOT launch a tokenless server
    /// (the pairing / first-run flow mints one). #6124: the caller surfaces an
    /// actionable "complete pairing" message rather than hanging on the splash
    /// if that flow never completes.
    Skip,
}

fn startup_action(auto_start: bool, has_token: bool) -> StartupAction {
    match (auto_start, has_token) {
        (true, true) => StartupAction::StartOwn,
        (true, false) => StartupAction::Skip,
        (false, _) => StartupAction::AdoptExternal,
    }
}

/// #6015 — probe an already-running external server on loopback. A few short
/// attempts (so a just-launched daemon is still adopted); returns true on the
/// first verified chroxy daemon. The classification is [`tray_state::probe_port`],
/// the same one every other adopt route uses, so a holder is adopted here only
/// when a fresh health challenge returns a proof bound to the API token and port.
fn probe_external_health(port: u16) -> bool {
    poll_for_daemon(port, 10, std::time::Duration::from_millis(500)).is_external_chroxy()
}

/// Poll the port with [`tray_state::poll_until_chroxy`], logging each attempt
/// (mirrors the embedded-server health check in server.rs) so a stuck
/// client-mode launch is debuggable from the app's stderr/console rather than a
/// silent spinner. Returns the verified daemon, or the last state seen.
fn poll_for_daemon(port: u16, attempts: u32, interval: std::time::Duration) -> PortState {
    tray_state::poll_until_chroxy(
        attempts,
        |attempt| {
            let held = tray_state::probe_port(port, std::time::Duration::from_secs(2));
            match held {
                PortState::Chroxy(_) => {
                    eprintln!("[client-adopt] attempt #{} port {} -> chroxy daemon", attempt + 1, port)
                }
                PortState::Foreign(_) => eprintln!(
                    "[client-adopt] attempt #{} port {} -> not an adoptable chroxy daemon (not chroxy, or no valid proof); not adopting",
                    attempt + 1, port
                ),
                PortState::Free => {
                    eprintln!("[client-adopt] attempt #{} port {} -> nothing listening", attempt + 1, port)
                }
            }
            held
        },
        || std::thread::sleep(interval),
    )
}

/// The one wait for an installed chroxy service (#8890): up to ~30 s, so it must
/// never run with the ServerManager mutex held (tray handlers lock it on the main
/// thread). Every route that could spawn calls this BEFORE it locks, and never
/// starts a server of its own when it returns anything but `NotInstalled`.
fn wait_for_service(service: tray_state::ServiceDetection) -> tray_state::ServiceWait {
    tray_state::wait_for_installed_service(&service, || {
        poll_for_daemon_within(config::load_port(), tray_state::SERVICE_WAIT_BUDGET)
    })
}

/// [`poll_for_daemon`] against a monotonic deadline, for the wait for an
/// installed service: a stalled holder or a credential prompt cannot stretch it
/// past `budget` (#8892).
fn poll_for_daemon_within(
    port: u16,
    budget: std::time::Duration,
) -> Result<PortState, tray_state::CredentialTimedOut> {
    let start = std::time::Instant::now();
    tray_state::poll_until_chroxy_within(
        budget,
        tray_state::SERVICE_WAIT_INTERVAL,
        tray_state::SERVICE_PROBE_CAP,
        || start.elapsed(),
        |attempt, time| {
            let held = tray_state::probe_port_within(port, time);
            match &held {
                Ok(Some(state)) => eprintln!("[service-wait] attempt #{} port {} -> {:?}", attempt + 1, port, state),
                Ok(None) => eprintln!("[service-wait] attempt #{} port {} -> cut short by the deadline", attempt + 1, port),
                Err(_) => eprintln!(
                    "[service-wait] attempt #{} port {} -> the credential store did not hand over the token in time; giving up",
                    attempt + 1, port
                ),
            }
            held
        },
        std::thread::sleep,
    )
}

/// A refused user Start/Restart is the final answer for this attempt: an older
/// monitor must not report over it. A newer attempt or a live child keeps its state.
fn refused_start_ends_supervision(manager: &Mutex<ServerManager>, generation: u64, msg: &str) -> bool {
    let mut mgr = lock_or_recover(manager);
    window::attempt_generation() == generation && mgr.failed_user_start(msg)
}

/// A user Start/Restart found the port free with a chroxy service installed (or
/// not ruled out): adopt the service once it answers, otherwise say why nothing
/// was started. `proceed` runs only if the service turned out to be gone by the
/// time the wait began (it was removed in between).
///
/// `generation` is the caller's attempt (from `window::begin_attempt`): when set, the
/// adopt drops its effects once a newer attempt began. Callers that are not user
/// attempts pass `None`.
fn await_installed_service(
    app: &tauri::AppHandle,
    title: &str,
    generation: Option<u64>,
    proceed: impl FnOnce(),
) {
    match wait_for_service(tray_state::chroxy_service_detection()) {
        tray_state::ServiceWait::Adopt(port) => match generation {
            Some(generation) => adopt_external_daemon_for_attempt(app, port, generation),
            None => adopt_external_daemon(app, port),
        },
        tray_state::ServiceWait::Refuse(last, msg) => {
            if generation.is_some_and(|generation| refused_start_ends_supervision(&app.state::<Mutex<ServerManager>>(), generation, &msg)) {
                update_menu_state(app, MenuState::Stopped);
            }
            if let Some(last) = last {
                update_port_state(app, last);
            }
            send_notification(app, title, &msg);
            show_on_bundled_page(app, &msg);
        }
        tray_state::ServiceWait::NotInstalled => proceed(),
    }
}

/// A live owned child retains its port even when its health check fails.
fn app_server_active(app: &tauri::AppHandle) -> bool {
    let state = app.state::<Mutex<ServerManager>>();
    let mut mgr = lock_or_recover(&state);
    let live = mgr.has_live_child();
    status_is_active(&mgr.status()) || live
}

/// These lifecycle states reserve the port after reconciling child liveness.
fn status_is_active(status: &ServerStatus) -> bool {
    matches!(
        status,
        ServerStatus::Running | ServerStatus::Starting | ServerStatus::Restarting
    )
}

/// The port this app talks to (#9077): its own server's port while that server is
/// active, otherwise the configured one ([`tray_state::app_daemon_port`]).
/// `ServerManager` loads config only in `start()`, so asking it in client mode
/// yields 0. The manager's lock is released before the config is read.
fn app_port(app: &tauri::AppHandle) -> u16 {
    let (active, own_port) = {
        let state = app.state::<Mutex<ServerManager>>();
        let mut mgr = lock_or_recover(&state);
        let live = mgr.has_live_child();
        (status_is_active(&mgr.status()) || live, mgr.port())
    };
    tray_state::app_daemon_port(active, own_port, config::load_port)
}

/// True when the main window shows this app's own page (the loading or error
/// page, or the setup wizard), not a dashboard.
fn main_window_on_app_page(app: &tauri::AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.url().ok())
        .map(|u| caller_page(&u) == CallerPage::App)
        .unwrap_or(false)
}

/// Show `msg` on the bundled loading page, only when the main window is on it. A
/// `server_error` sent to a dashboard disconnects it (#9078), so a refusal that
/// happens while the window shows a dashboard uses a separate notice event.
fn show_on_bundled_page(app: &tauri::AppHandle, msg: &str) {
    if main_window_on_app_page(app) {
        window::emit_server_error(app, msg);
    }
}

/// User-initiated Start (tray, app menu, dashboard command). Refuses to start a
/// second server on a port something else already holds (#8267), and the start it
/// does run is [`StartOrigin::User`], which never stops a port holder, so a
/// daemon that appears between the probe and the spawn is not stopped either (it
/// fails with EADDRINUSE instead). Runs under [`START_RESTART_GATE`]: a second
/// Start or Restart while one is in flight is refused with a notification.
///
/// The launch-time auto-start calls [`handle_start`] with [`StartOrigin::Launch`]:
/// it stops only an orphan of the app's own server, adopts a chroxy daemon it did
/// not start, and fails on a foreign holder (#8388).
///
/// Probes live rather than trusting the watcher's last sample, which can be up to
/// one interval old; runs off the caller's thread because the probe can block.
fn handle_start_checked(app: &tauri::AppHandle) {
    handle_start_checked_with(app, true);
}

/// [`handle_start_checked`] for a caller that may or may not have the window
/// connected to an already-running daemon (`adopt_allowed`, see
/// [`caller_may_hand_off`]); the tray and the app menu always may.
fn handle_start_checked_with(app: &tauri::AppHandle, adopt_allowed: bool) {
    let app = app.clone();
    std::thread::spawn(move || {
        // A Start connects to a running daemon only while the window is on the app's
        // own page: from a dashboard it refuses with a notification, as before,
        // instead of navigating the dashboard away (#9078).
        let adopt_allowed = adopt_allowed && main_window_on_app_page(&app);
        tray_state::run_exclusive(
            &START_RESTART_GATE,
            || {
                notify_operation_in_progress(&app);
                show_on_bundled_page(&app, BUSY_MESSAGE);
            },
            || {
                // A new attempt: the port watcher must not race it, and an older
                // handoff is stale (#9078).
                let generation = window::begin_attempt();
                tray_state::run_guarded_user_start_with_service(
                    UserAction::Start,
                    app_server_active(&app),
                    tray_state::chroxy_service_installed(),
                    adopt_allowed,
                    || tray_state::probe_port(config::load_port(), std::time::Duration::from_millis(1500)),
                    |held, msg| {
                        if refused_start_ends_supervision(&app.state::<Mutex<ServerManager>>(), generation, &msg) {
                            update_menu_state(&app, MenuState::Stopped);
                        }
                        update_port_state(&app, held);
                        send_notification(&app, "Cannot Start Server", &msg);
                        show_on_bundled_page(&app, &msg);
                    },
                    // A daemon the app did not start is already serving: connect to it.
                    |port| adopt_external_daemon_for_attempt(&app, port, generation),
                    || await_installed_service(&app, "Cannot Start Server", Some(generation), || handle_start(&app, StartOrigin::User)),
                    || handle_start(&app, StartOrigin::User),
                );
            },
        );
    });
}

/// One user Start or Restart (and one crash auto-restart) at a time. They hold
/// the server-manager lock for different stretches, so the lock alone would let
/// a second one tear down the server the first had just spawned (#8393).
static START_RESTART_GATE: tray_state::OpGate = tray_state::OpGate::new();

/// What a Start or Restart rejected by [`START_RESTART_GATE`] says, in a
/// notification and on the loading page.
const BUSY_MESSAGE: &str = "A start or restart is already in progress. Try again in a moment.";

fn notify_operation_in_progress(app: &tauri::AppHandle) {
    send_notification(app, "Server Busy", BUSY_MESSAGE);
}

fn handle_start(app: &tauri::AppHandle, origin: StartOrigin) {
    // #8890: with a chroxy service installed the launch-time start never spawns
    // into the service's restart gap. The wait happens here, before any lock.
    if origin == StartOrigin::Launch {
        match wait_for_service(tray_state::chroxy_service_detection()) {
            tray_state::ServiceWait::NotInstalled => {}
            tray_state::ServiceWait::Adopt(port) => return adopt_external_daemon(app, port),
            tray_state::ServiceWait::Refuse(_, msg) => {
                eprintln!("[tray] Failed to start server: {}", msg);
                update_menu_state(app, MenuState::Stopped);
                window::emit_server_error(app, &msg);
                send_notification(app, "Server Error", &msg);
                return;
            }
        }
    }
    // Read settings and apply to server manager. #5356 — also carry the
    // expose-on-LAN flag so the embedded server is pinned to loopback unless
    // the user explicitly opted in; defaults to false (loopback) when settings
    // state is unavailable.
    let (tunnel_mode, node_path, expose_on_lan) = app
        .try_state::<Mutex<DesktopSettings>>()
        .map(|s| {
            let settings = lock_or_recover(&s);
            (
                settings.tunnel_mode.clone(),
                settings.node_path.clone(),
                settings.expose_on_lan,
            )
        })
        .unwrap_or_else(|| ("quick".to_string(), None, false));

    // Validate cloudflared for tunnel modes. The notice depends on who chose the
    // tunnel: the app's local-only fallback applies only when config.json is
    // silent (#8890). An unreadable config.json refuses the start with its own
    // error, so no notice here.
    if !ServerManager::check_cloudflared() {
        let config_tunnel = config::load_launch_overrides().map(|o| o.tunnel).map_err(|_| ());
        if let Some(notice) = launch_env::cloudflared_missing_notice(
            config_tunnel.as_ref().map(|t| t.as_deref()).map_err(|_| ()),
            &tunnel_mode,
            cloudflared_install_hint(),
        ) {
            send_notification(app, "Tunnel Unavailable", &notice);
        }
        // Without a config.json tunnel: fall back to local-only mode for this start
    }

    let state = app.state::<Mutex<ServerManager>>();
    let (result, epoch) = {
        let mut mgr = lock_or_recover(&state);
        // Only use tunnel mode if cloudflared is available, otherwise fall back to none
        let effective_mode = if tunnel_mode != "none" && !ServerManager::check_cloudflared() {
            "none"
        } else {
            &tunnel_mode
        };
        mgr.set_tunnel_mode(effective_mode);
        mgr.set_node_path(node_path.as_deref());
        mgr.set_expose_on_lan(expose_on_lan);
        let result = mgr.start(origin);
        (result, mgr.supervision_epoch())
    };

    match result {
        // An automatic start found a healthy daemon it did not start (#8388).
        Ok(StartOutcome::Adopted(port)) => adopt_external_daemon(app, port),
        Ok(StartOutcome::Spawned) => {
            emit_supervised(app, epoch, |app| {
                update_menu_state(app, MenuState::Running);
                window::show_window(app);
            });
            let app_handle = app.clone();
            std::thread::spawn(move || supervise_owned_server(&app_handle, StartupContext::Start, epoch));
        }
        Err(e) => {
            eprintln!("[tray] Failed to start server: {}", e);
            let (live, menu) = {
                let mut mgr = lock_or_recover(&state);
                let live = mgr.has_live_child();
                (live, restart_failure_menu(&mgr.status(), live))
            };
            update_menu_state(app, menu);
            report_server_failure(app, "Server Error", &e, live);
        }
    }
}

/// An automatic start found a healthy chroxy daemon on the port that this app did
/// not start (#8388). Nothing was spawned and nothing was stopped: show the tray's
/// external-daemon state (#8267) and open the daemon's dashboard in the window.
fn adopt_external_daemon(app: &tauri::AppHandle, port: u16) {
    finish_external_daemon_adoption(app, port, || show_adopted_daemon(app, port));
}

/// [`adopt_external_daemon`] for the user attempt `generation`: the handoff drops
/// its effects once a newer attempt began (see `window::emit_server_ready_for_attempt`).
fn adopt_external_daemon_for_attempt(app: &tauri::AppHandle, port: u16, generation: u64) {
    finish_external_daemon_adoption(app, port, || {
        window::emit_server_ready_for_attempt(app, port, generation)
    });
}

/// The one adopt: `show` points the window at the daemon (and reports whether it
/// did), then the tray and the notification follow.
fn finish_external_daemon_adoption(app: &tauri::AppHandle, port: u16, show: impl FnOnce() -> bool) {
    adopt_external_daemon_with(&app.state::<Mutex<ServerManager>>(), show,
        || update_menu_state(app, MenuState::Stopped),
        |refusal| {
            update_port_state(app, PortState::Chroxy(port));
            let (title, body) = adoption_notice(port, refusal.as_deref());
            send_notification(app, title, &body);
        });
}

fn adopt_external_daemon_with(manager: &Mutex<ServerManager>, show: impl FnOnce() -> bool, stopped: impl FnOnce(), adopted: impl FnOnce(Option<String>)) {
    stopped();
    let refusal = {
        let mut mgr = lock_or_recover(manager);
        mgr.adopt_service_after_crash();
        mgr.take_adoption_refusal()
    };
    // Show the daemon's tray state and notice only after the handoff succeeds.
    if show() { adopted(refusal); }
}

/// What the user is told once the window shows a server the app did not just start.
fn adoption_notice(port: u16, refusal: Option<&str>) -> (&'static str, String) {
    match refusal {
        None => ("Using Existing Daemon", format!(
            "A chroxy daemon already serves port {port}, so the app connected to it instead of starting its own."
        )),
        Some(reason) => ("Node.js Needs Attention", format!(
            "Your Chroxy server was still running, so the app connected to it. A new one can't start yet.\n{}",
            reason.replace("Then try again.", "Then reopen Chroxy.")
        )),
    }
}

/// Point the window at a daemon the app is adopting, or say why it cannot.
/// Returns `true` when the window was pointed at it.
fn show_adopted_daemon(app: &tauri::AppHandle, port: u16) -> bool {
    window::emit_server_ready(app, port)
}

fn handle_stop(app: &tauri::AppHandle) {
    let rt = tray_runtime(app);
    tray_state::run_guarded_stop(
        rt.menu,
        rt.port,
        |msg| send_notification(app, "Managed Externally", &msg),
        || {
            let state = app.state::<Mutex<ServerManager>>();
            let mut mgr = lock_or_recover(&state);
            // An older Connect must not replace the stopped page.
            window::begin_attempt();
            mgr.stop();
            drop(mgr);
            update_menu_state(app, MenuState::Stopped);
            window::emit_server_stopped(app);
        },
    );
}

fn report_server_failure(app: &tauri::AppHandle, title: &str, message: &str, live: bool) {
    route_server_failure(live,
        || { let _ = app.emit("server_notice", message); show_on_bundled_page(app, message); },
        || window::emit_server_error(app, message));
    let brief = if live { "The existing Chroxy server was left running. See the app for details, then restart from the tray menu." } else { "See the app for details and what to do next." };
    send_notification(app, title, brief);
}

fn route_server_failure(live: bool, notice: impl FnOnce(), error: impl FnOnce()) {
    if live { notice(); } else { error(); }
}

fn restart_backoff_menu(live: bool) -> MenuState {
    if live { MenuState::Unresponsive } else { MenuState::Restarting }
}

fn restart_failure_menu(status: &ServerStatus, live: bool) -> MenuState {
    match (live, status) {
        (false, _) => MenuState::Stopped,
        (true, ServerStatus::Error(_)) => MenuState::Unresponsive,
        (true, _) => MenuState::Running,
    }
}

/// User-initiated Restart. Restarting the app's own server is unchanged; when the
/// app has no server of its own it is a Start, so it gets the same live port
/// probe and refusal, and either way `restart()` runs as [`StartOrigin::User`] and
/// never kills a port holder.
fn handle_restart(app: &tauri::AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        tray_state::run_exclusive(
            &START_RESTART_GATE,
            || {
                notify_operation_in_progress(&app);
                show_on_bundled_page(&app, BUSY_MESSAGE);
            },
            || {
                // A new attempt: the port watcher must not race it, and an older
                // handoff is stale (#9078).
                let generation = window::begin_attempt();
                tray_state::run_guarded_user_start_with_service(
                    UserAction::Restart,
                    app_server_active(&app),
                    tray_state::chroxy_service_installed(),
                    true, // a Restart never adopts
                    || tray_state::probe_port(config::load_port(), std::time::Duration::from_millis(1500)),
                    |held, msg| {
                        if refused_start_ends_supervision(&app.state::<Mutex<ServerManager>>(), generation, &msg) {
                            update_menu_state(&app, MenuState::Stopped);
                        }
                        update_port_state(&app, held);
                        send_notification(&app, "Cannot Restart Server", &msg);
                        show_on_bundled_page(&app, &msg);
                    },
                    // A Restart never adopts (`UserStartDecision`); showing the daemon
                    // is the right reading if it ever did.
                    |port| adopt_external_daemon(&app, port),
                    || await_installed_service(&app, "Cannot Restart Server", Some(generation), || restart_own_server(&app)),
                    || restart_own_server(&app),
                );
            },
        );
    });
}

fn restart_own_server(app: &tauri::AppHandle) {
    // #8890: with a chroxy service installed (or not ruled out), a Restart of the
    // app's own server must not respawn into the port it just freed: the service
    // could not bind while the app held it. The plan, not a bare condition, picks
    // the branch (`tray_state::restart_plan`, a table-tested pure function).
    let service = tray_state::chroxy_service_detection();
    if tray_state::restart_plan(&service) == tray_state::RestartPlan::HandOffToService {
        // End the owned server under the lock, release the lock, then wait for the
        // service and adopt it or say why not.
        {
            let state = app.state::<Mutex<ServerManager>>();
            lock_or_recover(&state).stop_for_service_handoff();
        }
        update_menu_state(app, MenuState::Stopped);
        match wait_for_service(service) {
            tray_state::ServiceWait::Adopt(port) => adopt_external_daemon(app, port),
            tray_state::ServiceWait::Refuse(last, msg) => {
                if let Some(last) = last {
                    update_port_state(app, last);
                }
                window::emit_server_stopped(app);
                send_notification(app, "Restart Failed", &msg);
            }
            tray_state::ServiceWait::NotInstalled => {}
        }
        return;
    }
    let node_path = app
        .try_state::<Mutex<DesktopSettings>>()
        .and_then(|settings| lock_or_recover(&settings).node_path.clone());
    let state = app.state::<Mutex<ServerManager>>();
    let (result, epoch) = {
        let mut mgr = lock_or_recover(&state);
        let result = mgr.with_node_path(node_path.as_deref(), |m| m.restart(StartOrigin::User));
        (result, mgr.supervision_epoch())
    };

    match result {
        // A user restart never adopts (it never probes for a holder to replace),
        // but the type allows it and showing the daemon is the right reading.
        Ok(StartOutcome::Adopted(port)) => adopt_external_daemon(app, port),
        Ok(StartOutcome::Spawned) => {
            emit_supervised(app, epoch, |app| update_menu_state(app, MenuState::Restarting));
            let app_handle = app.clone();
            std::thread::spawn(move || supervise_owned_server(&app_handle, StartupContext::Restart, epoch));
        }
        Err(e) => {
            eprintln!("[tray] Failed to restart server: {}", e);
            let (live, menu) = {
                let mut mgr = lock_or_recover(&state);
                let live = mgr.has_live_child();
                (live, restart_failure_menu(&mgr.status(), live))
            };
            update_menu_state(app, menu);
            report_server_failure(app, "Restart Failed", &e, live);
        }
    }
}

/// Where the tray's Open/QR/Console items point: the app-managed server when it
/// is running, else a verified externally managed chroxy daemon (#8267). Returns
/// `(port, external)`. Pure state reads, no I/O, so it is safe on any thread.
fn reachable_target(app: &tauri::AppHandle) -> Option<(u16, bool)> {
    {
        let state = app.state::<Mutex<ServerManager>>();
        let mgr = lock_or_recover(&state);
        if mgr.is_running() {
            // `ServerManager` only loads config on start(), so the port of a daemon
            // the app did not start comes from the same source as the adopt path.
            return Some((mgr.port(), false));
        }
    }
    external_daemon_port(app).map(|port| (port, true))
}

fn handle_dashboard(app: &tauri::AppHandle) {
    let Some((port, _external)) = reachable_target(app) else {
        // Emit server_stopped so the loading page shows "Server stopped"
        // instead of the default "Starting server..." text
        window::emit_server_stopped(app);
        return;
    };
    let app = app.clone();
    // Off the tray-event (main) thread: the token comes from the config file or
    // the OS credential store (which may block on a prompt), and the daemon is
    // challenged over the network first. A daemon that does not prove itself is
    // refused and shown, whatever the tray had cached about it.
    std::thread::spawn(move || {
        window::emit_server_ready(&app, port);
    });
}

fn handle_console(app: &tauri::AppHandle) {
    if reachable_target(app).is_none() {
        // No-op when no server is reachable — avoid emitting server_stopped
        // which would incorrectly disconnect the dashboard during Starting/Restarting
        return;
    }

    window::emit_navigate_console(app);
}

/// The URL the QR should encode for the daemon the tray is acting on. An
/// externally managed daemon is asked directly (`GET /connect`) rather than
/// assumed to share this app's on-disk state. Blocking (keychain, HTTP): never
/// call it from the main thread. The URL is a credential: never log it.
fn qr_for_reachable_daemon(app: &tauri::AppHandle) -> Result<String, String> {
    // Verify a server is reachable (menu state can become stale on crash/restart)
    let (port, external) =
        reachable_target(app).ok_or_else(|| "Server is not running".to_string())?;
    let info = qrcode::connection_info_for(
        external,
        port,
        &|p| tray_state::prove_daemon(p, std::time::Duration::from_secs(2)),
        &qrcode::get_external_connection_info,
        &qrcode::get_connection_info,
        // A missed proof goes to the tray as one observation, so a second one
        // stops it offering the menu items for a port that no longer answers
        // as this app's daemon.
        &|p| observe_port(app, PortState::Foreign(p)),
    )?;
    Ok(info.url())
}

/// `(svg, connection_url)` for the dashboard's QR command.
fn qr_svg_for_reachable_daemon(app: &tauri::AppHandle) -> Result<(String, String), String> {
    let url = qr_for_reachable_daemon(app)?;
    let svg = qrcode::generate_qr_svg(&url)?;
    Ok((svg, url))
}

/// The `data:` URL of the popup page that shows `url`'s QR.
fn qr_popup_webview_url(url: &str) -> Result<tauri::Url, String> {
    let svg = qrcode::generate_qr_svg(url)?;
    let html = qrcode::build_qr_popup_html(&svg, url);
    // A data URI avoids document.write() (CSP-safe)
    let data_uri = format!("data:text/html;charset=utf-8,{}", window::percent_encode_html(&html));
    data_uri
        .parse::<tauri::Url>()
        .map_err(|e| format!("Failed to encode popup HTML: {}", e))
}

/// How often an open QR popup re-reads the daemon's pairing URL. The daemon's
/// pairing id lives 60 s and rotates after a pairing, so this stays well under.
const QR_POPUP_REFRESH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(10);

/// What a refresh tick does with the popup.
#[derive(Debug, PartialEq, Eq)]
enum QrRefresh {
    /// The window is gone: the refresher exits.
    Stop,
    /// Nothing to change (same URL, or the daemon could not be read this tick).
    Keep,
    /// Re-render the popup with this fresh URL.
    Render(String),
}

/// One refresh decision. `fetch` is not called once the window is gone. A failed
/// fetch keeps the popup as it is and tries again next tick. The URL is a
/// credential and appears in no message.
fn qr_refresh_step(
    window_exists: bool,
    shown: &str,
    fetch: impl FnOnce() -> Result<String, String>,
) -> QrRefresh {
    if !window_exists {
        return QrRefresh::Stop;
    }
    match fetch() {
        Ok(fresh) if fresh != shown => QrRefresh::Render(fresh),
        _ => QrRefresh::Keep,
    }
}

/// At most one refresher thread, however often the popup is opened.
static QR_REFRESHER_RUNNING: AtomicBool = AtomicBool::new(false);

fn refresher_try_claim(flag: &AtomicBool) -> bool {
    flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok()
}

/// A refresher that has decided to stop gives up the slot, then re-checks for a
/// popup: one opened in between lost its own claim to this worker, so this
/// worker must take the slot back and carry on, or that popup is never
/// refreshed. Returns true when it keeps running (slot re-owned).
fn refresher_handoff(flag: &AtomicBool, window_exists: impl FnOnce() -> bool) -> bool {
    flag.store(false, Ordering::Release);
    window_exists() && refresher_try_claim(flag)
}

/// Ownership of the refresher slot; frees it on drop only while owned.
struct RefresherSlot {
    flag: &'static AtomicBool,
    owned: bool,
}
impl RefresherSlot {
    fn claim() -> Option<Self> {
        Self::claim_on(&QR_REFRESHER_RUNNING)
    }
    /// Lazy on purpose: a guard built for a failed claim would free the flag
    /// another worker holds when it dropped.
    fn claim_on(flag: &'static AtomicBool) -> Option<Self> {
        if refresher_try_claim(flag) {
            Some(RefresherSlot { flag, owned: true })
        } else {
            None
        }
    }
    /// Stop, unless a popup appeared meanwhile. Returns whether to keep running.
    fn handoff(&mut self, window_exists: impl FnOnce() -> bool) -> bool {
        // Not owned from the moment the slot is released, so a panic inside
        // `window_exists` cannot make Drop clear another worker's claim.
        self.owned = false;
        self.owned = refresher_handoff(self.flag, window_exists);
        self.owned
    }
}
impl Drop for RefresherSlot {
    fn drop(&mut self) {
        if self.owned {
            self.flag.store(false, Ordering::Release);
        }
    }
}

fn spawn_qr_refresher(app: &tauri::AppHandle, mut shown: String) {
    let Some(mut slot) = RefresherSlot::claim() else { return };
    let app = app.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(QR_POPUP_REFRESH_INTERVAL);
            let win = app.get_webview_window("qr_popup");
            match qr_refresh_step(win.is_some(), &shown, || qr_for_reachable_daemon(&app)) {
                QrRefresh::Stop => {
                    if slot.handoff(|| app.get_webview_window("qr_popup").is_some()) {
                        shown.clear(); // force a render of the new popup next tick
                        continue;
                    }
                    return;
                }
                QrRefresh::Keep => {}
                QrRefresh::Render(fresh) => {
                    if let (Some(win), Ok(u)) = (win, qr_popup_webview_url(&fresh)) {
                        if win.navigate(u).is_ok() {
                            shown = fresh;
                        }
                    }
                }
            }
        }
    });
}

fn handle_show_qr(app: &tauri::AppHandle) {
    if reachable_target(app).is_none() {
        send_notification(app, "QR Code", "Server is not running");
        return;
    }

    // The fetch can block (keychain, `GET /connect`); keep it off the tray-event
    // (main) thread so a hung prompt or a stuck daemon cannot freeze the UI.
    let app = app.clone();
    std::thread::spawn(move || show_qr_popup(&app));
}

fn show_qr_popup(app: &tauri::AppHandle) {
    // Fetched fresh on every "Show QR", also when the popup is already open: the
    // pairing id it shows may have expired or been used (#9941).
    let url = match qr_for_reachable_daemon(app) {
        Ok(v) => v,
        Err(e) => {
            send_notification(app, "QR Code Error", &e);
            return;
        }
    };
    let webview_url = match qr_popup_webview_url(&url) {
        Ok(u) => u,
        Err(e) => {
            send_notification(app, "QR Code Error", &e);
            return;
        }
    };

    // Checked here, on the worker, so two quick clicks cannot both get past it
    // and race to create the same window label.
    if let Some(win) = app.get_webview_window("qr_popup") {
        let _ = win.navigate(webview_url);
        let _ = win.set_focus();
        spawn_qr_refresher(app, url);
        return;
    }

    if let Err(e) = tauri::WebviewWindowBuilder::new(app, "qr_popup", tauri::WebviewUrl::External(webview_url))
        .title("Chroxy — QR Code")
        .inner_size(320.0, 400.0)
        .resizable(false)
        .center()
        .build()
    {
        eprintln!("[tray] Failed to create QR popup: {}", e);
        send_notification(
            app,
            "QR Code Error",
            &format!("Failed to open popup: {}", e),
        );
        return;
    }
    spawn_qr_refresher(app, url);
}

fn handle_toggle_login(app: &tauri::AppHandle) {
    let currently_enabled = app.autolaunch().is_enabled().unwrap_or(false);
    if let Err(e) = apply_start_at_login(app, !currently_enabled) {
        send_notification(app, "Start at Login", &e);
    }
}

fn handle_toggle_auto_start(app: &tauri::AppHandle) {
    let current = app
        .try_state::<Mutex<DesktopSettings>>()
        .map(|s| lock_or_recover(&s).auto_start_server)
        .unwrap_or(true);
    if let Err(e) = apply_auto_start_server(app, !current) {
        send_notification(app, "Auto-start Server", &e);
    }
}

/// Tell the main webview a setting changed, so an open App Settings view re-reads
/// its state. Sent to the main webview only: a dashboard has its own settings.
fn emit_app_settings_changed(app: &tauri::AppHandle) {
    let _ = app.emit_to(window::MAIN_LABEL, app_settings::SETTINGS_CHANGED_EVENT, ());
}

/// The one write path for "start the server when Chroxy opens": the tray item and
/// App Settings both end here. On a failed save the in-memory value is put back
/// and the tray check follows the stored value, not the click.
fn apply_auto_start_server(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let settings_state = app
        .try_state::<Mutex<DesktopSettings>>()
        .ok_or("Settings state unavailable")?;
    let (saved, now) = {
        let mut settings = lock_or_recover(&settings_state);
        let previous = settings.auto_start_server;
        settings.auto_start_server = enabled;
        let saved = settings.save().map_err(|e| format!("Failed to save settings: {}", e));
        if saved.is_err() {
            settings.auto_start_server = previous;
        }
        (saved, settings.auto_start_server)
    };
    // The settings lock is released before the menu setter runs.
    let check = app
        .try_state::<Mutex<TrayMenuItems>>()
        .map(|items| lock_or_recover(&items).auto_start_server.clone());
    if let Some(check) = check {
        let _ = check.set_checked(now);
    }
    saved?;
    emit_app_settings_changed(app);
    Ok(())
}

/// The one write path for "start at login" (the autostart plugin's login item).
fn apply_start_at_login(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let autolaunch = app.autolaunch();
    let result = if enabled { autolaunch.enable() } else { autolaunch.disable() }
        .map_err(|e| format!("Could not {} start at login: {}", if enabled { "enable" } else { "disable" }, e));
    // Show what the OS now says, so a failure leaves the check where it was.
    let fallback = if result.is_ok() { enabled } else { !enabled };
    let now = autolaunch.is_enabled().unwrap_or(fallback);
    let check = app
        .try_state::<Mutex<TrayMenuItems>>()
        .map(|items| lock_or_recover(&items).auto_start_login.clone());
    if let Some(check) = check {
        let _ = check.set_checked(now);
    }
    result?;
    emit_app_settings_changed(app);
    Ok(())
}

/// The one write path for the daemon port in `config.json`. It takes effect the
/// next time the server starts.
fn apply_app_port(app: &tauri::AppHandle, port: u16) -> Result<(), String> {
    let path = config::config_path().ok_or("Could not determine home directory")?;
    app_settings::set_port_at(&path, port)?;
    emit_app_settings_changed(app);
    Ok(())
}

/// The App Settings snapshot, from in-memory state and cheap local reads only.
fn app_settings_snapshot(app: &tauri::AppHandle) -> app_settings::AppSettingsSnapshot {
    let settings = app
        .try_state::<Mutex<DesktopSettings>>()
        .map(|s| lock_or_recover(&s).clone())
        .unwrap_or_default();
    let status = {
        let state = app.state::<Mutex<ServerManager>>();
        let mgr = lock_or_recover(&state);
        mgr.status()
    };
    app_settings::build_snapshot(
        &settings,
        app.autolaunch().is_enabled().unwrap_or(false),
        config::load_port(),
        ServerManager::check_cloudflared(),
        &status,
        tray_runtime(app).port,
        &config::load_launch_overrides(),
    )
}

/// Refuse a caller that is not the app's own page.
fn require_app_page(webview: &tauri::Webview) -> Result<(), String> {
    app_settings::require_app_page(&webview_page(webview))
}

/// Enable or disable the dashboard-only items of the macOS app menu. The handles
/// are cloned out and the lock released before any setter runs, on the main thread.
#[cfg(target_os = "macos")]
fn set_dashboard_menu_items_enabled(app: &tauri::AppHandle, enabled: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let items = handle.try_state::<Mutex<AppMenuItems>>().map(|items| {
            let i = lock_or_recover(&items);
            i.dashboard_items.iter().map(|(_, item)| item.clone()).collect::<Vec<_>>()
        });
        for item in items.iter().flatten() {
            let _ = item.set_enabled(enabled);
        }
    });
}

/// App Settings (#9079): what the bundled page's settings view shows. Only for the
/// app's own page; works with no daemon running.
#[tauri::command]
async fn get_app_settings(
    app: tauri::AppHandle,
    webview: tauri::Webview,
) -> Result<app_settings::AppSettingsSnapshot, String> {
    require_app_page(&webview)?;
    tauri::async_runtime::spawn_blocking(move || app_settings_snapshot(&app))
        .await
        .map_err(|e| format!("app settings task failed: {e}"))
}

/// "Start the server when Chroxy opens" (`DesktopSettings.auto_start_server`).
#[tauri::command]
fn set_auto_start_server(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    enabled: bool,
) -> Result<(), String> {
    require_app_page(&webview)?;
    apply_auto_start_server(&app, enabled)
}

/// Start Chroxy at login (the autostart plugin).
#[tauri::command]
fn set_start_at_login(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    enabled: bool,
) -> Result<(), String> {
    require_app_page(&webview)?;
    apply_start_at_login(&app, enabled)
}

/// The daemon port in `config.json` (1024-65535); applies on the next server start.
#[tauri::command]
fn set_app_port(app: tauri::AppHandle, webview: tauri::Webview, port: u16) -> Result<(), String> {
    require_app_page(&webview)?;
    apply_app_port(&app, port)
}

fn handle_set_tunnel_mode(app: &tauri::AppHandle, mode: &str) {
    // Validate cloudflared for tunnel modes
    if mode != "none" && !ServerManager::check_cloudflared() {
        send_notification(
            app,
            "Tunnel Unavailable",
            &format!("cloudflared not found. Install with: {}", cloudflared_install_hint()),
        );
        // Revert the checkbox to current mode
        let current = app
            .try_state::<Mutex<DesktopSettings>>()
            .map(|s| lock_or_recover(&s).tunnel_mode.clone())
            .unwrap_or_else(|| "quick".to_string());
        if let Some(items) = app.try_state::<Mutex<TrayMenuItems>>() {
            let items = lock_or_recover(&items);
            let _ = items.tunnel_quick.set_checked(current == "quick");
            let _ = items.tunnel_named.set_checked(current == "named");
            let _ = items.tunnel_none.set_checked(current == "none");
        }
        // #4942 — also revert the app-menu radios so a click on either
        // surface leaves both consistent when cloudflared is missing.
        #[cfg(target_os = "macos")]
        if let Some(items) = app.try_state::<Mutex<AppMenuItems>>() {
            let items = lock_or_recover(&items);
            let _ = items.tunnel_quick.set_checked(current == "quick");
            let _ = items.tunnel_named.set_checked(current == "named");
            let _ = items.tunnel_none.set_checked(current == "none");
        }
        return;
    }

    // Update settings
    if let Some(settings_state) = app.try_state::<Mutex<DesktopSettings>>() {
        let mut settings = lock_or_recover(&settings_state);
        settings.tunnel_mode = mode.to_string();
        let _ = settings.save();
    }

    // Update checkboxes (radio-style: only one checked at a time)
    if let Some(items) = app.try_state::<Mutex<TrayMenuItems>>() {
        let items = lock_or_recover(&items);
        let _ = items.tunnel_quick.set_checked(mode == "quick");
        let _ = items.tunnel_named.set_checked(mode == "named");
        let _ = items.tunnel_none.set_checked(mode == "none");
    }
    // #4942 — keep the app-menu Tunnel radios in lockstep with the tray
    // radios so toggling from either surface updates the other.
    #[cfg(target_os = "macos")]
    if let Some(items) = app.try_state::<Mutex<AppMenuItems>>() {
        let items = lock_or_recover(&items);
        let _ = items.tunnel_quick.set_checked(mode == "quick");
        let _ = items.tunnel_named.set_checked(mode == "named");
        let _ = items.tunnel_none.set_checked(mode == "none");
    }

    emit_app_settings_changed(app);
    send_notification(
        app,
        "Tunnel Mode Changed",
        &format!(
            "Restart server for {} mode to take effect.",
            match mode {
                "quick" => "Quick Tunnel",
                "named" => "Named Tunnel",
                "none" => "Local Only",
                _ => mode,
            }
        ),
    );
}

/// #4942 — Open the daemon's config root in Finder so the user can inspect
/// server config / logs without leaving the app. macOS-only: gated alongside
/// the app-menu Shell submenu (which is only built on macOS today).
///
/// Resolves through `config::config_path()`, so it reveals the **relocated**
/// root when `CHROXY_CONFIG_DIR` is set rather than an empty `~/.chroxy` (#7241).
#[cfg(target_os = "macos")]
fn handle_open_config_in_finder(app: &tauri::AppHandle) {
    let Some(config_path) = config::config_path() else {
        send_notification(
            app,
            "Open in Finder",
            "Could not determine the chroxy config directory.",
        );
        return;
    };
    // Reveal the parent directory, not the file itself; on first run
    // the config file may not exist yet but the directory should.
    let target = match config_path.parent() {
        Some(p) => p.to_path_buf(),
        None => config_path.clone(),
    };
    if !target.exists() {
        let _ = std::fs::create_dir_all(&target);
    }
    let _ = std::process::Command::new("open").arg(&target).spawn();
}

/// #4942 — Open an arbitrary URL in the user's default browser. Used
/// by the Help submenu (Documentation / Report Issue). We avoid pulling
/// in `tauri-plugin-opener` and instead shell out to `open(1)` — keeps
/// the new surface footprint zero new dependencies / zero new tauri
/// commands. macOS-only.
#[cfg(target_os = "macos")]
fn handle_open_url(_app: &tauri::AppHandle, url: &str) {
    let _ = std::process::Command::new("open").arg(url).spawn();
}

/// #4942 — Window > Bring All to Front. Iterates every Tauri webview
/// window (today: `main`, plus `qr_popup` when `handle_show_qr` has
/// opened it) and brings each one forward. macOS classically defines
/// "Bring All to Front" as "raise all of the application's windows
/// above other apps' windows" — `window::show_window` alone only
/// targets `main`, so the QR popup would stay hidden behind the active
/// app. We also call `set_focus()` after the iteration to ensure the
/// main window ends up the key window. macOS-only.
#[cfg(target_os = "macos")]
fn handle_bring_all_to_front(app: &tauri::AppHandle) {
    use tauri::Manager;
    for (_label, win) in app.webview_windows() {
        let _ = win.show();
        let _ = win.set_focus();
    }
    // Land focus on `main` last so the user keeps interacting with the
    // dashboard rather than a secondary window like `qr_popup`.
    window::show_window(app);
}

/// Enable or disable the "Check for Updates" item. The handle is copied out and
/// the `TrayMenuItems` lock released BEFORE the setter runs: from an
/// async-runtime thread the setter waits on the main thread, and the main-thread
/// render takes that same lock (#8393).
fn set_check_updates_enabled(app: &tauri::AppHandle, enabled: bool) {
    if let Some(items) = app.try_state::<Mutex<TrayMenuItems>>() {
        tray_state::pick_then_act(&items, |i| i.check_updates.clone(), |item| {
            let _ = item.set_enabled(enabled);
        });
    }
}

fn handle_check_updates(app: &tauri::AppHandle) {
    /// Guard to prevent concurrent update checks.
    static UPDATE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

    // Atomically set the flag; bail if already in flight.
    if UPDATE_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    // Disable the menu item while the check runs.
    set_check_updates_enabled(app, false);

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Ensure guard is cleared and menu re-enabled on every exit path.
        struct ResetGuard<'a>(&'a AtomicBool, tauri::AppHandle);
        impl Drop for ResetGuard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
                set_check_updates_enabled(&self.1, true);
            }
        }
        let _guard = ResetGuard(&UPDATE_IN_FLIGHT, app_handle.clone());

        use tauri_plugin_updater::UpdaterExt;
        let updater = match app_handle.updater() {
            Ok(u) => u,
            Err(e) => {
                send_notification(&app_handle, "Update Check Failed", &format!("{}", e));
                return;
            }
        };
        match updater.check().await {
            Ok(Some(update)) => {
                let version = update.version.clone();
                send_notification(
                    &app_handle,
                    "Update Available",
                    &format!("Chroxy {} is available. Downloading...", version),
                );
                // Don't emit update_available here — user already initiated via tray menu.
                // The silent startup check emits it for passive dashboard notification.

                match update.download_and_install(|_, _| {}, || {}).await {
                    Ok(()) => {
                        send_notification(
                            &app_handle,
                            "Update Installed",
                            &format!("Chroxy {} installed. Restart to apply.", version),
                        );
                        let _ = app_handle.emit("update_installed", &version);
                    }
                    Err(e) => {
                        send_notification(
                            &app_handle,
                            "Update Failed",
                            &format!("Download failed: {}", e),
                        );
                    }
                }
            }
            Ok(None) => {
                send_notification(
                    &app_handle,
                    "No Updates",
                    "You're running the latest version.",
                );
            }
            Err(e) => {
                send_notification(
                    &app_handle,
                    "Update Check Failed",
                    &format!("Could not check for updates: {}", e),
                );
            }
        }
    });
}

fn send_notification(app: &tauri::AppHandle, title: &str, body: &str) {
    if let Some(settings) = app.try_state::<Mutex<DesktopSettings>>() {
        if !lock_or_recover(&settings).show_notifications {
            return;
        }
    }

    // Through the same route as dashboard notifications (not the plugin directly)
    // so that on macOS ONE delegate owns the notification centre: the plugin
    // installs its own on every send, which would orphan the click handler of a
    // turn-complete card delivered earlier (#7367).
    deliver_notification(
        app,
        notification_click::SessionNotification {
            title: title.to_string(),
            body: Some(body.to_string()),
            session_id: None,
        },
    );
}

/// Fire-and-forget through `tauri-plugin-notification`: no click report.
fn show_via_plugin(app: &tauri::AppHandle, n: &notification_click::SessionNotification) {
    use tauri_plugin_notification::NotificationExt;
    let mut builder = app.notification().builder().title(&n.title);
    if let Some(body) = &n.body {
        builder = builder.body(body);
    }
    let _ = builder.show();
}

/// Show `n`, clickable where the platform allows (#7367). Returns whether a click
/// will be reported. Never fails: if the native route cannot deliver, the plugin
/// does, so a notification is never lost to this path.
fn deliver_notification(app: &tauri::AppHandle, n: notification_click::SessionNotification) -> bool {
    #[cfg(target_os = "macos")]
    {
        if notification_click::macos::available() {
            install_notification_click_sink(app);
            let handle = app.clone();
            let request = n.clone();
            // AppKit state (the notification centre's delegate) is main-thread.
            let scheduled = app.run_on_main_thread(move || {
                if notification_click::macos::deliver(&request).is_err() {
                    show_via_plugin(&handle, &request);
                }
            });
            if scheduled.is_ok() {
                return true;
            }
        }
    }
    show_via_plugin(app, &n);
    false
}

/// What a click on a notification does: raise the window, then tell the dashboard
/// which session the card was about. Installed once; the sink captures the app
/// handle, so a repeat install is a harmless replace.
#[cfg(target_os = "macos")]
fn install_notification_click_sink(app: &tauri::AppHandle) {
    static INSTALLED: std::sync::Once = std::sync::Once::new();
    let app = app.clone();
    INSTALLED.call_once(move || {
        notification_click::macos::set_click_sink(move |session_id| {
            window::show_window(&app);
            if let Some(session_id) = session_id {
                let _ = app.emit(
                    notification_click::NOTIFICATION_CLICKED_EVENT,
                    notification_click::NotificationClickedPayload { session_id },
                );
            }
        });
    });
}

#[cfg(all(test, unix))]
mod tests {
    #[test]
    fn dependency_checks_run_off_the_calling_thread() {
        let caller = std::thread::current().id();
        let result = tauri::async_runtime::block_on(run_dependency_check(move || {
            serde_json::json!({ "off_thread": std::thread::current().id() != caller })
        })).unwrap();
        assert_eq!(result["off_thread"], true);
    }

    #[test]
    fn node_dependency_keeps_existing_runtime_and_specific_failure() {
        let until = std::time::Instant::now() + runtime_probe::SELECTION_BUDGET;
        for reason in ["Its node:sqlite module could not be loaded.", "Node startup options failed."] {
            let status = node_dependency_status(Err(reason.into()), Some("/installed/node".into()), until);
            assert_eq!(status["found"], true);
            assert_eq!(status["path"], "/installed/node");
            assert_eq!(status["error"], reason);
        }
        let status = node_dependency_status(Err("No Node.js candidates were found.".into()), None, until);
        assert_eq!(status["found"], false);
        assert_eq!(status["error"], "No Node.js candidates were found.");
    }

    #[test]
    fn owned_watcher_recovers_after_timeout_and_caps_refused_handoffs() {
        let mut state = tray_state::WatchState::default();
        let handoffs = std::cell::Cell::new(0);
        let view = || tray_state::WindowView { awaiting: true, on_app_page: true, first_run: false, user_attempts: 0 };
        for (status, live) in [(ServerStatus::Error("startup timeout".into()), true), (ServerStatus::Running, false)] {
            assert!(!watch_owned_recovery(&status, live, 18765, view, |_| panic!("not a healthy owned child"), &mut state));
        }
        for _ in 0..5 {
            assert!(watch_owned_recovery(&ServerStatus::Running, true, 18765, view, |port| {
                assert_eq!(port, 18765); handoffs.set(handoffs.get() + 1); false
            }, &mut state));
        }
        assert_eq!(handoffs.get(), tray_state::WATCH_HANDOFF_REFUSAL_CAP);
        let dashboard = || tray_state::WindowView { on_app_page: false, ..view() };
        watch_owned_recovery(&ServerStatus::Running, true, 18765, dashboard, |_| panic!("dashboard reconnects itself"), &mut state);
    }

    #[test]
    fn watcher_ignores_a_health_blip_on_an_open_dashboard() {
        let mut state = tray_state::WatchState::default();
        let handoffs = std::cell::Cell::new(0);
        for status in [ServerStatus::Running, ServerStatus::Error("blip".into()), ServerStatus::Running] {
            watch_owned_recovery(&status, true, 18765,
                || tray_state::WindowView { awaiting: false, on_app_page: false, first_run: false, user_attempts: 0 },
                |_| { handoffs.set(handoffs.get() + 1); true }, &mut state);
        }
        assert_eq!(handoffs.get(), 0);
    }

    #[test]
    fn watcher_never_repeats_a_finished_handoff() {
        let mut state = tray_state::WatchState::default();
        let handoffs = std::cell::Cell::new(0);
        let on_app_page = std::cell::Cell::new(true);
        let awaiting = std::cell::Cell::new(true);
        let handoff = || { handoffs.set(handoffs.get() + 1); awaiting.set(false); on_app_page.set(false); true };
        // The startup monitor's successful handoff is followed by watcher ticks
        // on the dashboard, including a health blip with the same live child.
        assert!(handoff::with_retries(HANDOFF_ATTEMPTS, handoff, || panic!("successful handoff must not retry")));
        for status in [ServerStatus::Running, ServerStatus::Error("blip".into()), ServerStatus::Running] {
            watch_owned_recovery(&status, true, 18765,
                || tray_state::WindowView { awaiting: awaiting.get(), on_app_page: on_app_page.get(), first_run: false, user_attempts: 1 },
                |_| handoff(), &mut state);
        }
        assert_eq!(handoffs.get(), 1);
    }

    #[test]
    fn adopting_our_server_after_a_refusal_says_why_and_what_to_do() {
        let (title, body) = adoption_notice(8765, Some(&format!("v20 is too old.\n{}", node::recovery(false, true))));
        assert_eq!(title, "Node.js Needs Attention");
        assert!(body.contains("still running") && body.contains("v20 is too old.") && body.ends_with("Then reopen Chroxy."), "{body}");
        let (title, body) = adoption_notice(8765, None);
        assert_eq!(title, "Using Existing Daemon");
        assert!(body.contains("8765"));
    }

    #[test]
    fn failure_routing_preserves_live_connections_and_reports_dead_servers() {
        for live in [true, false] {
            let notices = std::cell::Cell::new(0);
            let errors = std::cell::Cell::new(0);
            route_server_failure(live, || notices.set(notices.get() + 1), || errors.set(errors.get() + 1));
            assert_eq!(notices.get(), i32::from(live));
            assert_eq!(errors.get(), i32::from(!live));
            assert_eq!(restart_backoff_menu(live), if live { MenuState::Unresponsive } else { MenuState::Restarting });
        }
    }

    #[test]
    fn refused_restart_keeps_live_unhealthy_child_owned_without_claiming_health() {
        let unhealthy = ServerStatus::Error("Server stopped responding".into());
        assert_eq!(
            restart_failure_menu(&unhealthy, true),
            MenuState::Unresponsive
        );
        assert_eq!(
            restart_failure_menu(&ServerStatus::Running, true),
            MenuState::Running
        );
        assert_eq!(restart_failure_menu(&unhealthy, false), MenuState::Stopped);
    }

    use super::*;

    #[test]
    fn only_the_main_window_close_quits_the_app() {
        assert!(close_request_quits_app(window::MAIN_LABEL));
        assert!(!close_request_quits_app("qr_popup"));
        assert!(!close_request_quits_app(""));
    }

    #[test]
    fn closing_the_qr_popup_neither_stops_nor_exits_but_main_does_both() {
        let calls = std::cell::RefCell::new(Vec::new());
        handle_close_request("qr_popup", || calls.borrow_mut().push("stop"), || calls.borrow_mut().push("exit"));
        assert!(calls.borrow().is_empty());
        handle_close_request(window::MAIN_LABEL, || calls.borrow_mut().push("stop"), || calls.borrow_mut().push("exit"));
        assert_eq!(*calls.borrow(), vec!["stop", "exit"]);
    }

    #[test]
    fn a_rotated_or_expired_pairing_id_re_renders_with_the_new_url() {
        let r = qr_refresh_step(true, "chroxy://h?pair=OLD", || Ok("chroxy://h?pair=NEW".into()));
        assert_eq!(r, QrRefresh::Render("chroxy://h?pair=NEW".into()));
    }

    #[test]
    fn an_unchanged_url_or_a_failed_fetch_leaves_the_popup_alone() {
        assert_eq!(qr_refresh_step(true, "u", || Ok("u".into())), QrRefresh::Keep);
        assert_eq!(qr_refresh_step(true, "u", || Err("daemon did not answer /connect".into())), QrRefresh::Keep);
    }

    #[test]
    fn the_refresher_stops_without_fetching_once_the_window_is_gone() {
        let fetched = std::cell::Cell::new(false);
        let r = qr_refresh_step(false, "u", || {
            fetched.set(true);
            Ok("v".into())
        });
        assert_eq!(r, QrRefresh::Stop);
        assert!(!fetched.get());
    }

    #[test]
    fn reopening_with_a_stale_popup_uses_the_freshly_fetched_url() {
        // "Show QR" on an open popup shows what the daemon now says, not the old page.
        let r = qr_refresh_step(true, "chroxy://h?pair=USED&idk=K", || Ok("chroxy://h?pair=FRESH&idk=K".into()));
        assert_eq!(r, QrRefresh::Render("chroxy://h?pair=FRESH&idk=K".into()));
    }

    #[test]
    fn only_one_refresher_can_run() {
        let flag = AtomicBool::new(false);
        assert!(refresher_try_claim(&flag));
        assert!(!refresher_try_claim(&flag), "no duplicate refresher");
    }

    #[test]
    fn a_popup_reopened_while_the_old_refresher_exits_still_gets_one() {
        let flag = AtomicBool::new(false);
        assert!(refresher_try_claim(&flag)); // old worker owns the slot
        // The worker saw no window and decided to stop; before it releases, the
        // reopened popup's spawn tries to claim and loses.
        assert!(!refresher_try_claim(&flag));
        // The worker now hands off: a window exists, so it keeps running.
        assert!(refresher_handoff(&flag, || true));
        assert!(flag.load(Ordering::Acquire), "a refresher owns the slot for the new popup");
    }

    #[test]
    fn a_failed_claim_leaves_the_holders_slot_held() {
        static FLAG: AtomicBool = AtomicBool::new(false);
        let holder = RefresherSlot::claim_on(&FLAG).expect("first claim");
        assert!(RefresherSlot::claim_on(&FLAG).is_none());
        assert!(FLAG.load(Ordering::Acquire), "the failed claim's drop must not free it");
        drop(holder);
        assert!(!FLAG.load(Ordering::Acquire));
    }

    #[test]
    fn a_lost_reclaim_leaves_the_winners_slot_alone() {
        static FLAG: AtomicBool = AtomicBool::new(false);
        let mut slot = RefresherSlot::claim_on(&FLAG).expect("claim");
        // Another worker wins the slot between the release and the re-claim.
        let kept = slot.handoff(|| {
            assert!(refresher_try_claim(&FLAG));
            true
        });
        assert!(!kept);
        drop(slot);
        assert!(FLAG.load(Ordering::Acquire), "the winner still holds it");
    }

    #[test]
    fn an_owned_guard_clears_the_flag_on_drop() {
        static FLAG: AtomicBool = AtomicBool::new(false);
        let slot = RefresherSlot::claim_on(&FLAG).expect("claim");
        assert!(FLAG.load(Ordering::Acquire));
        drop(slot);
        assert!(!FLAG.load(Ordering::Acquire));
    }

    #[test]
    fn the_refresher_exits_and_frees_the_slot_when_no_popup_exists() {
        let flag = AtomicBool::new(false);
        assert!(refresher_try_claim(&flag));
        assert!(!refresher_handoff(&flag, || false));
        assert!(!flag.load(Ordering::Acquire));
        assert!(refresher_try_claim(&flag), "a later popup can start its own");
    }

    #[test]
    fn the_refresh_interval_is_well_under_the_pairing_ttl() {
        assert!(QR_POPUP_REFRESH_INTERVAL <= std::time::Duration::from_secs(15));
    }

    #[test]
    fn the_popup_url_is_a_data_url_carrying_the_pairing_url() {
        let u = qr_popup_webview_url("chroxy://h?pair=P&idk=K").unwrap();
        assert_eq!(u.scheme(), "data");
    }
    use std::os::unix::fs::PermissionsExt;
    use tempfile::TempDir;

    #[test]
    fn parse_cli_version_trims_and_rejects_blank_output() {
        assert_eq!(parse_cli_version(b"codex-cli 0.154.0\n"), Some("codex-cli 0.154.0".to_string()));
        assert_eq!(parse_cli_version(b"  \n"), None);
        assert_eq!(parse_cli_version(b""), None);
    }

    #[test]
    fn probe_cli_reports_a_missing_binary_as_not_found() {
        let path_env = probe_path("");
        assert_eq!(probe_cli_with("chroxy-no-such-provider-cli-8782", &path_env), (false, None));
    }

    #[test]
    fn probe_path_adds_the_places_provider_clis_are_installed() {
        let out = probe_path("/tmp/node22/bin");
        assert!(out.starts_with("/tmp/node22/bin:"), "node bin first: {}", out);
        assert!(out.contains("/opt/homebrew/bin"), "homebrew missing: {}", out);
        assert!(out.contains("/usr/local/bin"), "/usr/local/bin missing: {}", out);
    }

    /// Write an executable stub script and make sure no handle to it is open
    /// before it runs (avoids "text file busy").
    fn write_stub(dir: &std::path::Path, name: &str, body: &str) {
        let bin = dir.join(name);
        std::fs::write(&bin, body).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn a_hanging_lookup_reports_not_found_within_its_bound() {
        let dir = TempDir::new().unwrap();
        write_stub(dir.path(), "which", "#!/bin/sh\nexec sleep 30\n");
        let mut cmd = std::process::Command::new(dir.path().join("which"));
        let start = std::time::Instant::now();
        assert!(run_bounded(&mut cmd, std::time::Duration::from_millis(500)).is_none());
        assert!(start.elapsed() < std::time::Duration::from_secs(3), "took {:?}", start.elapsed());
    }

    #[test]
    fn a_cli_that_exits_but_leaves_a_grandchild_holding_stdout_returns_within_its_bound() {
        let dir = TempDir::new().unwrap();
        write_stub(dir.path(), "chroxy-fork-cli-8782", "#!/bin/sh\n(sleep 30 &)\necho 'fork-cli 9.9.9'\nexit 0\n");
        let path_env = format!("{}:/usr/bin:/bin", dir.path().display());
        let start = std::time::Instant::now();
        let got = probe_cli_with("chroxy-fork-cli-8782", &path_env);
        let took = start.elapsed();
        assert_eq!(got, (true, None));
        assert!(took < CLI_VERSION_BOUND + std::time::Duration::from_secs(3), "probe took {:?}", took);
    }

    #[test]
    fn probe_finds_a_cli_that_only_the_supplied_path_contains() {
        let dir = TempDir::new().unwrap();
        let bin = dir.path().join("chroxy-fake-cli-8782");
        std::fs::write(&bin, "#!/bin/sh\necho 'fake-cli 1.2.3'\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let bare = "/usr/bin:/bin";
        assert_eq!(probe_cli_with("chroxy-fake-cli-8782", bare), (false, None));
        let enriched = format!("{}:{}", dir.path().display(), bare);
        assert_eq!(
            probe_cli_with("chroxy-fake-cli-8782", &enriched),
            (true, Some("fake-cli 1.2.3".to_string()))
        );
    }

    #[test]
    fn a_hanging_version_call_returns_within_its_bound_as_found_without_version() {
        let dir = TempDir::new().unwrap();
        let bin = dir.path().join("chroxy-hang-cli-8782");
        std::fs::write(&bin, "#!/bin/sh\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path_env = format!("{}:/usr/bin:/bin", dir.path().display());
        let start = std::time::Instant::now();
        let got = probe_cli_with("chroxy-hang-cli-8782", &path_env);
        let took = start.elapsed();
        assert_eq!(got, (true, None));
        assert!(took < CLI_VERSION_BOUND + std::time::Duration::from_secs(3), "probe took {:?}", took);
    }

    #[test]
    fn pick_lookup_line_prefers_a_runnable_extension_on_windows() {
        let out = "C:\\npm\\codex\r\nC:\\npm\\codex.cmd\r\n";
        assert_eq!(pick_lookup_line(out, true), Some("C:\\npm\\codex.cmd".to_string()));
        assert_eq!(pick_lookup_line(out, false), Some("C:\\npm\\codex".to_string()));
        assert_eq!(pick_lookup_line("C:\\npm\\codex\n", true), Some("C:\\npm\\codex".to_string()));
        assert_eq!(pick_lookup_line("\n", true), None);
    }

    #[test]
    fn caller_may_hand_off_is_the_apps_own_page_only() {
        let remote = |host: Option<&str>, port: Option<u16>| CallerPage::Remote { host: host.map(str::to_string), port };
        assert!(caller_may_hand_off(&CallerPage::App));
        assert!(!caller_may_hand_off(&remote(Some("127.0.0.1"), Some(8765))), "the daemon's own dashboard");
        assert!(!caller_may_hand_off(&remote(Some("127.0.0.1"), Some(9000))), "another port");
        assert!(!caller_may_hand_off(&remote(Some("localhost"), Some(8765))), "another spelling of the host");
        assert!(!caller_may_hand_off(&remote(Some("example.com"), Some(8765))), "another host");
        assert!(!caller_may_hand_off(&remote(Some("127.0.0.1"), None)), "no port");
        assert!(!caller_may_hand_off(&remote(None, Some(8765))), "no host");
        assert!(!caller_may_hand_off(&remote(None, None)), "an unreadable URL");
    }

    /// Reads `allowAutoPermissionMode` from a config path. Mirrors the
    /// non-IPC half of `get_allow_auto_permission_mode` for testing.
    fn read_flag(path: &std::path::Path) -> bool {
        if !path.exists() {
            return false;
        }
        let contents = std::fs::read_to_string(path).expect("read config");
        let cfg: serde_json::Value = serde_json::from_str(&contents).expect("parse json");
        cfg.get("allowAutoPermissionMode")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    }

    // #6015 — startup-mode decision: auto-start+token launches our own server;
    // auto-start without a token does nothing (pairing mints one); auto-start
    // OFF means act as a client and adopt an external server.
    #[test]
    fn startup_action_maps_each_mode() {
        assert_eq!(startup_action(true, true), StartupAction::StartOwn);
        assert_eq!(startup_action(true, false), StartupAction::Skip);
        assert_eq!(startup_action(false, true), StartupAction::AdoptExternal);
        assert_eq!(startup_action(false, false), StartupAction::AdoptExternal);
    }

    // #6015 (security) — only a real chroxy /health body is adoptable; a 200
    // from an unrelated local service squatting on the port must NOT be adopted
    // (we'd otherwise navigate the token to it).
    // --- token-returning IPC ------------------------------------------------

    #[test]
    fn only_the_apps_own_origin_is_an_app_page() {
        assert!(is_app_origin("tauri", Some("localhost"), None, false));
        assert!(is_app_origin("http", Some("tauri.localhost"), None, false));
        assert!(is_app_origin("https", Some("tauri.localhost"), None, false));
        for (what, scheme, host, port, userinfo) in [
            ("a port", "http", Some("tauri.localhost"), Some(8765), false),
            ("a port on https", "https", Some("tauri.localhost"), Some(443), false),
            ("userinfo", "http", Some("tauri.localhost"), None, true),
            ("a longer host", "http", Some("tauri.localhost.evil"), None, false),
            ("a subdomain", "http", Some("evil.tauri.localhost"), None, false),
            ("upper case", "http", Some("TAURI.LOCALHOST"), None, false),
            ("a trailing dot", "http", Some("tauri.localhost."), None, false),
            ("loopback", "http", Some("127.0.0.1"), Some(8765), false),
            ("localhost", "http", Some("localhost"), Some(8765), false),
            ("another scheme", "ws", Some("tauri.localhost"), None, false),
            ("no host", "http", None, None, false),
            ("a file", "file", None, None, false),
        ] {
            assert!(!is_app_origin(scheme, host, port, userinfo), "{}", what);
        }
    }

    #[test]
    fn the_caller_is_classified_from_the_whole_url() {
        let page = |u: &str| caller_page(&u.parse::<tauri::Url>().unwrap());
        assert_eq!(page("tauri://localhost/index.html"), CallerPage::App);
        assert_eq!(page("http://tauri.localhost/"), CallerPage::App);
        for url in [
            "http://tauri.localhost:8765/",
            "http://user@tauri.localhost/",
            "http://user:pw@tauri.localhost/",
            "http://tauri.localhost.evil/",
            "http://tauri.localhost./",
        ] {
            assert!(matches!(page(url), CallerPage::Remote { .. }), "{}", url);
        }
        assert_eq!(
            page("http://127.0.0.1:8765/dashboard?token=x"),
            CallerPage::Remote { host: Some("127.0.0.1".into()), port: Some(8765) }
        );
        assert_eq!(page("http://127.0.0.1/"), CallerPage::Remote { host: Some("127.0.0.1".into()), port: Some(80) });
        assert_eq!(page("http://localhost:8765/"), CallerPage::Remote { host: Some("localhost".into()), port: Some(8765) });
        assert_eq!(page("http://[::1]:8765/"), CallerPage::Remote { host: Some("[::1]".into()), port: Some(8765) });
        assert_eq!(page("http://tauri.localhost:8765/"), CallerPage::Remote { host: Some("tauri.localhost".into()), port: Some(8765) });
    }

    fn daemon_page(host: &str, port: u16) -> CallerPage {
        CallerPage::Remote { host: Some(host.to_string()), port: Some(port) }
    }

    #[test]
    fn a_page_the_daemon_serves_gets_the_token_only_from_a_proving_daemon() {
        let proves = |_: u16| Some("proven".to_string());
        let silent = |_: u16| None;
        let own = || Some("from-config".to_string());
        let page = daemon_page("127.0.0.1", 8765);
        assert_eq!(server_info_token(&page, 8765, &proves, &own).as_deref(), Some("proven"));
        assert_eq!(server_info_token(&page, 8765, &silent, &own), None, "no proof, no token");
        // The prover is asked for the port the app uses.
        let asked = std::cell::Cell::new(0u16);
        let spy = |p: u16| {
            asked.set(p);
            None
        };
        server_info_token(&daemon_page("127.0.0.1", 9123), 9123, &spy, &own);
        assert_eq!(asked.get(), 9123);
    }

    #[test]
    fn a_page_from_a_different_endpoint_than_the_proved_one_gets_no_token() {
        let proves = |_: u16| Some("proven".to_string());
        let own = || Some("from-config".to_string());
        let must_not_ask = |_: u16| -> Option<String> { panic!("no challenge for a page at another endpoint") };
        for page in [
            daemon_page("127.0.0.1", 9999),                       // another port
            daemon_page("localhost", 8765),                       // another host
            daemon_page("[::1]", 8765),
            daemon_page("127.0.0.2", 8765),
            CallerPage::Remote { host: Some("127.0.0.1".into()), port: None },
            CallerPage::Remote { host: None, port: Some(8765) },
            CallerPage::Remote { host: None, port: None },        // an unreadable URL
        ] {
            assert_eq!(server_info_token(&page, 8765, &must_not_ask, &own), None, "{:?}", page);
        }
        // The same page at the proved endpoint does get it.
        assert_eq!(server_info_token(&daemon_page("127.0.0.1", 8765), 8765, &proves, &own).as_deref(), Some("proven"));
    }

    #[test]
    fn the_apps_own_page_reads_the_token_from_the_config_without_a_challenge() {
        let own = || Some("from-config".to_string());
        let must_not_ask = |_: u16| -> Option<String> { panic!("an app page needs no challenge") };
        assert_eq!(server_info_token(&CallerPage::App, 8765, &must_not_ask, &own).as_deref(), Some("from-config"));
        // A page served by the daemon never reads the config token.
        let proves = |_: u16| Some("proven".to_string());
        let must_not_read = || -> Option<String> { panic!("a daemon page gets only a proven token") };
        assert_eq!(
            server_info_token(&daemon_page("127.0.0.1", 8765), 8765, &proves, &must_not_read).as_deref(),
            Some("proven")
        );
    }

    #[test]
    fn is_chroxy_health_fingerprint() {
        assert!(tray_state::is_chroxy_health(r#"{"status":"ok","mode":"cli","version":"0.9.46"}"#));
        // Wrong/foreign shapes — reject.
        assert!(!tray_state::is_chroxy_health(r#"{"status":"ok"}"#)); // no version
        assert!(!tray_state::is_chroxy_health(r#"{"status":"healthy","version":"1.0"}"#)); // not chroxy's "ok"
        assert!(!tray_state::is_chroxy_health(r#"{"version":"1.0"}"#)); // no status
        assert!(!tray_state::is_chroxy_health("OK")); // not JSON (e.g. another service)
        assert!(!tray_state::is_chroxy_health("")); // empty
        assert!(!tray_state::is_chroxy_health(r#"{"status":"ok","version":200}"#)); // version not a string
    }

    #[test]
    fn writes_flag_to_new_config_file_with_0o600() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");

        set_allow_auto_permission_mode_at(&path, true).unwrap();

        assert!(path.exists());
        assert!(read_flag(&path));

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "Expected 0o600, got {:o}", mode);
    }

    #[test]
    fn preserves_other_keys_when_updating_flag() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(
            &path,
            r#"{"apiToken":"tok-123","port":9999,"tunnel":"named"}"#,
        )
        .unwrap();

        set_allow_auto_permission_mode_at(&path, true).unwrap();

        let contents = std::fs::read_to_string(&path).unwrap();
        let cfg: serde_json::Value = serde_json::from_str(&contents).unwrap();
        assert_eq!(cfg["apiToken"], "tok-123");
        assert_eq!(cfg["port"], 9999);
        assert_eq!(cfg["tunnel"], "named");
        assert_eq!(cfg["allowAutoPermissionMode"], true);
    }

    #[test]
    fn round_trips_off_to_on_to_off() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, r#"{"port":8765}"#).unwrap();

        set_allow_auto_permission_mode_at(&path, true).unwrap();
        assert!(read_flag(&path));

        set_allow_auto_permission_mode_at(&path, false).unwrap();
        assert!(!read_flag(&path));

        // Other keys still present
        let contents = std::fs::read_to_string(&path).unwrap();
        let cfg: serde_json::Value = serde_json::from_str(&contents).unwrap();
        assert_eq!(cfg["port"], 8765);
    }

    #[test]
    fn creates_parent_directory_when_missing() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("nested/dir/config.json");

        set_allow_auto_permission_mode_at(&path, true).unwrap();

        assert!(path.exists());
        assert!(read_flag(&path));
    }

    #[test]
    fn rejects_non_object_config() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, "[1,2,3]").unwrap();

        let err = set_allow_auto_permission_mode_at(&path, true).unwrap_err();
        assert!(err.contains("not a JSON object"), "got: {}", err);
    }

    #[test]
    fn handles_empty_file_as_empty_object() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, "").unwrap();

        set_allow_auto_permission_mode_at(&path, true).unwrap();
        assert!(read_flag(&path));
    }
}

