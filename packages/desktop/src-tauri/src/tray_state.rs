//! Tray-menu state for an externally managed daemon (#8267).
//!
//! The tray used to know only the state of the server *this app* spawned, so with
//! a launchd (or `chroxy start`) daemon on the configured port and Auto-start
//! Server off it behaved as though nothing were running: Start Server enabled
//! against an occupied port (and `ServerManager::start` SIGTERMs whatever node
//! process holds that port), Open Dashboard / Console / Show QR Code greyed out.
//!
//! Everything decision-shaped lives here as pure functions so it is unit-testable
//! without a Tauri runtime and stays platform-neutral (the `#[cfg(target_os)]`
//! blocks in `lib.rs` are not type-checked on other targets). `lib.rs` owns the
//! I/O: the periodic probe thread and applying a [`TrayPlan`] to the real menu
//! items.

use crate::health_proof;
use std::io::Read;
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

/// What the app-managed server is doing, as far as the menu is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuState {
    Running,
    Unresponsive,
    Stopped,
    Restarting,
}

/// What is listening on the configured port, when the app's own server is not.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortState {
    /// Nothing is listening.
    Free,
    /// A chroxy daemon answered `/health` as chroxy: an externally managed daemon.
    Chroxy(u16),
    /// Something holds the port but did not answer as chroxy.
    Foreign(u16),
}

impl PortState {
    /// True when the port is taken by anything at all.
    pub fn is_occupied(&self) -> bool {
        !matches!(self, PortState::Free)
    }

    /// True only for a verified chroxy daemon.
    pub fn is_external_chroxy(&self) -> bool {
        matches!(self, PortState::Chroxy(_))
    }
}

/// Fingerprint check for a 200 `/health` body.
///
/// We navigate WITH the access token (#6015, #6123 review), so a 200 from an
/// unrelated local service squatting on the port must not read as a daemon.
/// chroxy's health JSON is `{"status":"ok","mode":...,"version":...}`; require
/// `status:"ok"` and a string `version`.
pub fn is_chroxy_health(body: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(body)
        .map(|v| {
            v.get("status").and_then(|s| s.as_str()) == Some("ok")
                && v.get("version").and_then(|x| x.as_str()).is_some()
        })
        .unwrap_or(false)
}

/// What a single `/health` request observed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealthOutcome {
    /// HTTP 200 with this body.
    Ok(String),
    /// Some other HTTP status (a service answered, but not as a healthy chroxy).
    BadStatus(u16),
    /// No HTTP response. `tcp_open` says whether a plain TCP connect succeeded,
    /// which separates "nothing listening" from "listening but not speaking HTTP".
    NoHttp { tcp_open: bool },
}

/// Classify one probe. An occupied port is `Chroxy` only when it answers 200 with
/// a chroxy-shaped body AND `proves_daemon(body)` accepts that body's proof;
/// every other occupied port is `Foreign`.
pub fn classify_probe(
    port: u16,
    outcome: &HealthOutcome,
    proves_daemon: impl FnOnce(&str) -> bool,
) -> PortState {
    match outcome {
        HealthOutcome::Ok(body) if is_chroxy_health(body) && proves_daemon(body) => PortState::Chroxy(port),
        HealthOutcome::Ok(_) | HealthOutcome::BadStatus(_) => PortState::Foreign(port),
        HealthOutcome::NoHttp { tcp_open: true } => PortState::Foreign(port),
        HealthOutcome::NoHttp { tcp_open: false } => PortState::Free,
    }
}

/// Fold a new observation into the tracked state.
///
/// A verified daemon that stops answering once (a busy event loop missing the
/// probe timeout) must not flip the tray to "Start Server enabled", so leaving
/// `Chroxy` needs two consecutive observations. Every other transition is
/// immediate. Returns `(next_state, pending_downgrade)`; thread the second
/// value back in on the next call.
pub fn next_external(
    current: PortState,
    observed: PortState,
    pending_downgrade: bool,
) -> (PortState, bool) {
    if observed == current {
        return (current, false);
    }
    if current.is_external_chroxy() && !pending_downgrade {
        return (current, true);
    }
    (observed, false)
}

/// What the tray should show: labels and enablement for each item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayPlan {
    pub status_label: String,
    pub start_label: String,
    pub stop_label: String,
    pub restart_label: String,
    pub start: bool,
    pub stop: bool,
    pub restart: bool,
    pub dashboard: bool,
    pub console: bool,
    pub show_qr: bool,
}

const START: &str = "Start Server";
const STOP: &str = "Stop Server";
const RESTART: &str = "Restart Server";

/// `(app-managed server state, what holds the port) -> menu plan`.
///
/// While the app's own server is Running or Restarting it owns the port, so the
/// probe result is irrelevant. Only a stopped app-managed server defers to it.
pub fn tray_plan(state: MenuState, port: PortState) -> TrayPlan {
    let plan = |status: &str, start: bool, stop: bool, restart: bool, open: bool| TrayPlan {
        status_label: status.to_string(),
        start_label: START.to_string(),
        stop_label: STOP.to_string(),
        restart_label: RESTART.to_string(),
        start,
        stop,
        restart,
        dashboard: open,
        console: open,
        show_qr: open,
    };
    match (state, port) {
        (MenuState::Running, _) => plan("Server running", false, true, true, true),
        (MenuState::Unresponsive, _) => plan("Server not responding (process still running)", false, true, true, false),
        (MenuState::Restarting, _) => plan("Server restarting…", false, false, false, false),
        (MenuState::Stopped, PortState::Free) => plan("Server stopped", true, false, false, false),
        (MenuState::Stopped, PortState::Chroxy(p)) => TrayPlan {
            status_label: format!("Connected to external daemon (port {})", p),
            start_label: format!("Start Server (port {} in use)", p),
            // The app does not own this process: do not offer to kill it.
            stop_label: format!("{} (managed externally)", STOP),
            restart_label: format!("{} (managed externally)", RESTART),
            ..plan("", false, false, false, true)
        },
        (MenuState::Stopped, PortState::Foreign(p)) => TrayPlan {
            status_label: format!("Port {} is in use by another program", p),
            start_label: format!("Start Server (port {} in use)", p),
            ..plan("", false, false, false, false)
        },
    }
}

/// The port of a verified chroxy daemon the app did not start, if the menu is in
/// that state. Only meaningful while the app-managed server is stopped.
pub fn external_port(menu: MenuState, port: PortState) -> Option<u16> {
    match (menu, port) {
        (MenuState::Stopped, PortState::Chroxy(p)) => Some(p),
        _ => None,
    }
}

/// The port this app talks to (#9077): the app's own server's port while that
/// server is active, otherwise the configured one. `ServerManager` loads config
/// only in `start()`, so its port is the unset 0 whenever the app never started a
/// server of its own (client mode); asking it then points every challenge at
/// port 0. `configured` is read only when it is needed.
pub fn app_daemon_port(own_server_active: bool, own_port: u16, configured: impl FnOnce() -> u16) -> u16 {
    if own_server_active {
        own_port
    } else {
        configured()
    }
}

/// What the main window shows, as far as the port watcher's handoff is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowView {
    /// The bundled page is showing an error or stopped state (no start is in
    /// flight and no handoff has begun since).
    pub awaiting: bool,
    /// The window is on this app's own origin, not on a dashboard.
    pub on_app_page: bool,
    /// The setup wizard is on that page.
    pub first_run: bool,
    /// How many user attempts (Start, Restart, Connect) have begun. A change since
    /// the watcher last looked means one ran between two samples, whatever it left.
    pub user_attempts: u64,
}

/// What the watcher carries from one iteration to the next.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WatchState {
    /// Consecutive refused handoffs to the daemon the tray is showing.
    pub refusals: u32,
    /// The `user_attempts` value last seen.
    pub seen_user_attempts: u64,
}

/// Consecutive refused watcher handoffs to one daemon before the watcher stops
/// asking. The probe and the handoff's proof share `probe_effective`, so lasting
/// disagreement should not happen; this only stops a transient loop (#9078).
pub const WATCH_HANDOFF_REFUSAL_CAP: u32 = 3;

/// The port the watcher should hand the window to, or `None` (#9078). Every
/// condition must hold: the window is waiting for a daemon on the app's own
/// page (a `server_error` sent to a dashboard would disconnect it, and the
/// dashboard reconnects by itself), it is not the setup wizard, the tray's
/// FOLDED state (after the two-observation rule) is a verified daemon, and the
/// handoff has not been refused [`WATCH_HANDOFF_REFUSAL_CAP`] times in a row.
pub fn watch_handoff(window: WindowView, folded: PortState, refusals: u32) -> Option<u16> {
    match folded {
        PortState::Chroxy(p)
            if window.awaiting
                && window.on_app_page
                && !window.first_run
                && refusals < WATCH_HANDOFF_REFUSAL_CAP =>
        {
            Some(p)
        }
        _ => None,
    }
}

/// One iteration of the port watcher, with its effects as closures so a test can
/// drive the sequencing (#9078). While the app's own server is active the port is
/// its own: `on_owned` runs and nothing is probed. Otherwise `probe` reads the
/// port, `observe` folds that into the tray and returns the FOLDED state, and
/// when that is a verified daemon `window` is read and, if [`watch_handoff`]
/// agrees, `hand_off` points the window at it (`false` = refused).
/// `state.refusals` counts consecutive refused handoffs: it resets on success,
/// whenever the folded state is not a verified daemon, when the page is not
/// waiting, and when a user attempt has begun since the last sample.
pub fn watch_step(
    owned: bool,
    on_owned: impl FnOnce(),
    probe: impl FnOnce() -> PortState,
    observe: impl FnOnce(PortState) -> PortState,
    window: impl FnOnce() -> WindowView,
    hand_off: impl FnOnce(u16) -> bool,
    state: &mut WatchState,
) {
    if owned {
        on_owned();
        state.refusals = 0;
        return;
    }
    let folded = observe(probe());
    if !folded.is_external_chroxy() {
        state.refusals = 0;
        return;
    }
    let view = window();
    if !view.awaiting || view.user_attempts != state.seen_user_attempts {
        // A manual Connect or Retry took over (even one that began and ended
        // between two samples), or an attempt is in flight: the cap belongs to one
        // waiting episode.
        state.refusals = 0;
        state.seen_user_attempts = view.user_attempts;
    }
    if let Some(port) = watch_handoff(view, folded, state.refusals) {
        if hand_off(port) {
            state.refusals = 0;
        } else {
            state.refusals += 1;
        }
    }
}

/// The user-initiated actions that would spawn a server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserAction {
    Start,
    Restart,
}

/// What a user-initiated Start/Restart should do about a held port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserStartDecision {
    Proceed,
    /// Do nothing; tell the user what holds the port.
    Refuse(PortState),
    /// A user Start found a verified chroxy daemon the app did not start (#9078):
    /// spawn nothing and connect to it, the same as the launch adopt.
    Adopt(u16),
    /// The port is free but a chroxy service is installed and about to take it
    /// (#8890): spawn nothing. Wait for the service, adopt it once it answers,
    /// otherwise refuse with [`service_wait_refusal`].
    AwaitService,
}

/// While the app's own server is active the port is its own (a Restart of it is
/// legitimate). Otherwise a verified chroxy daemon on the port is adopted by a
/// Start (#9078: refusing left the loading page spinning on "Starting server..."
/// with the way out only in a notification) and refused for a Restart, which
/// cannot restart somebody else's daemon; anything else holding the port is
/// refused.
///
/// The adopt is for callers that may hand the window to a daemon (`adopt_allowed`,
/// see `caller_may_hand_off`); for any other caller a Start on a verified daemon is
/// refused like any other held port.
///
/// A free port is not free for the app's taking when a chroxy service is
/// installed (#8890): the service is probably mid-restart, and a server the app
/// spawns into that gap would hold the port while the service crash-looped on
/// EADDRINUSE.
pub fn user_start_decision_with_service(
    action: UserAction,
    app_server_active: bool,
    held: PortState,
    service_installed: bool,
    adopt_allowed: bool,
) -> UserStartDecision {
    if app_server_active {
        UserStartDecision::Proceed
    } else if let (UserAction::Start, PortState::Chroxy(p), true) = (action, held, adopt_allowed) {
        UserStartDecision::Adopt(p)
    } else if held.is_occupied() {
        UserStartDecision::Refuse(held)
    } else if service_installed {
        UserStartDecision::AwaitService
    } else {
        UserStartDecision::Proceed
    }
}

/// User-facing explanation of a refusal.
pub fn refusal_message(action: UserAction, held: PortState) -> String {
    match (action, held) {
        // A Start adopts a verified daemon when its caller may hand the window over
        // (`UserStartDecision::Adopt`); any other caller's Start is refused with this.
        (UserAction::Start, PortState::Chroxy(p)) => format!(
            "A chroxy daemon already serves port {}. Use Open Dashboard to connect to it.",
            p
        ),
        (UserAction::Restart, PortState::Chroxy(p)) => format!(
            "The daemon on port {} was not started by this app, so it cannot be restarted. Manage it with its service manager.",
            p
        ),
        (_, PortState::Foreign(p)) => format!(
            "Port {} is in use by another program. Free it, or change the port in config.json.",
            p
        ),
        (_, PortState::Free) => "The port is free.".to_string(),
    }
}

/// What the app can tell about a chroxy service on this machine (#8890).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceDetection {
    /// No definition file: nothing to defer to.
    Absent,
    /// A definition file and the completed-install record (`service.json`).
    Installed,
    /// A definition file but no record. `service.js` writes the definition BEFORE
    /// asking launchd/systemd/Task Scheduler to register it and the record only
    /// after, so this is either debris of a failed install or a registered service
    /// whose record was lost (a failed state write, or removed by hand). The app
    /// cannot tell which, so it treats it like an installed service: it never
    /// spawns into the gap. Carries the definition's path for the message.
    Indeterminate(std::path::PathBuf),
}

impl ServiceDetection {
    /// True when the app must not spawn a server of its own on a free port.
    pub fn blocks_spawn(&self) -> bool {
        !matches!(self, ServiceDetection::Absent)
    }
}

/// Why an app that waited for the chroxy service gave up, given the last thing
/// seen on the port (#8890). Never suggests the app start a server of its own: a
/// second server would hold the port and keep the service down.
pub fn service_wait_refusal(last: PortState, detection: &ServiceDetection) -> String {
    if let PortState::Foreign(p) = last {
        return format!(
            "A chroxy service is installed, but port {} is held by something that did not prove it is chroxy, so the server was not started. Free the port, or change it in config.json.",
            p
        );
    }
    match detection {
        ServiceDetection::Indeterminate(def) => format!(
            "A chroxy service definition exists at {} but its install was never recorded (service.json is missing), so the app cannot tell whether it is registered and will not start a second server that could keep it from starting. Start it with `chroxy service start`. If nothing is registered, `chroxy service uninstall` will refuse (it needs the record): delete {} and the app will start its own server again.",
            def.display(),
            def.display()
        ),
        _ => "A chroxy service is installed but is not answering on its port. The app will not start a second server, because that would keep the service from starting. Start the service with `chroxy service start`, then try again. If the service is no longer registered, run `chroxy service uninstall` to remove it, and the app will start its own server again.".to_string(),
    }
}

/// Poll `probe` until it sees a verified chroxy daemon, up to `attempts` tries,
/// calling `sleep` between them (not after the last). Returns that daemon's
/// state, or the last state seen. The one polling loop behind both the
/// client-mode adopt (#6015) and the wait for an installed service (#8890).
pub fn poll_until_chroxy(
    attempts: u32,
    mut probe: impl FnMut(u32) -> PortState,
    mut sleep: impl FnMut(),
) -> PortState {
    let mut last = PortState::Free;
    for attempt in 0..attempts {
        last = probe(attempt);
        if last.is_external_chroxy() {
            return last;
        }
        if attempt + 1 < attempts {
            sleep();
        }
    }
    last
}

/// How long the app waits for an installed service to take the port: launchd's
/// default KeepAlive throttle is 10 s between restarts, so 30 s spans a few.
pub const SERVICE_WAIT_BUDGET: std::time::Duration = std::time::Duration::from_secs(30);
pub const SERVICE_WAIT_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);
/// The longest one probe of the wait may take; also capped to the time left.
pub const SERVICE_PROBE_CAP: std::time::Duration = std::time::Duration::from_secs(2);

/// The time one probe of the service wait may use (#8892), read live so every
/// stage sees what the stages before it spent.
pub struct ProbeTime<'a> {
    left: &'a dyn Fn() -> Duration,
    cap: Duration,
}

impl<'a> ProbeTime<'a> {
    pub fn new(left: &'a dyn Fn() -> Duration, cap: Duration) -> Self {
        Self { left, cap }
    }

    /// The time left in the whole wait: what a credential lookup may take.
    pub fn left(&self) -> Duration {
        (self.left)()
    }

    /// What the next network stage (an HTTP request, a TCP connect) may take: the
    /// cap, and never more than the time left.
    pub fn stage(&self) -> Duration {
        self.left().min(self.cap)
    }

    /// The least time a token read must have had for running out to be the
    /// credential store's fault: one network stage's cap. A read started in the
    /// wait's last moments that runs out was cut short by the deadline.
    fn fair_read_window(&self) -> Duration {
        self.cap
    }
}

/// The credential store did not hand over the access token before the wait's
/// deadline (#8892), so no probe could check a proof.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CredentialTimedOut;

/// [`poll_until_chroxy`] against a real deadline instead of an attempt count: it
/// gives up once `budget` has elapsed by `elapsed()`, however slow the probes
/// are. Each probe gets a [`ProbeTime`] that caps its network stages to
/// `probe_cap` and every stage to the time left, and each sleep is capped to the
/// time left, so the total stays within `budget` plus a stage's own overhead.
/// Always probes at least once.
///
/// A probe returns `Ok(None)` when the deadline cut it short before it could
/// read the port; the last reading then stands. A credential lookup that did not
/// return in time ends the wait at once with [`CredentialTimedOut`]. Otherwise
/// returns the verified daemon, or the last state seen.
pub fn poll_until_chroxy_within(
    budget: Duration,
    interval: Duration,
    probe_cap: Duration,
    elapsed: impl Fn() -> Duration,
    mut probe: impl FnMut(u32, &ProbeTime) -> Result<Option<PortState>, CredentialTimedOut>,
    mut sleep: impl FnMut(Duration),
) -> Result<PortState, CredentialTimedOut> {
    let left = || budget.saturating_sub(elapsed());
    let time = ProbeTime::new(&left, probe_cap);
    let mut last = PortState::Free;
    let mut attempt = 0u32;
    loop {
        if attempt > 0 && left().is_zero() {
            return Ok(last);
        }
        if let Some(seen) = probe(attempt, &time)? {
            last = seen;
            if last.is_external_chroxy() {
                return Ok(last);
            }
        }
        attempt += 1;
        let left = left();
        if left.is_zero() {
            return Ok(last);
        }
        sleep(interval.min(left));
    }
}

/// The result of waiting for the service: the port to adopt, or why not.
pub fn service_wait_result(last: PortState, detection: &ServiceDetection) -> Result<u16, String> {
    match last {
        PortState::Chroxy(p) => Ok(p),
        other => Err(service_wait_refusal(other, detection)),
    }
}

/// Why the wait for the service ended when the credential store did not answer
/// in time (#8892). The app cannot tell whether the service is up without the
/// token, so it starts nothing.
pub fn credential_wait_refusal() -> String {
    format!(
        "The app waited for the chroxy service but could not check it: the credential store did not hand over the access token within {} s (it may be waiting for you to unlock it). The app did not start a second server. Answer the credential prompt, then try again.",
        SERVICE_WAIT_BUDGET.as_secs()
    )
}

/// What the app does about an installed chroxy service before it would start a
/// server (#8890).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceWait {
    /// No service installed: start as before.
    NotInstalled,
    /// The service's daemon answered: adopt it.
    Adopt(u16),
    /// It did not: start nothing and say why (the last state seen, or `None` when
    /// the wait ended without a reading to report, and the message).
    Refuse(Option<PortState>, String),
}

/// The one wait for a chroxy service. `poll` (the ~30 s unlocked poll) runs only
/// when the detection blocks spawning (installed or indeterminate); callers run
/// this BEFORE taking the server manager lock, so a long wait never freezes the
/// tray.
pub fn wait_for_installed_service(
    detection: &ServiceDetection,
    poll: impl FnOnce() -> Result<PortState, CredentialTimedOut>,
) -> ServiceWait {
    if !detection.blocks_spawn() {
        return ServiceWait::NotInstalled;
    }
    let last = match poll() {
        Ok(last) => last,
        Err(CredentialTimedOut) => return ServiceWait::Refuse(None, credential_wait_refusal()),
    };
    match service_wait_result(last, detection) {
        Ok(p) => ServiceWait::Adopt(p),
        Err(msg) => ServiceWait::Refuse(Some(last), msg),
    }
}

/// What a user Restart of the app's own server does (#8890).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestartPlan {
    /// Stop the owned server and wait for the service instead of respawning into
    /// the port it just freed (the service could not bind while the app held it).
    HandOffToService,
    /// No service to defer to: stop and start the app's own server.
    RestartInPlace,
}

/// A service that is installed OR cannot be ruled out (indeterminate) takes the
/// restart; only an absent one lets the app respawn.
pub fn restart_plan(service: &ServiceDetection) -> RestartPlan {
    if service.blocks_spawn() {
        RestartPlan::HandOffToService
    } else {
        RestartPlan::RestartInPlace
    }
}

/// Which service manager's definition to look for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServicePlatform {
    Macos,
    Linux,
    Windows,
    Other,
}

impl ServicePlatform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Other
        }
    }
}

/// Where `chroxy service install` writes the service definition on `plat`, as
/// `packages/server/src/service.js` does: the launchd plist
/// `~/Library/LaunchAgents/com.chroxy.server.plist`, the systemd user unit
/// `~/.config/systemd/user/chroxy.service`, and on Windows the
/// `service-wrapper.cmd` in the config dir (the Task Scheduler task itself is
/// not a file). `None` when the base directory is unknown.
pub fn service_definition_path(
    plat: ServicePlatform,
    home: Option<&std::path::Path>,
    config_dir: Option<&std::path::Path>,
) -> Option<std::path::PathBuf> {
    match plat {
        ServicePlatform::Macos => {
            home.map(|h| h.join("Library/LaunchAgents/com.chroxy.server.plist"))
        }
        ServicePlatform::Linux => home.map(|h| h.join(".config/systemd/user/chroxy.service")),
        ServicePlatform::Windows => config_dir.map(|d| d.join("service-wrapper.cmd")),
        ServicePlatform::Other => None,
    }
}

/// Where `chroxy service install` records a COMPLETED install: `service.json` in
/// the config dir. `service.js` writes it only after the service manager accepted
/// the registration, whereas the definition file (plist, unit, wrapper) is
/// written BEFORE registration and can outlive a failed install (#8890).
pub fn service_state_path(config_dir: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    config_dir.map(|d| d.join("service.json"))
}

/// Three-state detection (#8890). The definition file decides whether there is
/// anything to defer to; the completed-install record decides how sure we are.
/// Definition + record is `Installed`; a definition without the record is
/// `Indeterminate` (see [`ServiceDetection`]); no definition is `Absent`, whatever
/// else exists. `exists` is injected so tests read no real filesystem. An unknown
/// base directory reads as `Absent`: the app then behaves exactly as it did before
/// this check existed.
pub fn service_detection_with(
    plat: ServicePlatform,
    home: Option<&std::path::Path>,
    config_dir: Option<&std::path::Path>,
    exists: impl Fn(&std::path::Path) -> bool,
) -> ServiceDetection {
    let Some(def) = service_definition_path(plat, home, config_dir) else {
        return ServiceDetection::Absent;
    };
    if !exists(&def) {
        return ServiceDetection::Absent;
    }
    match service_state_path(config_dir) {
        Some(state) if exists(&state) => ServiceDetection::Installed,
        _ => ServiceDetection::Indeterminate(def),
    }
}

/// [`service_detection_with`] against the real home, config dir and filesystem.
/// Reads only whether files exist; never talks to launchd or systemd.
pub fn chroxy_service_detection() -> ServiceDetection {
    service_detection_with(
        ServicePlatform::current(),
        dirs::home_dir().as_deref(),
        crate::config::config_dir().as_deref(),
        |p| p.exists(),
    )
}

/// True when a chroxy service is installed OR cannot be ruled out: the app must
/// not spawn into its restart gap.
pub fn chroxy_service_installed() -> bool {
    chroxy_service_detection().blocks_spawn()
}

/// Orchestrates a user-initiated Start/Restart: probe live (only when the app's
/// own server is idle), then refuse, adopt, wait for a service or proceed as
/// [`user_start_decision_with_service`] says. The effects are closures so the
/// sequencing is testable: a refusal or an adoption must never reach `proceed`.
/// `service_installed` is the detector's result (#8890); `adopt_allowed` is whether
/// the caller may have the window handed to a running daemon.
pub fn run_guarded_user_start_with_service(
    action: UserAction,
    app_server_active: bool,
    service_installed: bool,
    adopt_allowed: bool,
    probe: impl FnOnce() -> PortState,
    on_refuse: impl FnOnce(PortState, String),
    adopt: impl FnOnce(u16),
    await_service: impl FnOnce(),
    proceed: impl FnOnce(),
) {
    let held = if app_server_active { PortState::Free } else { probe() };
    match user_start_decision_with_service(action, app_server_active, held, service_installed, adopt_allowed) {
        UserStartDecision::Refuse(h) => on_refuse(h, refusal_message(action, h)),
        UserStartDecision::Adopt(p) => adopt(p),
        UserStartDecision::AwaitService => await_service(),
        UserStartDecision::Proceed => proceed(),
    }
}

/// Stop acts on the server this app spawned. Against an external daemon it must
/// do nothing, not even tell a connected window that the server stopped.
pub fn run_guarded_stop(
    menu: MenuState,
    port: PortState,
    on_refuse: impl FnOnce(String),
    proceed: impl FnOnce(),
) {
    match external_port(menu, port) {
        Some(p) => on_refuse(format!(
            "The daemon on port {} was not started by this app, so it cannot be stopped. Manage it with its service manager.",
            p
        )),
        None => proceed(),
    }
}

/// What an AUTOMATIC start (launch-time auto-start, crash auto-restart) does about
/// the configured port (#8388). Unlike a user click it has nobody to ask, so it
/// must never stop a process the app did not start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchDecision {
    /// Nothing holds the port: spawn.
    Spawn,
    /// The holder is a server THIS app spawned in an earlier run and lost track
    /// of (the app was killed, the node child was reparented): stop it, spawn.
    ReclaimOwnOrphan,
    /// A healthy chroxy daemon the app did not start owns the port: use it.
    /// Nothing is spawned and nothing is stopped.
    Adopt(u16),
    /// Something that is neither holds the port: spawn nothing, stop nothing.
    Refuse(PortState),
    /// Nothing holds the port but a chroxy service is installed and is probably
    /// mid-restart (#8890): spawn nothing, wait for it, adopt it once it answers,
    /// otherwise refuse with [`service_wait_refusal`].
    AwaitService,
}

/// `(what answers on the port, whether the holder is verifiably this app's own
/// earlier server) -> what to do`.
///
/// "Own" outranks everything the probe says: an orphan of ours that is wedged and
/// no longer answers `/health` is still ours to reclaim, and a healthy one is
/// reclaimed rather than adopted because the app's child handle is what lets it
/// stop and restart the server. Without proof of ownership a holder is somebody
/// else's, whatever it answers.
pub fn launch_start_decision(held: PortState, holder_is_own_server: bool) -> LaunchDecision {
    launch_start_decision_with_service(held, holder_is_own_server, false)
}

/// [`launch_start_decision`] that knows whether a chroxy service is installed
/// (#8890). A free port with a service installed is the service's restart gap
/// (an auto-deploy, a launchd throttle): a server spawned into it would hold the
/// port while the service crash-looped on EADDRINUSE. With no service installed
/// this is exactly [`launch_start_decision`].
pub fn launch_start_decision_with_service(
    held: PortState,
    holder_is_own_server: bool,
    service_installed: bool,
) -> LaunchDecision {
    match held {
        PortState::Free if service_installed => LaunchDecision::AwaitService,
        PortState::Free => LaunchDecision::Spawn,
        _ if holder_is_own_server => LaunchDecision::ReclaimOwnOrphan,
        PortState::Chroxy(p) => LaunchDecision::Adopt(p),
        PortState::Foreign(_) => LaunchDecision::Refuse(held),
    }
}

/// User-facing explanation of a refused automatic start.
pub fn launch_refusal_message(held: PortState) -> String {
    match held {
        PortState::Foreign(p) => format!(
            "Port {} is in use by another program, so the server was not started. Free the port, or change it in config.json.",
            p
        ),
        // Not reachable through `launch_start_decision`; kept total so a future
        // caller gets a sentence rather than a panic.
        PortState::Chroxy(p) => format!("A chroxy daemon already serves port {}.", p),
        PortState::Free => "The port is free.".to_string(),
    }
}

/// A flag that lets one Start or Restart run at a time. The operations take the
/// server-manager lock for different stretches, so the lock alone does not stop
/// the second from tearing down the child the first just spawned.
pub struct OpGate(std::sync::atomic::AtomicBool);

/// Held while an operation runs; releases the gate on drop, panic included.
pub struct OpPermit<'a>(&'a OpGate);

impl OpGate {
    pub const fn new() -> Self {
        Self(std::sync::atomic::AtomicBool::new(false))
    }

    /// `Some` for the one caller that gets in, `None` for everyone while it runs.
    pub fn try_acquire(&self) -> Option<OpPermit<'_>> {
        use std::sync::atomic::Ordering;
        self.0
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| OpPermit(self))
    }
}

impl Default for OpGate {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for OpPermit<'_> {
    fn drop(&mut self) {
        self.0 .0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Run `run` only if no other Start/Restart holds `gate`; otherwise `busy`.
pub fn run_exclusive(gate: &OpGate, busy: impl FnOnce(), run: impl FnOnce()) {
    match gate.try_acquire() {
        Some(_permit) => run(),
        None => busy(),
    }
}

/// Read what a setter needs under `mutex`, release it, THEN act. Tauri's menu
/// setters called off the main thread block until the main thread has run them,
/// and the main-thread render takes the same lock, so a setter called with the
/// lock held can deadlock (#8393).
pub fn pick_then_act<T, U>(mutex: &std::sync::Mutex<T>, pick: impl FnOnce(&T) -> U, act: impl FnOnce(U)) {
    let picked = {
        let guard = mutex.lock().unwrap_or_else(|e| e.into_inner());
        pick(&guard)
    };
    act(picked)
}

/// Probe `/health` on loopback and classify what holds `port`, challenging it with
/// the access token the app holds for it ([`crate::config::proof_token`]). A proof
/// that does not verify is tried once more with a freshly loaded token, so a daemon
/// whose token was rotated since the app last read it is not mistaken for a
/// foreign holder.
///
/// This is the one place a holder is classified as an adoptable chroxy daemon:
/// every route that adopts a daemon (the launch-time start, the crash restart, the
/// client-mode adopt, the tray's external-daemon state) goes through it. A holder
/// that answers like chroxy is adoptable only when a fresh challenge returns a
/// proof bound to the API token and to this port; any other answer is foreign.
pub fn probe_port(port: u16, timeout: Duration) -> PortState {
    probe_effective(port, timeout, &REAL_TOKEN_SOURCES, probe_port_outcome).0
}

/// The token that makes the daemon on `port` prove itself now, or `None`.
///
/// Call this immediately before every handoff of the access token to a daemon
/// (navigating the window to it, opening the dashboard, asking it for the QR
/// connection info, returning the token over IPC), and hand over the token it
/// returns: the one that proved, not a copy read earlier. The state the tray
/// cached from an earlier probe never authorises a handoff.
pub fn prove_daemon(port: u16, timeout: Duration) -> Option<String> {
    match probe_effective(port, timeout, &REAL_TOKEN_SOURCES, probe_port_outcome) {
        (PortState::Chroxy(_), token) => token,
        _ => None,
    }
}

/// Where the tokens come from: the one the app holds (read through its cache) and
/// a fresh load for the retry.
pub struct TokenSources {
    pub first: fn() -> Option<String>,
    pub fresh: fn() -> Option<String>,
}

/// The app's real token sources. [`probe_port`] and [`prove_daemon`] both read them.
pub const REAL_TOKEN_SOURCES: TokenSources = TokenSources {
    first: crate::config::proof_token,
    fresh: crate::config::fresh_token,
};

/// [`probe_with_retry`] over `sources`: the first token is read once, and the
/// fresh one only if the retry is needed.
pub fn probe_effective(
    port: u16,
    timeout: Duration,
    sources: &TokenSources,
    probe: impl Fn(u16, Duration, Option<&str>) -> ProbeResult,
) -> (PortState, Option<String>) {
    probe_with_retry(port, timeout, (sources.first)(), sources.fresh, probe)
}

/// What one probe found, and whether the holder answered like chroxy with a proof
/// that did not verify (the only case a different token could change).
pub type ProbeResult = (PortState, bool);

/// Probe with `first`; if the holder answered like chroxy with a proof that does
/// not verify, probe once more with the token `fresh` loads (when that is a
/// different one). A holder that is not chroxy, or gave no proof, never reads
/// `fresh`: the credential store is not touched on its account. Returns the state
/// and, for `Chroxy`, the token that proved it.
pub fn probe_with_retry(
    port: u16,
    timeout: Duration,
    first: Option<String>,
    fresh: impl FnOnce() -> Option<String>,
    probe: impl Fn(u16, Duration, Option<&str>) -> ProbeResult,
) -> (PortState, Option<String>) {
    let read = probe_with_retry_within::<std::convert::Infallible>(
        port,
        || Ok(first),
        || Ok(fresh()),
        |p, token| Some(probe(p, timeout, token)),
    );
    match read {
        Ok(Some(found)) => found,
        // Unreachable: every probe above reads. Fail safe: not adoptable, and
        // Start stays disabled.
        Ok(None) => (PortState::Foreign(port), None),
        Err(never) => match never {},
    }
}

/// [`probe_with_retry`] where reading a token can fail (`E`) and a probe can be
/// cut short before it reads the port (`None`, #8892). A first probe cut short
/// returns `Ok(None)`; a retry cut short leaves the first reading standing.
pub fn probe_with_retry_within<E>(
    port: u16,
    first: impl FnOnce() -> Result<Option<String>, E>,
    fresh: impl FnOnce() -> Result<Option<String>, E>,
    probe: impl Fn(u16, Option<&str>) -> Option<ProbeResult>,
) -> Result<Option<(PortState, Option<String>)>, E> {
    let first = first()?;
    let Some((state, proof_failed)) = probe(port, first.as_deref()) else {
        return Ok(None);
    };
    if !matches!(state, PortState::Foreign(_)) {
        return Ok(Some((state, first)));
    }
    if proof_failed {
        if let Some(retry) = fresh()?.filter(|t| !t.is_empty() && Some(t) != first.as_ref()) {
            if probe(port, Some(&retry)).map(|(second, _)| second) == Some(PortState::Chroxy(port)) {
                return Ok(Some((PortState::Chroxy(port), Some(retry))));
            }
        }
    }
    Ok(Some((state, None)))
}

/// [`probe_port`] for the wait for an installed service (#8892): the whole probe
/// (reading the token, the HTTP request, the TCP fallback, the retry with a fresh
/// token) fits in the time `time` has left. `Ok(None)` when the deadline cut it
/// short before it read the port.
pub fn probe_port_within(port: u16, time: &ProbeTime) -> Result<Option<PortState>, CredentialTimedOut> {
    probe_within(port, time, &REAL_TOKEN_SOURCES, probe_port_outcome_within).map(|read| read.map(|(state, _)| state))
}

/// [`probe_port_within`] over `sources` and `probe`. Each token read may take the
/// time left in the wait (a credential tool can be slow to start); each network
/// stage gets [`ProbeTime::stage`], recomputed as it starts.
///
/// A read that runs out of time is the credential store's fault
/// ([`CredentialTimedOut`]) only if it had at least one stage's cap to answer in.
/// One started closer to the deadline was cut short: the first read ends the
/// probe unread (`Ok(None)`), and the fresh one means no retry.
pub fn probe_within(
    port: u16,
    time: &ProbeTime,
    sources: &TokenSources,
    probe: impl Fn(u16, &dyn Fn() -> Duration, Option<&str>) -> Option<ProbeResult>,
) -> Result<Option<(PortState, Option<String>)>, CredentialTimedOut> {
    /// Why a token read gave no token.
    enum ReadEnd {
        CutShort,
        TimedOut,
    }
    let read = |source: fn() -> Option<String>| {
        let limit = time.left();
        read_token_within(source, limit).map_err(|CredentialTimedOut| {
            if limit >= time.fair_read_window() {
                ReadEnd::TimedOut
            } else {
                ReadEnd::CutShort
            }
        })
    };
    let stage = || time.stage();
    let read_fresh = || match read(sources.fresh) {
        Err(ReadEnd::CutShort) => Ok(None),
        other => other,
    };
    match probe_with_retry_within(port, || read(sources.first), read_fresh, |p, token| probe(p, &stage, token)) {
        Ok(found) => Ok(found),
        Err(ReadEnd::CutShort) => Ok(None),
        Err(ReadEnd::TimedOut) => Err(CredentialTimedOut),
    }
}

/// Run `read` on a helper thread and wait at most `limit` for it (#8892). The
/// credential tool can wait on the user (a keychain unlock prompt) for as long as
/// they take; a read that outlives `limit` is left to finish on its own, and
/// fills the token cache when it does.
pub fn read_token_within(read: fn() -> Option<String>, limit: Duration) -> Result<Option<String>, CredentialTimedOut> {
    use std::sync::mpsc::RecvTimeoutError;
    let (tx, rx) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("token-read".into())
        .spawn(move || {
            let _ = tx.send(read());
        });
    if spawned.is_err() {
        // No thread to bound it with: read it here, as every other probe does.
        return Ok(read());
    }
    match rx.recv_timeout(limit) {
        Ok(token) => Ok(token),
        Err(RecvTimeoutError::Timeout) => Err(CredentialTimedOut),
        // The read panicked: it produced no token.
        Err(RecvTimeoutError::Disconnected) => Ok(None),
    }
}

/// [`probe_port`] with the token passed in and no retry. With no token, or if the
/// OS RNG fails, no proof can be checked and a chroxy-shaped holder is foreign.
pub fn probe_port_with_token(port: u16, timeout: Duration, token: Option<&str>) -> PortState {
    probe_port_outcome(port, timeout, token).0
}

/// [`probe_port_with_token`], also saying whether the holder gave a chroxy-shaped
/// body whose `proof` did not verify.
pub fn probe_port_outcome(port: u16, timeout: Duration, token: Option<&str>) -> ProbeResult {
    // Unreachable fallback: a fixed timeout is never used up between stages.
    // Fail safe: not adoptable, and Start stays disabled.
    probe_port_outcome_within(port, &|| timeout, token).unwrap_or((PortState::Foreign(port), false))
}

/// [`probe_port_outcome`] with each network stage given `stage()`, read as it
/// starts. `None` when a stage found no time left, so the port was not read.
pub fn probe_port_outcome_within(port: u16, stage: &dyn Fn() -> Duration, token: Option<&str>) -> Option<ProbeResult> {
    let nonce = health_proof::fresh_nonce();
    let path = match &nonce {
        Some(n) => health_proof::challenge_path(n),
        None => "/health".to_string(),
    };
    let outcome = request_health(port, &path, stage)?;
    let mut proof_failed = false;
    let state = classify_probe(port, &outcome, |body| {
        let proved = match (token, nonce.as_deref()) {
            (Some(t), Some(n)) => health_proof::body_proves_daemon(body, t, port, n),
            _ => false,
        };
        proof_failed = !proved && health_proof::proof_field(body).is_some();
        proved
    });
    Some((state, proof_failed))
}

/// GET `path` on loopback `port`, falling back to a plain TCP connect when no HTTP
/// answer comes. Each stage takes `stage()`, read as it starts; `None` when a
/// stage found no time left (a zero timeout would read as "nothing listening").
fn request_health(port: u16, path: &str, stage: &dyn Fn() -> Duration) -> Option<HealthOutcome> {
    let time_left = || Some(stage()).filter(|t| !t.is_zero());
    let url = format!("http://127.0.0.1:{}{}", port, path);
    // No redirects: the answer has to come from the port that was asked.
    let agent = ureq::AgentBuilder::new().redirects(0).build();
    Some(match agent.get(&url).timeout(time_left()?).call() {
        Ok(resp) if resp.status() == 200 => {
            // Bounded read: the port may belong to something that streams forever.
            let mut body = String::new();
            let _ = resp.into_reader().take(64 * 1024).read_to_string(&mut body);
            HealthOutcome::Ok(body)
        }
        Ok(resp) => HealthOutcome::BadStatus(resp.status()),
        Err(ureq::Error::Status(code, _)) => HealthOutcome::BadStatus(code),
        Err(ureq::Error::Transport(_)) => HealthOutcome::NoHttp {
            tcp_open: tcp_connects(port, time_left()?),
        },
    })
}

/// True if something accepts a TCP connection on loopback `port`.
pub fn port_accepts_connections(port: u16) -> bool {
    tcp_connects(port, Duration::from_millis(300))
}

fn tcp_connects(port: u16, timeout: Duration) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, timeout).is_ok()
}

#[cfg(test)]
mod tests {
    #[test]
    fn unresponsive_owned_child_keeps_stop_and_restart_available() {
        for port in [PortState::Free, PortState::Chroxy(8765), PortState::Foreign(8765)] {
            let plan = tray_plan(MenuState::Unresponsive, port);
            assert_eq!(plan.status_label, "Server not responding (process still running)");
            assert!(!plan.start && plan.stop && plan.restart);
            assert!(!plan.dashboard && !plan.console && !plan.show_qr);
            assert_eq!(external_port(MenuState::Unresponsive, port), None);
        }
    }

    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::thread;

    const GOOD: &str = r#"{"status":"ok","mode":"cli","version":"0.11.4"}"#;

    // --- tray_plan ---------------------------------------------------------

    #[test]
    fn external_daemon_disables_start_and_enables_open_items() {
        let p = tray_plan(MenuState::Stopped, PortState::Chroxy(8765));
        assert!(!p.start, "Start must be disabled while a daemon owns the port");
        assert!(p.dashboard && p.console && p.show_qr);
        assert!(!p.stop && !p.restart, "the app must not offer to kill a process it does not own");
        assert_eq!(p.status_label, "Connected to external daemon (port 8765)");
        assert_eq!(p.start_label, "Start Server (port 8765 in use)");
        assert_eq!(p.stop_label, "Stop Server (managed externally)");
        assert_eq!(p.restart_label, "Restart Server (managed externally)");
    }

    #[test]
    fn no_daemon_keeps_todays_stopped_menu() {
        let p = tray_plan(MenuState::Stopped, PortState::Free);
        assert!(p.start);
        assert!(!p.stop && !p.restart && !p.dashboard && !p.console && !p.show_qr);
        assert_eq!(p.start_label, "Start Server");
        assert_eq!(p.stop_label, "Stop Server");
    }

    #[test]
    fn app_managed_server_keeps_todays_running_menu() {
        // Even if a probe somehow reports the port as external, our own running
        // server owns it: the menu must not change.
        for port in [PortState::Free, PortState::Chroxy(8765), PortState::Foreign(8765)] {
            let p = tray_plan(MenuState::Running, port);
            assert!(!p.start && p.stop && p.restart);
            assert!(p.dashboard && p.console && p.show_qr);
            assert_eq!(p.start_label, "Start Server");
            assert_eq!(p.stop_label, "Stop Server");
        }
    }

    #[test]
    fn restarting_disables_everything_regardless_of_probe() {
        for port in [PortState::Free, PortState::Chroxy(8765), PortState::Foreign(8765)] {
            let p = tray_plan(MenuState::Restarting, port);
            assert!(!p.start && !p.stop && !p.restart);
            assert!(!p.dashboard && !p.console && !p.show_qr);
        }
    }

    #[test]
    fn foreign_port_holder_disables_start_with_hint_and_is_not_connected() {
        let p = tray_plan(MenuState::Stopped, PortState::Foreign(8765));
        assert!(!p.start);
        assert_eq!(p.start_label, "Start Server (port 8765 in use)");
        assert!(!p.dashboard && !p.console && !p.show_qr, "must not read as connected");
        assert!(!p.status_label.contains("Connected"));
        assert!(p.status_label.contains("8765"));
    }

    // --- classify_probe ----------------------------------------------------

    #[test]
    fn chroxy_health_body_reads_as_external_daemon() {
        assert_eq!(
            classify_probe(9000, &HealthOutcome::Ok(GOOD.to_string()), |_| true),
            PortState::Chroxy(9000)
        );
    }

    #[test]
    fn non_chroxy_answers_are_foreign_never_chroxy() {
        for outcome in [
            HealthOutcome::Ok("OK".to_string()),
            HealthOutcome::Ok(r#"{"status":"ok"}"#.to_string()),
            HealthOutcome::Ok(String::new()),
            HealthOutcome::BadStatus(404),
            HealthOutcome::BadStatus(503),
            HealthOutcome::NoHttp { tcp_open: true },
        ] {
            assert_eq!(classify_probe(9000, &outcome, |_| true), PortState::Foreign(9000), "{:?}", outcome);
        }
    }

    #[test]
    fn closed_port_is_free() {
        assert_eq!(
            classify_probe(9000, &HealthOutcome::NoHttp { tcp_open: false }, |_| true),
            PortState::Free
        );
    }

    // --- next_external (debounce) -----------------------------------------

    #[test]
    fn daemon_disappearing_needs_two_consecutive_observations() {
        let d = PortState::Chroxy(8765);
        let (s, pending) = next_external(d, PortState::Free, false);
        assert_eq!((s, pending), (d, true), "one miss must not flip the tray");
        let (s, pending) = next_external(s, PortState::Free, pending);
        assert_eq!((s, pending), (PortState::Free, false));
    }

    #[test]
    fn a_recovered_probe_clears_the_pending_downgrade() {
        let d = PortState::Chroxy(8765);
        let (s, pending) = next_external(d, PortState::Free, false);
        let (s, pending) = next_external(s, d, pending);
        assert_eq!((s, pending), (d, false));
        // ...so the next miss is again only the first.
        assert_eq!(next_external(s, PortState::Free, pending), (d, true));
    }

    #[test]
    fn daemon_appearing_is_immediate() {
        assert_eq!(
            next_external(PortState::Free, PortState::Chroxy(8765), false),
            (PortState::Chroxy(8765), false)
        );
        assert_eq!(
            next_external(PortState::Foreign(8765), PortState::Chroxy(8765), false),
            (PortState::Chroxy(8765), false)
        );
    }

    // --- guards for user-initiated actions (#8267 review S1, X1) -----------

    #[test]
    fn is_occupied_is_true_for_anything_but_free() {
        assert!(!PortState::Free.is_occupied());
        assert!(PortState::Chroxy(1).is_occupied());
        assert!(PortState::Foreign(1).is_occupied());
        assert!(PortState::Chroxy(1).is_external_chroxy());
        assert!(!PortState::Foreign(1).is_external_chroxy());
        assert!(!PortState::Free.is_external_chroxy());
    }

    // Changed for #9078: a user Start used to be refused for a verified chroxy
    // daemon too; it now adopts it (see `a_user_start_adopts_a_verified_daemon...`).
    // A Restart is still refused for it, and any Foreign holder still refuses both.
    #[test]
    fn user_start_is_refused_for_a_foreign_holder_and_a_restart_for_any_holder_when_the_app_is_idle() {
        for action in [UserAction::Start, UserAction::Restart] {
            let held = PortState::Foreign(8765);
            assert_eq!(user_start_decision_with_service(action, false, held, false, true), UserStartDecision::Refuse(held));
            assert_eq!(user_start_decision_with_service(action, false, PortState::Free, false, true), UserStartDecision::Proceed);
        }
        let daemon = PortState::Chroxy(8765);
        assert_eq!(user_start_decision_with_service(UserAction::Restart, false, daemon, false, true), UserStartDecision::Refuse(daemon));
    }

    #[test]
    fn user_restart_of_the_apps_own_running_server_proceeds() {
        for held in [PortState::Free, PortState::Chroxy(8765), PortState::Foreign(8765)] {
            assert_eq!(user_start_decision_with_service(UserAction::Restart, true, held, false, true), UserStartDecision::Proceed);
        }
    }

    #[test]
    fn guarded_start_never_proceeds_on_a_held_port() {
        // A Start on a verified daemon adopts instead (#9078); every other held
        // port is refused, and none of them reaches the start path.
        for (action, held) in [
            (UserAction::Start, PortState::Foreign(8765)),
            (UserAction::Restart, PortState::Foreign(8765)),
            (UserAction::Restart, PortState::Chroxy(8765)),
        ] {
            let (mut proceeded, mut refused) = (false, None);
            run_guarded_user_start_with_service(
                action,
                false,
                false,
                true,
                || held,
                |h, m| refused = Some((h, m)),
                |_| panic!("{:?} on {:?} must not adopt", action, held),
                || panic!("a held port does not await a service"),
                || proceeded = true,
            );
            assert!(!proceeded, "{:?} on {:?} must not reach the start path", action, held);
            let (h, msg) = refused.expect("must refuse");
            assert_eq!(h, held);
            assert!(msg.contains("8765"));
        }
    }

    #[test]
    fn guarded_start_proceeds_on_a_free_port_and_does_not_probe_an_active_server() {
        let (mut proceeded, mut refused) = (false, false);
        run_guarded_user_start_with_service(
            UserAction::Start,
            false,
            false,
            true,
            || PortState::Free,
            |_, _| refused = true,
            |_| panic!("a free port has nothing to adopt"),
            || panic!("no service installed"),
            || proceeded = true,
        );
        assert!(proceeded && !refused);

        // The app's own server is active: its own port must not be probed (it
        // would read as an external daemon) and the action proceeds.
        let (mut probed, mut proceeded) = (false, false);
        run_guarded_user_start_with_service(
            UserAction::Restart,
            true,
            false,
            true,
            || {
                probed = true;
                PortState::Chroxy(8765)
            },
            |_, _| panic!("must not refuse"),
            |_| panic!("must not adopt"),
            || panic!("no service installed"),
            || proceeded = true,
        );
        assert!(proceeded && !probed);
    }

    #[test]
    fn guarded_stop_refuses_only_for_an_external_daemon() {
        let (mut proceeded, mut msg) = (false, None);
        run_guarded_stop(MenuState::Stopped, PortState::Chroxy(8765), |m| msg = Some(m), || proceeded = true);
        assert!(!proceeded);
        assert!(msg.unwrap().contains("8765"));

        for (menu, port) in [
            (MenuState::Stopped, PortState::Free),
            (MenuState::Stopped, PortState::Foreign(8765)),
            (MenuState::Running, PortState::Chroxy(8765)),
            (MenuState::Restarting, PortState::Chroxy(8765)),
        ] {
            let mut proceeded = false;
            run_guarded_stop(menu, port, |_| panic!("must not refuse {:?}/{:?}", menu, port), || proceeded = true);
            assert!(proceeded);
        }
    }

    #[test]
    fn external_port_needs_a_stopped_menu_and_a_verified_daemon() {
        assert_eq!(external_port(MenuState::Stopped, PortState::Chroxy(9)), Some(9));
        assert_eq!(external_port(MenuState::Running, PortState::Chroxy(9)), None);
        assert_eq!(external_port(MenuState::Stopped, PortState::Foreign(9)), None);
        assert_eq!(external_port(MenuState::Stopped, PortState::Free), None);
    }

    #[test]
    fn refusal_messages_name_the_port_and_the_way_out() {
        assert!(refusal_message(UserAction::Start, PortState::Chroxy(7)).contains("Open Dashboard"));
        assert!(refusal_message(UserAction::Restart, PortState::Chroxy(7)).contains("service manager"));
        assert!(refusal_message(UserAction::Start, PortState::Foreign(7)).contains("another program"));
    }

    // --- automatic start (#8388) ------------------------------------------

    #[test]
    fn automatic_start_spawns_on_a_free_port() {
        // The ownership flag is irrelevant when nothing holds the port.
        for own in [false, true] {
            assert_eq!(launch_start_decision(PortState::Free, own), LaunchDecision::Spawn);
        }
    }

    #[test]
    fn automatic_start_adopts_a_chroxy_daemon_it_did_not_start() {
        assert_eq!(
            launch_start_decision(PortState::Chroxy(8765), false),
            LaunchDecision::Adopt(8765)
        );
    }

    #[test]
    fn automatic_start_refuses_a_foreign_holder_and_never_reclaims_it() {
        assert_eq!(
            launch_start_decision(PortState::Foreign(8765), false),
            LaunchDecision::Refuse(PortState::Foreign(8765))
        );
    }

    #[test]
    fn automatic_start_reclaims_only_a_holder_proven_to_be_its_own() {
        for held in [PortState::Chroxy(8765), PortState::Foreign(8765)] {
            assert_eq!(launch_start_decision(held, true), LaunchDecision::ReclaimOwnOrphan, "{:?}", held);
        }
    }

    #[test]
    fn only_proven_ownership_ever_reaches_the_reclaim() {
        // The kill is reachable from exactly one cell of the table.
        for held in [PortState::Free, PortState::Chroxy(1), PortState::Foreign(1)] {
            for own in [false, true] {
                let reclaims = launch_start_decision(held, own) == LaunchDecision::ReclaimOwnOrphan;
                assert_eq!(reclaims, own && held.is_occupied(), "{:?} own={}", held, own);
            }
        }
    }

    #[test]
    fn launch_refusal_names_the_port_and_the_way_out() {
        let m = launch_refusal_message(PortState::Foreign(7));
        assert!(m.contains('7') && m.contains("another program") && m.contains("config.json"), "{}", m);
    }

    // --- the service restart gap (#8890) ----------------------------------

    #[test]
    fn automatic_start_awaits_an_installed_service_on_a_free_port() {
        for own in [false, true] {
            assert_eq!(
                launch_start_decision_with_service(PortState::Free, own, true),
                LaunchDecision::AwaitService
            );
        }
    }

    #[test]
    fn automatic_start_decisions_without_a_service_are_this_table() {
        use LaunchDecision::*;
        use PortState::*;
        // (held, holder is own, expected): written out, not derived from the code under test.
        for (held, own, want) in [
            (Free, false, Spawn),
            (Free, true, Spawn),
            (Chroxy(1), false, Adopt(1)),
            (Chroxy(1), true, ReclaimOwnOrphan),
            (Foreign(1), false, Refuse(Foreign(1))),
            (Foreign(1), true, ReclaimOwnOrphan),
        ] {
            assert_eq!(launch_start_decision_with_service(held, own, false), want, "{:?} own={}", held, own);
            assert_eq!(launch_start_decision(held, own), want, "{:?} own={}", held, own);
        }
    }

    #[test]
    fn automatic_start_decisions_with_a_service_differ_only_on_a_free_port() {
        use LaunchDecision::*;
        use PortState::*;
        for (held, own, want) in [
            (Free, false, AwaitService),
            (Free, true, AwaitService),
            (Chroxy(1), false, Adopt(1)),
            (Chroxy(1), true, ReclaimOwnOrphan),
            (Foreign(1), false, Refuse(Foreign(1))),
            (Foreign(1), true, ReclaimOwnOrphan),
        ] {
            assert_eq!(launch_start_decision_with_service(held, own, true), want, "{:?} own={}", held, own);
        }
    }

    #[test]
    fn a_user_start_awaits_an_installed_service_on_a_free_port() {
        assert_eq!(
            user_start_decision_with_service(UserAction::Start, false, PortState::Free, true, true),
            UserStartDecision::AwaitService
        );
    }

    #[test]
    fn user_start_decisions_are_this_table() {
        use PortState::*;
        use UserStartDecision::*;
        // (app server active, held, service installed, expected), for a Restart:
        // a Start's difference (adopt a verified daemon, #9078) has its own table.
        for (active, held, service, want) in [
            (false, Free, false, Proceed),
            (false, Free, true, AwaitService),
            (false, Chroxy(1), false, Refuse(Chroxy(1))),
            (false, Chroxy(1), true, Refuse(Chroxy(1))),
            (false, Foreign(1), false, Refuse(Foreign(1))),
            (false, Foreign(1), true, Refuse(Foreign(1))),
            // The app's own server is active: its restart is the caller's to route.
            (true, Free, false, Proceed),
            (true, Free, true, Proceed),
            (true, Chroxy(1), false, Proceed),
            (true, Foreign(1), true, Proceed),
        ] {
            assert_eq!(
                user_start_decision_with_service(UserAction::Restart, active, held, service, true),
                want,
                "active={} {:?} service={}",
                active,
                held,
                service
            );
        }
    }

    #[test]
    fn a_guarded_user_start_awaits_the_service_and_never_proceeds() {
        let (mut awaited, mut proceeded) = (false, false);
        run_guarded_user_start_with_service(
            UserAction::Start,
            false,
            true,
            true,
            || PortState::Free,
            |_, _| panic!("a free port is not refused"),
            |_| panic!("a free port has nothing to adopt"),
            || awaited = true,
            || proceeded = true,
        );
        assert!(awaited && !proceeded);
    }

    #[test]
    fn a_guarded_user_start_without_a_service_proceeds_on_a_free_port() {
        let (mut awaited, mut proceeded) = (false, false);
        run_guarded_user_start_with_service(
            UserAction::Start,
            false,
            false,
            true,
            || PortState::Free,
            |_, _| panic!("a free port is not refused"),
            |_| panic!("a free port has nothing to adopt"),
            || awaited = true,
            || proceeded = true,
        );
        assert!(!awaited && proceeded);
    }

    #[test]
    fn poll_until_chroxy_returns_on_the_first_verified_daemon_and_sleeps_between_tries() {
        let seq = [PortState::Free, PortState::Foreign(9), PortState::Chroxy(9), PortState::Free];
        let (mut tries, mut sleeps) = (0, 0);
        let got = poll_until_chroxy(10, |i| { tries += 1; seq[i as usize] }, || sleeps += 1);
        assert_eq!(got, PortState::Chroxy(9));
        assert_eq!((tries, sleeps), (3, 2), "stops at the daemon, no sleep after it");
    }

    #[test]
    fn poll_until_chroxy_gives_up_with_the_last_state_and_no_trailing_sleep() {
        let (mut tries, mut sleeps) = (0, 0);
        let got = poll_until_chroxy(3, |_| { tries += 1; PortState::Foreign(9) }, || sleeps += 1);
        assert_eq!(got, PortState::Foreign(9));
        assert_eq!((tries, sleeps), (3, 2));
        assert_eq!(poll_until_chroxy(0, |_| panic!("no attempts"), || {}), PortState::Free);
    }

    /// A fake clock the probe and the sleep both advance.
    struct Clock(std::cell::Cell<std::time::Duration>);
    impl Clock {
        fn now(&self) -> std::time::Duration { self.0.get() }
        fn advance(&self, d: std::time::Duration) { self.0.set(self.0.get() + d) }
    }

    #[test]
    fn the_service_wait_stops_at_its_deadline_even_when_every_probe_stalls() {
        use std::time::Duration as D;
        // The review's case: a holder that accepts connections and never answers,
        // so every probe uses its whole timeout. 30 attempts x (2 s + 1 s) would be
        // ~89 s; a deadline keeps it to the budget.
        let clock = Clock(std::cell::Cell::new(D::ZERO));
        let mut probes = 0;
        let got = poll_until_chroxy_within(
            D::from_secs(30),
            D::from_secs(1),
            D::from_secs(2),
            || clock.now(),
            |_, t| {
                probes += 1;
                let timeout = t.stage();
                assert!(timeout <= D::from_secs(2), "a probe is capped");
                clock.advance(timeout); // stalls for everything it is given
                Ok(Some(PortState::Foreign(9)))
            },
            |d| clock.advance(d),
        );
        assert_eq!(got, Ok(PortState::Foreign(9)));
        assert!(clock.now() <= D::from_secs(30), "took {:?}", clock.now());
        assert!(probes >= 10 && probes < 30, "{}", probes);
    }

    #[test]
    fn the_service_wait_caps_the_last_probe_and_sleep_to_the_time_left() {
        use std::time::Duration as D;
        let clock = Clock(std::cell::Cell::new(D::ZERO));
        let mut timeouts = Vec::new();
        let _ = poll_until_chroxy_within(
            D::from_millis(2500),
            D::from_secs(1),
            D::from_secs(2),
            || clock.now(),
            |_, t| { let t = t.stage(); timeouts.push(t); clock.advance(t); Ok(Some(PortState::Free)) },
            |d| { assert!(d <= D::from_secs(1)); clock.advance(d) },
        );
        assert!(timeouts.iter().all(|t| *t <= D::from_secs(2)));
        assert!(clock.now() <= D::from_millis(2500), "{:?}", clock.now());
    }

    #[test]
    fn the_last_probe_is_told_only_the_time_that_is_left() {
        use std::time::Duration as D;
        // Cycles of 4 s + 1 s with a 28 s budget: the probe at t=25 may take 3 s,
        // not its 4 s cap. A probe that was not capped to the time left would end
        // at t=29, past the budget.
        let clock = Clock(std::cell::Cell::new(D::ZERO));
        let mut told = Vec::new();
        let _ = poll_until_chroxy_within(
            D::from_secs(28), D::from_secs(1), D::from_secs(4),
            || clock.now(),
            |_, t| { let t = t.stage(); told.push(t); clock.advance(t); Ok(Some(PortState::Foreign(1))) },
            |d| clock.advance(d),
        );
        assert_eq!(told.last(), Some(&D::from_secs(3)));
        assert!(clock.now() <= D::from_secs(28), "{:?}", clock.now());
    }

    #[test]
    fn the_service_wait_returns_the_moment_the_daemon_answers_and_probes_at_least_once() {
        use std::time::Duration as D;
        let clock = Clock(std::cell::Cell::new(D::ZERO));
        let mut n = 0;
        let got = poll_until_chroxy_within(
            D::from_secs(30), D::from_secs(1), D::from_secs(2),
            || clock.now(),
            |_, _| { n += 1; Ok(Some(if n == 3 { PortState::Chroxy(7) } else { PortState::Free })) },
            |d| clock.advance(d),
        );
        assert_eq!((got, n), (Ok(PortState::Chroxy(7)), 3));
        // A zero budget still probes once.
        let mut probes = 0;
        let _ = poll_until_chroxy_within(D::ZERO, D::from_secs(1), D::from_secs(2), || D::ZERO, |_, _| { probes += 1; Ok(Some(PortState::Free)) }, |_| {});
        assert_eq!(probes, 1);
    }

    #[test]
    fn waiting_for_the_service_adopts_a_daemon_and_otherwise_refuses_without_offering_a_spawn() {
        let inst = ServiceDetection::Installed;
        assert_eq!(service_wait_result(PortState::Chroxy(8765), &inst), Ok(8765));
        let free = service_wait_result(PortState::Free, &inst).unwrap_err();
        assert!(free.contains("chroxy service start") && free.contains("will not start a second server"), "{}", free);
        let foreign = service_wait_result(PortState::Foreign(8765), &inst).unwrap_err();
        assert!(foreign.contains("8765") && foreign.contains("config.json"), "{}", foreign);
    }

    #[test]
    fn the_wait_for_a_service_runs_only_when_one_is_installed() {
        let w = wait_for_installed_service(&ServiceDetection::Absent, || panic!("must not poll without a service"));
        assert_eq!(w, ServiceWait::NotInstalled);
    }

    // --- #8892: the whole probe fits in the wait's deadline -----------------

    /// The service-wait probe over `sources` and `probe`, as the poll calls it.
    fn wait_probe<'a>(
        port: u16,
        sources: &'a TokenSources,
        probe: impl Fn(u16, &dyn Fn() -> Duration, Option<&str>) -> Option<ProbeResult> + 'a,
    ) -> impl FnMut(u32, &ProbeTime) -> Result<Option<PortState>, CredentialTimedOut> + 'a {
        move |_, t| probe_within(port, t, sources, &probe).map(|read| read.map(|(state, _)| state))
    }

    /// Run the real-clock wait on its own thread, so a stage that blocks it fails
    /// the test after `budget` plus a margin instead of hanging the run.
    fn timed_wait(
        budget: Duration,
        cap: Duration,
        run: impl FnOnce(Duration, Duration) -> Result<PortState, CredentialTimedOut> + Send + 'static,
    ) -> (Result<PortState, CredentialTimedOut>, Duration) {
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let start = std::time::Instant::now();
            let got = run(budget, cap);
            let _ = tx.send((got, start.elapsed()));
        });
        rx.recv_timeout(budget + Duration::from_secs(5))
            .expect("the wait did not end: a stage blocked it past its deadline")
    }

    /// Slack for thread wake-ups on a loaded runner; far below what an unbounded
    /// stage overshoots by in these tests.
    const WAIT_TOLERANCE: Duration = Duration::from_millis(500);

    fn slow_old() -> Option<String> {
        thread::sleep(Duration::from_millis(150));
        Some("old".into())
    }
    fn slow_new() -> Option<String> {
        thread::sleep(Duration::from_millis(150));
        Some("new".into())
    }
    fn instant_token() -> Option<String> {
        Some("t".into())
    }
    fn never_returns() -> Option<String> {
        loop {
            thread::park();
        }
    }

    /// Stands in for the real network stages, which honour the timeout they are
    /// given: an HTTP request and then a TCP fallback that each use all of it,
    /// ending in a chroxy-shaped body whose proof failed, so a retry follows.
    fn stalls(port: u16, stage: &dyn Fn() -> Duration, _: Option<&str>) -> Option<ProbeResult> {
        for _ in 0..2 {
            thread::sleep(Some(stage()).filter(|t| !t.is_zero())?);
        }
        Some((PortState::Foreign(port), true))
    }

    #[test]
    fn every_stage_of_the_service_wait_probe_fits_in_the_deadline() {
        // A slow token read, a stalled HTTP request, a stalled TCP fallback, a
        // slow fresh-token read and a stalled retry: 150 + 400 + 400 + 150 + 400
        // + 400 ms in one probe, against a 1.2 s budget. Each stage may take only
        // what is left, so the wait still ends on time.
        let (got, took) = timed_wait(Duration::from_millis(1200), Duration::from_millis(400), |budget, cap| {
            let start = std::time::Instant::now();
            let sources = TokenSources { first: slow_old, fresh: slow_new };
            poll_until_chroxy_within(budget, Duration::from_millis(20), cap, || start.elapsed(), wait_probe(9, &sources, stalls), thread::sleep)
        });
        assert_eq!(got, Ok(PortState::Foreign(9)), "a retry cut short leaves the first reading standing");
        assert!(took < Duration::from_millis(1200) + WAIT_TOLERANCE, "the wait took {:?}", took);
    }

    #[test]
    fn a_credential_read_that_does_not_return_ends_the_wait_in_time_and_says_so() {
        let budget = Duration::from_millis(700);
        // The first token read never returns (a keychain prompt nobody answers).
        let (got, took) = timed_wait(budget, Duration::from_millis(200), |budget, cap| {
            let start = std::time::Instant::now();
            let sources = TokenSources { first: never_returns, fresh: instant_token };
            poll_until_chroxy_within(budget, Duration::from_millis(20), cap, || start.elapsed(), wait_probe(9, &sources, stalls), thread::sleep)
        });
        assert_eq!(got, Err(CredentialTimedOut));
        assert!(took < budget + WAIT_TOLERANCE, "the wait took {:?}", took);
        // The read is given the whole wait, not one network stage's cap: a prompt
        // the user answers within the window still succeeds.
        assert!(took + Duration::from_millis(50) >= budget, "gave up after only {:?}", took);

        // The fresh read for the retry never returns either. The probe's stalls
        // take 400 ms first; a longer budget keeps the read well above the cap.
        let budget = Duration::from_millis(1200);
        let (got, took) = timed_wait(budget, Duration::from_millis(200), |budget, cap| {
            let start = std::time::Instant::now();
            let sources = TokenSources { first: instant_token, fresh: never_returns };
            poll_until_chroxy_within(budget, Duration::from_millis(20), cap, || start.elapsed(), wait_probe(9, &sources, stalls), thread::sleep)
        });
        assert_eq!(got, Err(CredentialTimedOut));
        assert!(took < budget + WAIT_TOLERANCE, "the wait took {:?}", took);

        // A read that never returns but was started with less than a stage's cap
        // left was cut short by the deadline, not failed by the credential store:
        // the wait reports what it saw (here nothing), not a credential problem.
        let (got, took) = timed_wait(Duration::from_millis(60), Duration::from_millis(200), |budget, cap| {
            let start = std::time::Instant::now();
            let sources = TokenSources { first: never_returns, fresh: instant_token };
            poll_until_chroxy_within(budget, Duration::from_millis(20), cap, || start.elapsed(), wait_probe(9, &sources, stalls), thread::sleep)
        });
        assert_eq!(got, Ok(PortState::Free));
        assert!(took < Duration::from_millis(60) + WAIT_TOLERANCE, "the wait took {:?}", took);
        // The same for the fresh read: the first reading stands, with no retry.
        assert_eq!(
            probe_within(
                9,
                &ProbeTime::new(&|| Duration::from_millis(50), Duration::from_millis(200)),
                &TokenSources { first: instant_token, fresh: never_returns },
                |p, _, _| Some((PortState::Foreign(p), true)),
            ),
            Ok(Some((PortState::Foreign(9), None)))
        );

        // And the wait refuses with a message that names the credential store.
        match wait_for_installed_service(&ServiceDetection::Installed, || Err(CredentialTimedOut)) {
            ServiceWait::Refuse(None, msg) => {
                assert!(msg.contains("credential store") && msg.contains("did not start a second server"), "{}", msg)
            }
            other => panic!("{:?}", other),
        }
    }

    #[test]
    fn a_real_holder_that_never_answers_cannot_stretch_the_wait() {
        // Accepts every connection and never writes a byte: the HTTP request uses
        // its whole timeout each time, the last one up to the deadline.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            let mut held = Vec::new();
            for s in listener.incoming().flatten() {
                held.push(s);
            }
        });
        let budget = Duration::from_millis(1500);
        let (got, took) = timed_wait(budget, Duration::from_millis(600), move |budget, cap| {
            let start = std::time::Instant::now();
            let sources = TokenSources { first: instant_token, fresh: instant_token };
            poll_until_chroxy_within(budget, Duration::from_millis(50), cap, || start.elapsed(), wait_probe(port, &sources, probe_port_outcome_within), thread::sleep)
        });
        // The probe the deadline cut short does not turn the holder into "free".
        assert_eq!(got, Ok(PortState::Foreign(port)));
        assert!(took < budget + WAIT_TOLERANCE, "the wait took {:?}", took);
    }

    #[test]
    fn a_stage_with_no_time_left_reads_nothing_rather_than_a_free_port() {
        let port = serve_daemon(TOKEN, same_port);
        assert_eq!(probe_port_outcome_within(port, &|| Duration::ZERO, Some(TOKEN)), None);
        assert_eq!(probe_port_outcome_within(port, &|| T, Some(TOKEN)), Some((PortState::Chroxy(port), false)));
    }

    #[test]
    fn a_probe_cut_short_reads_nothing_and_a_retry_cut_short_keeps_the_first_reading() {
        let ok = || Ok::<_, CredentialTimedOut>(Some("old".to_string()));
        let new = || Ok(Some("new".to_string()));
        assert_eq!(probe_with_retry_within(9, ok, new, |_, _| None), Ok(None));
        let first_only = |p: u16, token: Option<&str>| (token == Some("old")).then_some((PortState::Foreign(p), true));
        assert_eq!(probe_with_retry_within(9, ok, new, first_only), Ok(Some((PortState::Foreign(9), None))));
        // A fresh read that times out ends the probe.
        assert_eq!(
            probe_with_retry_within(9, ok, || Err(CredentialTimedOut), |p, _| Some((PortState::Foreign(p), true))),
            Err(CredentialTimedOut)
        );
    }

    #[test]
    fn the_wait_for_a_service_adopts_or_refuses_and_never_starts() {
        assert_eq!(wait_for_installed_service(&ServiceDetection::Installed, || Ok(PortState::Chroxy(8765))), ServiceWait::Adopt(8765));
        for last in [PortState::Free, PortState::Foreign(8765)] {
            match wait_for_installed_service(&ServiceDetection::Indeterminate("/d".into()), || Ok(last)) {
                ServiceWait::Refuse(seen, msg) => assert!(seen == Some(last) && !msg.is_empty()),
                other => panic!("{:?}", other),
            }
        }
    }

    #[test]
    fn the_service_definition_is_found_where_service_js_writes_it() {
        use std::path::{Path, PathBuf};
        let home = Some(Path::new("/h"));
        let cfg = Some(Path::new("/c"));
        assert_eq!(
            service_definition_path(ServicePlatform::Macos, home, cfg),
            Some(PathBuf::from("/h/Library/LaunchAgents/com.chroxy.server.plist"))
        );
        assert_eq!(
            service_definition_path(ServicePlatform::Linux, home, cfg),
            Some(PathBuf::from("/h/.config/systemd/user/chroxy.service"))
        );
        assert_eq!(
            service_definition_path(ServicePlatform::Windows, home, cfg),
            Some(PathBuf::from("/c/service-wrapper.cmd"))
        );
        assert_eq!(service_definition_path(ServicePlatform::Other, home, cfg), None);
        assert_eq!(service_definition_path(ServicePlatform::Macos, None, cfg), None);
    }

    #[test]
    fn service_detection_is_three_state() {
        use std::path::{Path, PathBuf};
        use ServiceDetection::*;
        let home = Some(Path::new("/h"));
        let cfg = Some(Path::new("/c"));
        let plist = Path::new("/h/Library/LaunchAgents/com.chroxy.server.plist");
        let state = Path::new("/c/service.json");
        let det = |plat, h, c, f: &dyn Fn(&Path) -> bool| service_detection_with(plat, h, c, f);
        let mac = ServicePlatform::Macos;
        assert_eq!(det(mac, home, cfg, &|p| p == plist || p == state), Installed);
        // A definition without the record: debris of a failed install, or a
        // registered service whose record was lost. Cannot tell: blocks spawning.
        assert_eq!(det(mac, home, cfg, &|p| p == plist), Indeterminate(PathBuf::from(plist)));
        // The record without the definition: removed by hand, nothing to defer to.
        assert_eq!(det(mac, home, cfg, &|p| p == state), Absent);
        assert_eq!(det(mac, home, cfg, &|_| false), Absent);
        // Windows: the wrapper alone is Indeterminate, with the record Installed.
        let wrapper = Path::new("/c/service-wrapper.cmd");
        let win = ServicePlatform::Windows;
        assert_eq!(det(win, home, cfg, &|p| p == wrapper), Indeterminate(PathBuf::from(wrapper)));
        assert_eq!(det(win, home, cfg, &|p| p == wrapper || p == state), Installed);
        // Another platform's file does not count, and an unknown dir is Absent.
        assert_eq!(det(ServicePlatform::Linux, home, cfg, &|p| p == plist || p == state), Absent);
        assert_eq!(det(mac, None, cfg, &|_| true), Absent);
        // No config dir: the definition is found but no record can exist.
        assert_eq!(det(mac, home, None, &|p| p == plist), Indeterminate(PathBuf::from(plist)));
    }

    #[test]
    fn restart_plan_is_this_table() {
        use RestartPlan::*;
        use ServiceDetection::*;
        for (service, want) in [
            (Absent, RestartInPlace),
            (Installed, HandOffToService),
            (Indeterminate("/d".into()), HandOffToService),
        ] {
            assert_eq!(restart_plan(&service), want, "{:?}", service);
        }
    }

    #[test]
    fn only_an_absent_service_lets_the_app_spawn() {
        assert!(!ServiceDetection::Absent.blocks_spawn());
        assert!(ServiceDetection::Installed.blocks_spawn());
        assert!(ServiceDetection::Indeterminate("/d".into()).blocks_spawn());
    }

    #[test]
    fn an_indeterminate_refusal_names_the_definition_and_a_recovery_that_works() {
        let det = ServiceDetection::Indeterminate("/h/Library/LaunchAgents/com.chroxy.server.plist".into());
        let m = service_wait_refusal(PortState::Free, &det);
        assert!(m.contains("/h/Library/LaunchAgents/com.chroxy.server.plist"), "{}", m);
        assert!(m.contains("chroxy service start") && m.contains("delete "), "{}", m);
        // `chroxy service uninstall` refuses without service.json, so it is not the advice.
        assert!(m.contains("will refuse"), "{}", m);
        let installed = service_wait_refusal(PortState::Free, &ServiceDetection::Installed);
        assert!(installed.contains("chroxy service uninstall") && !installed.contains("will refuse"), "{}", installed);
    }

    #[test]
    fn a_second_operation_is_refused_while_the_first_runs() {
        let gate = OpGate::new();
        let (mut outer_ran, mut inner_ran, mut inner_busy) = (false, false, false);
        run_exclusive(
            &gate,
            || panic!("the first operation must get in"),
            || {
                outer_ran = true;
                run_exclusive(&gate, || inner_busy = true, || inner_ran = true);
            },
        );
        assert!(outer_ran && inner_busy && !inner_ran, "the second run must not start");
    }

    #[test]
    fn the_gate_reopens_after_the_operation_finishes() {
        let gate = OpGate::new();
        run_exclusive(&gate, || panic!("busy"), || {});
        let mut ran = false;
        run_exclusive(&gate, || panic!("must be free again"), || ran = true);
        assert!(ran);
    }

    #[test]
    fn the_gate_reopens_after_the_operation_panics() {
        let gate = OpGate::new();
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_exclusive(&gate, || {}, || panic!("boom"));
        }));
        assert!(r.is_err());
        assert!(gate.try_acquire().is_some(), "a panic must not wedge Start/Restart forever");
    }

    #[test]
    fn concurrent_threads_never_both_run() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::mpsc;
        let gate = std::sync::Arc::new(OpGate::new());
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let g = gate.clone();
        let first = thread::spawn(move || {
            run_exclusive(
                &g,
                || panic!("first must get in"),
                || {
                    entered_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                },
            );
        });
        entered_rx.recv().unwrap();
        let ran = AtomicU32::new(0);
        let busy = AtomicU32::new(0);
        run_exclusive(&gate, || { busy.fetch_add(1, Ordering::SeqCst); }, || { ran.fetch_add(1, Ordering::SeqCst); });
        release_tx.send(()).unwrap();
        first.join().unwrap();
        assert_eq!((ran.load(Ordering::SeqCst), busy.load(Ordering::SeqCst)), (0, 1));
    }

    // --- pick_then_act: no lock across a setter (#8393) -------------------

    #[test]
    fn pick_then_act_releases_the_lock_before_acting() {
        let m = std::sync::Mutex::new(7u32);
        let mut act_saw_free_lock = false;
        pick_then_act(&m, |v| *v + 1, |picked| {
            assert_eq!(picked, 8);
            act_saw_free_lock = m.try_lock().is_ok();
        });
        assert!(act_saw_free_lock, "the setter must run with the lock released");
    }

    #[test]
    fn pick_then_act_recovers_a_poisoned_lock() {
        let m = std::sync::Arc::new(std::sync::Mutex::new(1u32));
        let m2 = m.clone();
        let _ = thread::spawn(move || {
            let _g = m2.lock().unwrap();
            panic!("poison");
        })
        .join();
        let mut got = 0;
        pick_then_act(&m, |v| *v, |v| got = v);
        assert_eq!(got, 1);
    }

    // --- classify_probe with a proof -----------------------------------------

    #[test]
    fn a_chroxy_shaped_body_without_an_accepted_proof_is_foreign() {
        assert_eq!(
            classify_probe(9000, &HealthOutcome::Ok(GOOD.to_string()), |_| false),
            PortState::Foreign(9000)
        );
    }

    #[test]
    fn the_proof_is_checked_only_for_a_chroxy_shaped_body() {
        for outcome in [
            HealthOutcome::Ok("OK".to_string()),
            HealthOutcome::Ok(r#"{"status":"ok"}"#.to_string()),
            HealthOutcome::BadStatus(404),
            HealthOutcome::NoHttp { tcp_open: true },
            HealthOutcome::NoHttp { tcp_open: false },
        ] {
            classify_probe(9000, &outcome, |_| panic!("no proof to check for {:?}", outcome));
        }
    }

    // --- probes against real sockets -----------------------------------------

    const TOKEN: &str = "test-token";

    /// Answer each connection with `reply(request_line, listening_port)`.
    fn serve_with(reply: impl Fn(&str, u16) -> String + Send + 'static) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = request.lines().next().unwrap_or("").to_string();
                let _ = s.write_all(reply(&line, port).as_bytes());
            }
        });
        port
    }

    fn http_200(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
    }

    /// The nonce in `GET /health?challenge=<nonce> HTTP/1.1`.
    fn nonce_of(line: &str) -> Option<String> {
        let rest = line.split("challenge=").nth(1)?;
        Some(rest.split_whitespace().next()?.to_string())
    }

    /// A chroxy daemon holding `token` that proves with `claimed_port_of(port)`.
    fn serve_daemon(token: &'static str, claimed_port_of: fn(u16) -> u16) -> u16 {
        serve_with(move |line, port| {
            let proof = nonce_of(line)
                .map(|n| health_proof::compute_proof_hex(token, claimed_port_of(port), &n));
            let body = match proof {
                Some(p) => format!(r#"{{"status":"ok","mode":"cli","version":"0.11.4","proof":"{}"}}"#, p),
                None => GOOD.to_string(),
            };
            http_200(&body)
        })
    }

    fn same_port(p: u16) -> u16 {
        p
    }

    fn probe(port: u16, token: Option<&str>) -> PortState {
        probe_port_with_token(port, T, token)
    }

    const T: Duration = Duration::from_millis(400);

    #[test]
    fn a_daemon_that_answers_the_challenge_with_a_valid_proof_is_chroxy() {
        let port = serve_daemon(TOKEN, same_port);
        assert_eq!(probe(port, Some(TOKEN)), PortState::Chroxy(port));
    }

    // --- a rotated token: one retry with a freshly loaded token -----------

    /// A fake probe: chroxy for `good`, otherwise foreign with `proof_failed`.
    fn chroxy_only_for(good: &'static str, proof_failed: bool) -> impl Fn(u16, Duration, Option<&str>) -> ProbeResult {
        move |port, _, token| {
            if token == Some(good) {
                (PortState::Chroxy(port), false)
            } else {
                (PortState::Foreign(port), proof_failed)
            }
        }
    }

    #[test]
    fn a_proof_that_fails_with_the_cached_token_is_retried_once_with_a_fresh_one() {
        let (state, token) = probe_with_retry(9000, T, Some("old".into()), || Some("new".into()), chroxy_only_for("new", true));
        assert_eq!(state, PortState::Chroxy(9000));
        assert_eq!(token.as_deref(), Some("new"), "the token that proved is the one handed back");
    }

    #[test]
    fn a_proof_that_verifies_the_first_time_does_not_read_a_fresh_token() {
        let (state, token) = probe_with_retry(9000, T, Some("cur".into()), || panic!("read again"), chroxy_only_for("cur", true));
        assert_eq!((state, token.as_deref()), (PortState::Chroxy(9000), Some("cur")));
    }

    #[test]
    fn a_holder_that_is_not_chroxy_never_reads_the_credential_store() {
        // Foreign without a failed proof: not chroxy-shaped, or no proof field.
        let reads = std::cell::Cell::new(0);
        for _ in 0..3 {
            let (state, token) = probe_with_retry(
                9000,
                T,
                Some("cached".into()),
                || {
                    reads.set(reads.get() + 1);
                    Some("fresh".into())
                },
                chroxy_only_for("fresh", false),
            );
            assert_eq!((state, token), (PortState::Foreign(9000), None));
        }
        assert_eq!(reads.get(), 0, "a foreign holder triggers no fresh read");
    }

    #[test]
    fn a_rotated_token_triggers_exactly_one_fresh_read() {
        let reads = std::cell::Cell::new(0);
        let (state, token) = probe_with_retry(
            9000,
            T,
            Some("old".into()),
            || {
                reads.set(reads.get() + 1);
                Some("new".into())
            },
            chroxy_only_for("new", true),
        );
        assert_eq!((state, token.as_deref()), (PortState::Chroxy(9000), Some("new")));
        assert_eq!(reads.get(), 1);
    }

    #[test]
    fn no_retry_is_made_for_an_unchanged_missing_or_empty_fresh_token_or_a_free_port() {
        let calls = std::cell::Cell::new(0);
        let counting = |p: u16, _: Duration, _: Option<&str>| {
            calls.set(calls.get() + 1);
            (PortState::Foreign(p), true)
        };
        for fresh in [Some("same".to_string()), None, Some(String::new())] {
            calls.set(0);
            let (state, token) = probe_with_retry(9000, T, Some("same".into()), || fresh.clone(), counting);
            assert_eq!((state, token), (PortState::Foreign(9000), None));
            assert_eq!(calls.get(), 1, "{:?}", fresh);
        }
        let free = |_: u16, _: Duration, _: Option<&str>| (PortState::Free, false);
        assert_eq!(probe_with_retry(9000, T, None, || panic!("free port"), free).0, PortState::Free);
        let still_wrong = |p: u16, _: Duration, _: Option<&str>| (PortState::Foreign(p), true);
        assert_eq!(probe_with_retry(9000, T, Some("a".into()), || Some("b".into()), still_wrong).0, PortState::Foreign(9000));
    }

    #[test]
    fn a_daemon_whose_token_was_rotated_is_recognised_through_a_real_probe() {
        let port = serve_daemon("rotated-token", same_port);
        let (state, token) = probe_with_retry(
            port,
            T,
            Some("token-before-the-rotation".into()),
            || Some("rotated-token".into()),
            probe_port_outcome,
        );
        assert_eq!(state, PortState::Chroxy(port));
        assert_eq!(token.as_deref(), Some("rotated-token"));
        // A holder that cannot prove with either token stays foreign.
        let port = serve_daemon("a-third-token", same_port);
        let (state, token) = probe_with_retry(port, T, Some("x".into()), || Some("y".into()), probe_port_outcome);
        assert_eq!((state, token), (PortState::Foreign(port), None));
    }

    #[test]
    fn a_real_holder_that_is_not_chroxy_or_has_no_proof_reads_no_fresh_token() {
        let reads = std::cell::Cell::new(0);
        let fresh = || {
            reads.set(reads.get() + 1);
            Some("fresh".to_string())
        };
        // Not chroxy-shaped.
        let port = serve_with(|_, _| http_200("hello"));
        assert_eq!(probe_with_retry(port, T, Some("a".into()), fresh, probe_port_outcome).0, PortState::Foreign(port));
        // Chroxy-shaped with no proof field.
        let port = serve_with(|_, _| http_200(GOOD));
        assert_eq!(probe_with_retry(port, T, Some("a".into()), fresh, probe_port_outcome).0, PortState::Foreign(port));
        // A closed port and a refusal.
        let port = serve_with(|_, _| "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string());
        assert_eq!(probe_with_retry(port, T, Some("a".into()), fresh, probe_port_outcome).0, PortState::Foreign(port));
        assert_eq!(reads.get(), 0);
    }

    #[test]
    fn a_chroxy_shaped_body_with_a_proof_that_does_not_verify_is_reported_as_such() {
        let port = serve_daemon("someone-elses-token", same_port);
        assert_eq!(probe_port_outcome(port, T, Some(TOKEN)), (PortState::Foreign(port), true));
        let port = serve_with(|_, _| http_200(GOOD));
        assert_eq!(probe_port_outcome(port, T, Some(TOKEN)), (PortState::Foreign(port), false));
        let port = serve_daemon(TOKEN, same_port);
        assert_eq!(probe_port_outcome(port, T, Some(TOKEN)), (PortState::Chroxy(port), false));
    }

    // --- the real token sources -------------------------------------------

    #[test]
    fn probe_port_and_prove_daemon_read_the_real_token_sources() {
        // Both go through REAL_TOKEN_SOURCES, which must be the app's own readers.
        let first: fn() -> Option<String> = crate::config::proof_token;
        let fresh: fn() -> Option<String> = crate::config::fresh_token;
        assert_eq!(REAL_TOKEN_SOURCES.first as usize, first as usize);
        assert_eq!(REAL_TOKEN_SOURCES.fresh as usize, fresh as usize);
    }

    #[test]
    fn probe_effective_reads_the_first_token_once_and_the_fresh_one_only_on_a_failed_proof() {
        thread_local! {
            static FIRST: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
            static FRESH: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
        }
        fn first() -> Option<String> {
            FIRST.with(|c| c.set(c.get() + 1));
            Some("old".into())
        }
        fn fresh() -> Option<String> {
            FRESH.with(|c| c.set(c.get() + 1));
            Some("new".into())
        }
        let sources = TokenSources { first, fresh };
        let port = serve_daemon("new", same_port);
        let (state, token) = probe_effective(port, T, &sources, probe_port_outcome);
        assert_eq!((state, token.as_deref()), (PortState::Chroxy(port), Some("new")));
        assert_eq!((FIRST.with(|c| c.get()), FRESH.with(|c| c.get())), (1, 1));
        // A daemon that proves with the first token never reads the fresh one.
        let port = serve_daemon("old", same_port);
        FRESH.with(|c| c.set(0));
        let (state, _) = probe_effective(port, T, &sources, probe_port_outcome);
        assert_eq!(state, PortState::Chroxy(port));
        assert_eq!(FRESH.with(|c| c.get()), 0);
    }

    #[test]
    fn a_chroxy_shaped_holder_without_a_proof_is_foreign() {
        let port = serve_with(|_, _| http_200(GOOD));
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
    }

    #[test]
    fn a_proof_made_with_another_token_is_foreign() {
        let port = serve_daemon("someone-elses-token", same_port);
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
    }

    #[test]
    fn a_proof_bound_to_another_port_is_foreign() {
        let port = serve_daemon(TOKEN, |p| p.wrapping_add(1));
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
    }

    #[test]
    fn a_replayed_or_malformed_proof_is_foreign() {
        // A fixed proof does not answer a fresh nonce.
        let stale = health_proof::compute_proof_hex(TOKEN, 0, &"ab".repeat(32));
        let body = format!(r#"{{"status":"ok","mode":"cli","version":"0.11.4","proof":"{}"}}"#, stale);
        let port = serve_with(move |_, _| http_200(&body));
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
        let port = serve_with(|_, _| http_200(r#"{"status":"ok","mode":"cli","version":"0.11.4","proof":"zz"}"#));
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
        let port = serve_with(|_, _| http_200(r#"{"status":"ok","mode":"cli","version":"0.11.4","proof":7}"#));
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
    }

    #[test]
    fn without_a_token_a_daemon_cannot_be_proven() {
        let port = serve_daemon(TOKEN, same_port);
        assert_eq!(probe(port, None), PortState::Foreign(port));
        assert_eq!(probe(port, Some("")), PortState::Foreign(port));
    }

    #[test]
    fn every_probe_sends_a_fresh_challenge() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        let port = serve_with(move |line, _| {
            sink.lock().unwrap().push(nonce_of(line));
            http_200(GOOD)
        });
        probe(port, Some(TOKEN));
        probe(port, Some(TOKEN));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        let (a, b) = (seen[0].clone().expect("challenge sent"), seen[1].clone().expect("challenge sent"));
        assert!(health_proof::is_valid_nonce(&a) && health_proof::is_valid_nonce(&b));
        assert_ne!(a, b, "a nonce is never reused");
    }

    #[test]
    fn a_redirect_is_not_followed() {
        let hits = std::sync::Arc::new(std::sync::Mutex::new(0u32));
        let counter = hits.clone();
        let target = serve_with(move |_, _| {
            *counter.lock().unwrap() += 1;
            http_200(GOOD)
        });
        let location = format!("http://127.0.0.1:{}/health", target);
        let port = serve_with(move |_, _| {
            format!("HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", location)
        });
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
        assert_eq!(*hits.lock().unwrap(), 0, "the redirect target was never asked");
    }

    #[test]
    fn probe_treats_a_200_that_is_not_chroxy_as_foreign() {
        let port = serve_with(|_, _| http_200("hello"));
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
    }

    #[test]
    fn probe_treats_a_404_as_foreign() {
        let port = serve_with(|_, _| "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string());
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
    }

    #[test]
    fn probe_treats_a_listener_that_never_answers_as_foreign() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // Accept into the backlog and say nothing: HTTP times out, TCP connects.
        assert_eq!(probe(port, Some(TOKEN)), PortState::Foreign(port));
        drop(listener);
    }

    #[test]
    fn probe_reports_a_closed_port_as_free() {
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        assert_eq!(probe(port, Some(TOKEN)), PortState::Free);
    }

    // --- one port resolver (#9077) ----------------------------------------

    #[test]
    fn the_app_port_is_the_configured_one_when_the_app_has_no_server_of_its_own() {
        // Client mode: ServerManager's port is still the unset 0 (it loads config
        // only in start()), so the configured port must win.
        assert_eq!(app_daemon_port(false, 0, || 8765), 8765);
        assert_eq!(app_daemon_port(false, 9999, || 8765), 8765, "a stale own port is not read");
    }

    #[test]
    fn the_app_port_is_its_own_while_its_server_is_active_and_config_is_not_read() {
        assert_eq!(app_daemon_port(true, 9001, || panic!("config must not be read")), 9001);
    }

    // --- the watcher hands the window to a verified daemon (#9078) --------

    use std::cell::{Cell, RefCell};

    fn view(awaiting: bool, on_app_page: bool, first_run: bool) -> WindowView {
        WindowView { awaiting, on_app_page, first_run, user_attempts: 0 }
    }

    #[test]
    fn the_watch_decision_needs_every_condition() {
        let chroxy = PortState::Chroxy(8765);
        assert_eq!(watch_handoff(view(true, true, false), chroxy, 0), Some(8765));
        assert_eq!(watch_handoff(view(false, true, false), chroxy, 0), None, "no error shown: a start or the launch adopt may be running");
        assert_eq!(watch_handoff(view(true, false, false), chroxy, 0), None, "already on a dashboard");
        assert_eq!(watch_handoff(view(true, true, true), chroxy, 0), None, "the setup wizard is on that page");
        for held in [PortState::Free, PortState::Foreign(8765)] {
            assert_eq!(watch_handoff(view(true, true, false), held, 0), None, "{:?}", held);
        }
        assert_eq!(watch_handoff(view(true, true, false), chroxy, WATCH_HANDOFF_REFUSAL_CAP - 1), Some(8765));
        assert_eq!(watch_handoff(view(true, true, false), chroxy, WATCH_HANDOFF_REFUSAL_CAP), None);
    }

    /// Drives `watch_step` over a scripted sequence of probes, with a window that
    /// leaves the app page once a handoff succeeds. Records every handoff.
    struct Rig {
        probes: RefCell<std::collections::VecDeque<PortState>>,
        folded: Cell<PortState>,
        pending: Cell<bool>,
        window: Cell<WindowView>,
        handoff_ok: Cell<bool>,
        handoffs: RefCell<Vec<u16>>,
        refusals: Cell<u32>,
        seen: Cell<u64>,
        owned_calls: Cell<u32>,
    }

    impl Rig {
        fn new(probes: Vec<PortState>, window: WindowView) -> Self {
            Self {
                probes: RefCell::new(probes.into()),
                folded: Cell::new(PortState::Free),
                pending: Cell::new(false),
                window: Cell::new(window),
                handoff_ok: Cell::new(true),
                handoffs: RefCell::new(Vec::new()),
                refusals: Cell::new(0),
                seen: Cell::new(0),
                owned_calls: Cell::new(0),
            }
        }

        fn tick(&self, owned: bool) {
            let mut state = WatchState { refusals: self.refusals.get(), seen_user_attempts: self.seen.get() };
            watch_step(
                owned,
                || self.owned_calls.set(self.owned_calls.get() + 1),
                || self.probes.borrow_mut().pop_front().expect("probed more often than scripted"),
                |observed| {
                    // The tray's real fold: two observations to leave Chroxy.
                    let (next, pending) = next_external(self.folded.get(), observed, self.pending.get());
                    self.folded.set(next);
                    self.pending.set(pending);
                    next
                },
                || self.window.get(),
                |port| {
                    self.handoffs.borrow_mut().push(port);
                    if self.handoff_ok.get() {
                        self.window.set(WindowView { awaiting: false, on_app_page: false, ..self.window.get() });
                    }
                    self.handoff_ok.get()
                },
                &mut state,
            );
            self.refusals.set(state.refusals);
            self.seen.set(state.seen_user_attempts);
        }
    }

    #[test]
    fn the_login_race_reaches_the_dashboard_without_a_click() {
        // The launch adopt gave up before the daemon listened, so the window shows
        // the error page. Free, Free, Free, then the daemon is up and proves itself.
        use PortState::*;
        let rig = Rig::new(vec![Free, Free, Free, Chroxy(8765), Chroxy(8765), Chroxy(8765)], view(true, true, false));
        for _ in 0..3 {
            rig.tick(false);
        }
        assert!(rig.handoffs.borrow().is_empty());
        rig.tick(false); // first Chroxy observation: folds straight in from Free
        assert_eq!(*rig.handoffs.borrow(), vec![8765], "handed off exactly once");
        rig.tick(false);
        rig.tick(false);
        assert_eq!(*rig.handoffs.borrow(), vec![8765], "not again once the window is on the dashboard");
    }

    #[test]
    fn the_watcher_hands_off_only_through_the_decision() {
        use PortState::*;
        for (name, owned, window, probe) in [
            ("launch adopt still running", false, view(false, true, false), Chroxy(1)),
            ("already on a dashboard", false, view(true, false, false), Chroxy(1)),
            ("first run", false, view(true, true, true), Chroxy(1)),
            ("the app's own server", true, view(true, true, false), Chroxy(1)),
            ("something else holds the port", false, view(true, true, false), Foreign(1)),
            ("nothing listening", false, view(true, true, false), Free),
        ] {
            let rig = Rig::new(vec![probe, probe, probe], window);
            for _ in 0..3 {
                rig.tick(owned);
            }
            assert!(rig.handoffs.borrow().is_empty(), "{}", name);
        }
    }

    #[test]
    fn an_owned_server_probes_nothing_and_reports_the_port_as_its_own() {
        let rig = Rig::new(vec![], view(true, true, false));
        rig.tick(true);
        assert_eq!(rig.owned_calls.get(), 1);
    }

    #[test]
    fn a_handoff_refused_three_times_stops_until_the_state_leaves_chroxy() {
        use PortState::*;
        let probes = vec![Chroxy(8765); 6];
        let rig = Rig::new(probes, view(true, true, false));
        rig.handoff_ok.set(false);
        for _ in 0..6 {
            rig.tick(false);
        }
        assert_eq!(rig.handoffs.borrow().len(), WATCH_HANDOFF_REFUSAL_CAP as usize, "capped");

        // The daemon goes away (two observations to leave Chroxy), then returns:
        // the count starts over.
        rig.probes.borrow_mut().extend([Free, Free, Chroxy(8765)]);
        rig.tick(false);
        rig.tick(false);
        assert_eq!(rig.refusals.get(), 0, "leaving Chroxy resets the count");
        rig.handoff_ok.set(true);
        rig.tick(false);
        assert_eq!(rig.handoffs.borrow().len(), WATCH_HANDOFF_REFUSAL_CAP as usize + 1);
    }

    // --- Start adopts a verified daemon (#9078) ---------------------------

    #[test]
    fn a_user_start_adopts_a_verified_daemon_and_a_restart_does_not() {
        use PortState::*;
        use UserAction::*;
        use UserStartDecision::*;
        // (action, app server active, held, service installed, expected)
        for (action, active, held, service, want) in [
            (Start, false, Chroxy(1), false, Adopt(1)),
            (Start, false, Chroxy(1), true, Adopt(1)),
            (Restart, false, Chroxy(1), false, Refuse(Chroxy(1))),
            (Restart, false, Chroxy(1), true, Refuse(Chroxy(1))),
            (Start, false, Foreign(1), false, Refuse(Foreign(1))),
            (Start, false, Foreign(1), true, Refuse(Foreign(1))),
            (Restart, false, Foreign(1), false, Refuse(Foreign(1))),
            (Start, false, Free, true, AwaitService),
            (Restart, false, Free, true, AwaitService),
            (Start, false, Free, false, Proceed),
            // The app's own server is active: the action is the caller's to route.
            (Start, true, Chroxy(1), false, Proceed),
            (Restart, true, Chroxy(1), true, Proceed),
            (Start, true, Foreign(1), true, Proceed),
            (Start, true, Free, true, Proceed),
        ] {
            assert_eq!(
                user_start_decision_with_service(action, active, held, service, true),
                want,
                "{:?} active={} {:?} service={}",
                action, active, held, service
            );
        }
    }

    #[test]
    fn a_guarded_start_adopts_instead_of_refusing_or_spawning() {
        let (mut adopted, mut refused, mut awaited, mut proceeded) = (None, false, false, false);
        run_guarded_user_start_with_service(
            UserAction::Start,
            false,
            false,
            true,
            || PortState::Chroxy(8765),
            |_, _| refused = true,
            |p| adopted = Some(p),
            || awaited = true,
            || proceeded = true,
        );
        assert_eq!(adopted, Some(8765));
        assert!(!refused && !awaited && !proceeded);
    }

    #[test]
    fn a_start_from_a_caller_that_may_not_have_the_window_handed_over_does_not_adopt() {
        use PortState::*;
        use UserAction::*;
        use UserStartDecision::*;
        // (action, app server active, held, service installed, expected), adopt_allowed = false
        for (action, active, held, service, want) in [
            (Start, false, Chroxy(1), false, Refuse(Chroxy(1))),
            (Start, false, Chroxy(1), true, Refuse(Chroxy(1))),
            (Start, false, Foreign(1), false, Refuse(Foreign(1))),
            (Start, false, Free, true, AwaitService),
            (Start, false, Free, false, Proceed),
            (Start, true, Chroxy(1), false, Proceed),
        ] {
            assert_eq!(
                user_start_decision_with_service(action, active, held, service, false),
                want,
                "{:?} active={} {:?} service={}",
                action, active, held, service
            );
        }
    }

    #[test]
    fn a_disallowed_adopt_is_refused_with_the_already_serving_message() {
        let mut refused = None;
        run_guarded_user_start_with_service(
            UserAction::Start,
            false,
            false,
            false,
            || PortState::Chroxy(8765),
            |h, m| refused = Some((h, m)),
            |_| panic!("a disallowed caller must not adopt"),
            || panic!("a held port does not await a service"),
            || panic!("a held port does not start a server"),
        );
        let (held, msg) = refused.expect("must refuse");
        assert_eq!(held, PortState::Chroxy(8765));
        assert!(msg.contains("already serves port 8765"), "{}", msg);
    }

    #[test]
    fn the_refusal_count_belongs_to_one_waiting_episode() {
        use PortState::*;
        let rig = Rig::new(vec![Chroxy(8765); 8], view(true, true, false));
        rig.handoff_ok.set(false);
        for _ in 0..4 {
            rig.tick(false);
        }
        assert_eq!(rig.handoffs.borrow().len(), WATCH_HANDOFF_REFUSAL_CAP as usize, "capped");
        // A manual Connect or Retry took over for one tick, then the page waits again.
        rig.window.set(view(false, true, false));
        rig.tick(false);
        assert_eq!(rig.refusals.get(), 0);
        rig.window.set(view(true, true, false));
        rig.tick(false);
        assert_eq!(rig.handoffs.borrow().len(), WATCH_HANDOFF_REFUSAL_CAP as usize + 1, "asks again");
    }

    #[test]
    fn a_user_attempt_between_two_samples_resets_the_refusal_count() {
        use PortState::*;
        let rig = Rig::new(vec![Chroxy(8765); 8], view(true, true, false));
        rig.handoff_ok.set(false);
        for _ in 0..4 {
            rig.tick(false);
        }
        assert_eq!(rig.handoffs.borrow().len(), WATCH_HANDOFF_REFUSAL_CAP as usize, "capped");
        // A Connect began and failed between two ticks: the page is waiting on every
        // sampled tick, but a user attempt ran.
        rig.window.set(WindowView { user_attempts: 1, ..rig.window.get() });
        rig.tick(false);
        assert_eq!(rig.handoffs.borrow().len(), WATCH_HANDOFF_REFUSAL_CAP as usize + 1, "asks again");
    }
}
