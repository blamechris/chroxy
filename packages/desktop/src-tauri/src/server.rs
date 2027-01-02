use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::config::{self, ChroxyConfig};
use crate::launch_env::{self, EnvAction};
use crate::lock_or_recover;
use crate::node;
use crate::owned_server;
use crate::runtime_probe::{self, RealRuntimeProbe, RuntimeProbe};
use crate::tray_state::{self, LaunchDecision, PortState};

/// Pure filter: given an iterator of (pid, full_command_line) pairs, return
/// the pids whose command line matches a `cloudflared tunnel --url
/// http://{localhost|127.0.0.1}:{port}` invocation. (Cloudflare tunnels
/// always point at the local server over plain HTTP — there's no https
/// variant on this code path.)
///
/// Exposed for unit testing — the impl inside `kill_orphan_cloudflared`
/// delegates here so the filter logic can be exercised against synthetic
/// process listings without spawning anything.
///
/// The port check is word-boundary aware: port 876 must NOT match 8765
/// even though "876" is a substring. We require the literal `:{port}`
/// to be followed by either a non-digit, a path separator, or end of
/// token.
///
/// Binary detection is cross-platform: the basename is taken by
/// splitting on both `/` and `\`, surrounding quotes are trimmed, the
/// match is case-insensitive, and a trailing `.exe` suffix is stripped
/// so Windows command lines like `"C:\\Program Files\\cloudflared\\cloudflared.exe"`
/// match the same `cloudflared` token as their Unix counterparts.
pub(crate) fn cloudflared_pids_to_kill(procs: &[(u32, String)], port: u16) -> Vec<u32> {
    let needles = [
        format!("http://localhost:{}", port),
        format!("http://127.0.0.1:{}", port),
    ];
    let mut out = Vec::new();
    for (pid, cmd) in procs {
        // Require the cloudflared binary name as a whole word. We match
        // on bare "cloudflared", Unix full paths ("/opt/homebrew/bin/cloudflared"),
        // and Windows invocations ("C:\\Program Files\\cloudflared\\cloudflared.exe"
        // with or without surrounding quotes).
        let has_cloudflared_binary = cmd.split_whitespace().any(|tok| {
            // Strip surrounding single/double quotes.
            let trimmed = tok
                .trim_matches(|c: char| c == '"' || c == '\'');
            // Take basename across both Unix (/) and Windows (\) separators.
            let base = trimmed
                .rsplit(|c: char| c == '/' || c == '\\')
                .next()
                .unwrap_or(trimmed);
            // Drop a case-insensitive ".exe" suffix before the compare so
            // bare "cloudflared" and "CLOUDFLARED.EXE" both match. Compare
            // the last 4 bytes directly to avoid panicking when `base` is
            // longer than 4 bytes but its length minus 4 lands inside a
            // multi-byte UTF-8 character (e.g. a process whose command
            // line contains non-ASCII glyphs).
            let bytes = base.as_bytes();
            let without_exe = if bytes.len() >= 4
                && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".exe")
            {
                // Last 4 bytes are ASCII (.exe), so the char boundary
                // guarantee holds and `&base[..base.len() - 4]` is safe.
                &base[..base.len() - 4]
            } else {
                base
            };
            without_exe.eq_ignore_ascii_case("cloudflared")
        });
        if !has_cloudflared_binary {
            continue;
        }

        let mut matched = false;
        for needle in &needles {
            if let Some(idx) = cmd.find(needle.as_str()) {
                // Ensure the port isn't a prefix of a longer port (e.g. 876 vs 8765).
                let tail = &cmd[idx + needle.len()..];
                let next = tail.chars().next();
                let port_terminated = match next {
                    None => true,
                    Some(c) => !c.is_ascii_digit(),
                };
                if port_terminated {
                    matched = true;
                    break;
                }
            }
        }
        if matched {
            out.push(*pid);
        }
    }
    out
}

/// Parse one line of `ps -eo pid=,command=` output into (pid, full_command).
/// Returns `None` for malformed lines.
#[cfg(any(unix, test))]
fn parse_ps_line(line: &str) -> Option<(u32, String)> {
    let trimmed = line.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    // pid is the first whitespace-delimited token; command is the rest.
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let pid_str = parts.next()?;
    let cmd = parts.next()?.trim_start().to_string();
    let pid: u32 = pid_str.parse().ok()?;
    Some((pid, cmd))
}

/// Parse one line of `ps -eo pid=,pgid=,command=` output into
/// (pid, process_group_id, full_command). Returns `None` for malformed lines.
/// Separate from [`parse_ps_line`] so the by-port reap's format is untouched (#8893).
#[cfg(any(unix, test))]
fn parse_ps_pgid_line(line: &str) -> Option<(u32, u32, String)> {
    // `ps` pads its numeric columns, so trim between fields rather than split once.
    let (pid_str, rest) = line.trim_start().split_once(char::is_whitespace)?;
    let (pgid_str, cmd) = rest.trim_start().split_once(char::is_whitespace)?;
    let cmd = cmd.trim_start();
    if cmd.is_empty() {
        return None;
    }
    Some((pid_str.parse().ok()?, pgid_str.parse().ok()?, cmd.to_string()))
}

/// The cloudflared processes on `port` that the app can PROVE its own server
/// started (#8893). `procs` is `(pid, owner_id, command)` where `owner_id` is
/// the process group (Unix) or the parent pid (Windows) of that process;
/// `owner_id` is the identity the app holds for its own crashed server.
///
/// A candidate must pass the same command-line filter as the by-port reap
/// ([`cloudflared_pids_to_kill`]) AND carry the app's identity, so a tunnel on
/// the same port that a service started (a different group / parent) is never
/// returned. An `owner_id` of 0 or 1 is refused outright: it names no real
/// server (0 is "unset", 1 is init/launchd, whose group the service would
/// share), so matching on it could reap the service's tunnel.
#[cfg(any(unix, windows, test))]
pub(crate) fn own_cloudflared_pids(
    procs: &[(u32, u32, String)],
    port: u16,
    owner_id: u32,
) -> Vec<u32> {
    if owner_id <= 1 {
        return Vec::new();
    }
    let ours: Vec<(u32, String)> = procs
        .iter()
        .filter(|(_, owner, _)| *owner == owner_id)
        .map(|(pid, _, cmd)| (*pid, cmd.clone()))
        .collect();
    cloudflared_pids_to_kill(&ours, port)
}

/// PowerShell that lists the children of `server_pid` as
/// `ProcessId,ParentProcessId,CommandLine` JSON, but only when no process with
/// that pid is alive. Windows does not reparent, so an orphaned cloudflared keeps naming
/// the dead server as its parent; a live process at that pid is a reused pid
/// (possibly the service) and must yield nothing (#8893). Pure for testing.
#[cfg(any(windows, test))]
fn orphaned_children_script(server_pid: u32) -> String {
    format!(
        "if (Get-CimInstance Win32_Process -Filter 'ProcessId={pid}') {{ }} else {{ Get-CimInstance Win32_Process -Filter 'ParentProcessId={pid}' | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress }}",
        pid = server_pid
    )
}

/// Parse `wmic process get ProcessId,CommandLine /format:csv` stdout into
/// (pid, full_command) pairs. Pure: exposed for unit testing.
///
/// CSV format is `Node,CommandLine,ProcessId` — skips header + empty lines,
/// splits on the rightmost comma so commas inside command lines don't
/// break parsing.
#[cfg(any(windows, test))]
pub(crate) fn parse_wmic_csv(stdout: &str) -> Vec<(u32, String)> {
    let mut procs: Vec<(u32, String)> = Vec::new();
    for line in stdout.lines().skip(1) {
        let parts: Vec<&str> = line.rsplitn(2, ',').collect();
        if parts.len() != 2 {
            continue;
        }
        let pid = match parts[0].trim().parse::<u32>() {
            Ok(p) => p,
            Err(_) => continue,
        };
        let rest = parts[1];
        // Drop the leading "Node," segment to get just CommandLine.
        let cmd = rest.splitn(2, ',').nth(1).unwrap_or("").to_string();
        procs.push((pid, cmd));
    }
    procs
}

/// Parse `Get-CimInstance Win32_Process | ConvertTo-Json` stdout into
/// (pid, full_command) pairs. Pure: exposed for unit testing.
///
/// PowerShell `ConvertTo-Json` emits a JSON object when there's a single
/// result and a JSON array when there are multiple. Both shapes are
/// handled. Each element has `ProcessId` (number) and `CommandLine`
/// (string or null). Entries with null/missing CommandLine are skipped —
/// they can't match the cloudflared filter anyway.
#[cfg(any(windows, test))]
pub(crate) fn parse_powershell_json(stdout: &str) -> Vec<(u32, String)> {
    parse_powershell_rows(stdout)
        .into_iter()
        .map(|(pid, _, cmd)| (pid, cmd))
        .collect()
}

/// Like [`parse_powershell_json`], but keeps each row's `ParentProcessId`, as
/// (pid, parent_pid, full_command). A row without a parent pid is skipped: it
/// cannot prove whose child it is (#8893).
#[cfg(any(windows, test))]
fn parse_powershell_children_json(stdout: &str) -> Vec<(u32, u32, String)> {
    parse_powershell_rows(stdout)
        .into_iter()
        .filter_map(|(pid, parent, cmd)| Some((pid, parent?, cmd)))
        .collect()
}

/// The shared reader behind the two PowerShell parsers: (pid, parent pid if
/// present, command line), skipping rows with no pid or no command line.
#[cfg(any(windows, test))]
fn parse_powershell_rows(stdout: &str) -> Vec<(u32, Option<u32>, String)> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return Vec::new();
    };
    // Normalize single-object output to an array of one.
    let items: Vec<&serde_json::Value> = match &value {
        serde_json::Value::Array(arr) => arr.iter().collect(),
        obj @ serde_json::Value::Object(_) => vec![obj],
        _ => return Vec::new(),
    };
    let mut out = Vec::new();
    for item in items {
        let Some(pid) = item.get("ProcessId").and_then(|v| v.as_u64()) else {
            continue;
        };
        let Some(cmd) = item.get("CommandLine").and_then(|v| v.as_str()) else {
            continue;
        };
        if cmd.is_empty() {
            continue;
        }
        let parent = item
            .get("ParentProcessId")
            .and_then(|v| v.as_u64())
            .map(|p| p as u32);
        out.push((pid as u32, parent, cmd.to_string()));
    }
    out
}

/// Build an enriched PATH string for the spawned server child process.
///
/// macOS GUI apps (including launchd-launched apps like Tauri tray binaries)
/// inherit a minimal PATH — typically `/usr/bin:/bin:/usr/sbin:/sbin` — that
/// omits Homebrew, nvm, pipx, npm-global, and other user install locations.
/// Without enrichment, any subprocess the server spawns (claude binary, git,
/// cloudflared, hook scripts, MCP servers) will silently fail to resolve
/// common tools.
///
/// This is a pure function so it can be unit-tested without touching the real
/// environment or filesystem. The caller is responsible for supplying
/// `base_path` (usually from `std::env::var("PATH")`) and `home_dir` (usually
/// from `dirs::home_dir()`).
///
/// Semantics:
/// - `node_bin` is always prepended first so the bundled Node is preferred.
/// - Common system bins (`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`,
///   `/bin`) are prepended next on Unix.
/// - User install dirs (`~/.local/bin`, `~/.npm-global/bin`,
///   `~/.claude/local/node_modules/.bin`) are prepended when `home_dir` is
///   `Some`. They are NOT filesystem-checked — the goal is defense-in-depth,
///   and a non-existent dir on PATH is harmless.
/// - Directories already present in `base_path` are skipped to avoid
///   duplicates. The check splits `base_path` on `path_sep` and compares
///   elements exactly, so paths like `/sbin` do not accidentally suppress
///   `/bin`.
/// - `base_path` is appended verbatim at the end.
///
/// On Windows, only `node_bin` and `base_path` are joined — the user install
/// dirs and Unix-specific system bins do not apply.
pub(crate) fn build_enriched_path(
    base_path: &str,
    node_bin: &str,
    home_dir: Option<&std::path::Path>,
    path_sep: &str,
) -> String {
    let mut dirs: Vec<String> = Vec::new();

    // Bundled Node directory — always first so it wins over any system node.
    if !node_bin.is_empty() {
        dirs.push(node_bin.to_string());
    }

    // System bins (Unix). We leave Windows PATH handling to the OS default
    // because `%PATH%` semantics and typical install locations differ.
    #[cfg(unix)]
    {
        let base_entries: Vec<&str> = base_path.split(path_sep).collect();
        let already_present = |candidate: &str| base_entries.iter().any(|e| *e == candidate);

        for dir in &[
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
        ] {
            if !already_present(dir) && !dirs.iter().any(|d| d == dir) {
                dirs.push((*dir).to_string());
            }
        }

        // User install dirs — only when we know $HOME.
        if let Some(home) = home_dir {
            for rel in &[
                ".local/bin",
                ".npm-global/bin",
                ".claude/local/node_modules/.bin",
            ] {
                let candidate = home.join(rel).display().to_string();
                if !already_present(&candidate) && !dirs.iter().any(|d| d == &candidate) {
                    dirs.push(candidate);
                }
            }
        }
    }

    // Silence unused-param warning on Windows builds (user install dirs are
    // Unix-only, so home_dir is not referenced above on Windows).
    #[cfg(windows)]
    let _ = home_dir;

    if dirs.is_empty() {
        return base_path.to_string();
    }
    if base_path.is_empty() {
        return dirs.join(path_sep);
    }
    format!("{}{}{}", dirs.join(path_sep), path_sep, base_path)
}

/// How long after its start a child's port error still counts as a failed start.
const STARTUP_WINDOW: Duration = Duration::from_secs(60);

/// An owned child's exit. Data-folder refusals take precedence over readiness.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupExit {
    PortInUse,
    StateLocked,
    StateUnsupported,
    StateLockError,
    Other,
}

impl StartupExit {
    /// `starting`: the log's port error is the child's own. Later, a session's text can contain it.
    fn classify(logs: &[String], code: Option<i32>, starting: bool) -> Self {
        match code {
            Some(75) => Self::StateLocked,
            Some(78) => Self::StateUnsupported,
            Some(74) => Self::StateLockError,
            _ if starting && logs.iter().any(|l| l.contains("EADDRINUSE")) => Self::PortInUse,
            _ => Self::Other,
        }
    }

    #[cfg(test)]
    fn message(self, port: u16, code: Option<i32>) -> String {
        self.message_for_child(port, code, false)
    }

    fn message_for_child(self, port: u16, code: Option<i32>, ready: bool) -> String {
        let stopped = if ready { "Server stopped" } else { "Server exited during startup" };
        match self {
            Self::StateLocked => "Another Chroxy server is already using this data folder. Quit it, then click Start Server.".into(),
            Self::StateUnsupported => "Chroxy can't lock its data folder on this system, so it did not start. The server log has the reason.".into(),
            Self::StateLockError => "Chroxy couldn't open the lock file in its data folder. Check the folder's permissions and free space.".into(),
            Self::PortInUse => format!("Port {port} is in use — another chroxy server may already be running on port {port}. Quit it or change the app's port, then retry."),
            Self::Other => match code {
                Some(code) => format!("{stopped} (exit code {code}). See logs below."),
                None => format!("{stopped} (terminated by signal). See logs below."),
            },
        }
    }

    fn blocks_restart(self) -> bool {
        matches!(self, Self::StateLocked | Self::StateUnsupported | Self::StateLockError)
    }
}

#[cfg(test)]
fn classify_startup_exit(logs: &[String], port: u16, code: Option<i32>) -> String {
    StartupExit::classify(logs, code, true).message(port, code)
}

/// Current state of the server process.
#[derive(Debug, Clone, PartialEq)]
pub enum ServerStatus {
    Stopped,
    Starting,
    Running,
    Restarting,
    Error(String),
}

impl ServerStatus {
    pub fn label(&self) -> &str {
        match self {
            ServerStatus::Stopped => "Stopped",
            ServerStatus::Starting => "Starting...",
            ServerStatus::Running => "Running",
            ServerStatus::Restarting => "Restarting...",
            ServerStatus::Error(_) => "Error",
        }
    }
}

/// Who asked for a start. It is an ARGUMENT of [`ServerManager::start`],
/// [`ServerManager::restart`] and [`ServerManager::try_auto_restart`], never
/// remembered state: a missing origin is a compile error, and one click cannot
/// change what a later automatic start does (#8393).
///
/// Neither origin ever stops a process the app cannot prove it started (#8388).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartOrigin {
    /// Nobody is watching: launch-time auto-start and the crash auto-restart.
    /// It may stop an orphan of the app's OWN earlier server (proved by
    /// [`owned_server`]); a healthy chroxy daemon already on the port is adopted
    /// instead of replaced, and any other holder fails the start with a message.
    Launch,
    /// A user click (tray, app menu, dashboard Start/Restart): the port holder
    /// may be a daemon the app does not own, so it is never stopped. A held port
    /// fails the start instead.
    User,
}

/// What `start()` did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartOutcome {
    /// A server process was spawned and is being health-polled.
    Spawned,
    /// A healthy chroxy daemon the app did not start already serves this port.
    /// Nothing was spawned and nothing was stopped.
    Adopted(u16),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchSelection {
    pub node_path: PathBuf,
    pub cli_js: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RestartDecision {
    Observe,
    Retry { attempt: u32, backoff: Duration },
    Exhausted(String),
}

/// The effects `prepare_port_with` needs, behind a trait so the sequencing is
/// testable with a recorder instead of real processes.
trait PortOps {
    /// Classify what answers on `port`.
    fn probe(&self, port: u16) -> PortState;
    /// True if anything accepts a connection on `port`.
    fn is_held(&self, port: u16) -> bool;
    /// The listeners on `port` that are provably the app's own earlier server.
    fn own_holder_pids(&self, port: u16) -> Vec<u32>;
    fn terminate(&self, pids: &[u32]);
    fn kill_tunnels(&self, port: u16);
    /// Is a chroxy service (launchd / systemd / Task Scheduler) installed?
    fn service_detection(&self) -> tray_state::ServiceDetection;
    /// ONE probe of `port` for the installed service's daemon. Never waits or
    /// sleeps: it runs with the manager lock held, and the real wait for the
    /// service is done by the caller before the lock is taken (#8890).
    fn probe_service_daemon(&self, port: u16) -> PortState;
}

/// What `prepare_port_with` decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PortPrep {
    /// The port is ready (or is somebody else's and the spawn will report it).
    Ready,
    /// Use the chroxy daemon already on this port.
    Adopt(u16),
    /// Use our own server, still answering on this port, because the runtime a
    /// new one would need was refused.
    AdoptOwn(u16),
}

/// Clear the way for a spawn on `port`, according to who is asking.
///
/// - **User:** never stops a holder. Orphaned `cloudflared` tunnels are reaped
///   only when nothing holds the port: a held port is an external daemon whose
///   tunnel this would otherwise kill. A user *restart* of the app's own server
///   still reaps its orphaned tunnel, because `kill_child` has just ended the
///   only process that held the port.
/// - **Launch:** probes first and follows [`tray_state::launch_start_decision_with_service`].
///   The only thing it can stop is a listener [`PortOps::own_holder_pids`] proved
///   to be the app's own; an adopted daemon's tunnel is left alone too.
#[cfg(test)]
fn prepare_port_with(origin: StartOrigin, port: u16, ops: &dyn PortOps) -> Result<PortPrep, String> {
    prepare_port_validated(origin, port, ops, &Ok(()))
}

fn prepare_port_validated(
    origin: StartOrigin,
    port: u16,
    ops: &dyn PortOps,
    runtime: &Result<(), String>,
) -> Result<PortPrep, String> {
    match origin {
        StartOrigin::User => {
            if !ops.is_held(port) {
                // #8890: a free port with a service installed is the service's, not
                // ours to spawn into (a Start that raced an install, or a restart of
                // the app's own server). Backstop only, like Launch: one probe, then
                // adopt or refuse. Its tunnel is not reaped either: cloudflared on
                // this port may be the service's.
                let detection = ops.service_detection();
                if detection.blocks_spawn() {
                    return tray_state::service_wait_result(ops.probe_service_daemon(port), &detection)
                        .map(PortPrep::Adopt);
                }
                runtime.clone()?;
                ops.kill_tunnels(port);
            }
            runtime.clone()?;
            Ok(PortPrep::Ready)
        }
        StartOrigin::Launch => {
            let held = ops.probe(port);
            let own = if held.is_occupied() { ops.own_holder_pids(port) } else { Vec::new() };
            let detection = if held.is_occupied() { tray_state::ServiceDetection::Absent } else { ops.service_detection() };
            match tray_state::launch_start_decision_with_service(held, !own.is_empty(), detection.blocks_spawn()) {
                // #8890: backstop only. The callers wait for an installed service
                // BEFORE taking the manager lock, so this is reached only when the
                // service appeared in between. One probe, no waiting (the lock is
                // held): adopt a daemon that answers, otherwise refuse; never spawn.
                LaunchDecision::AwaitService => {
                    tray_state::service_wait_result(ops.probe_service_daemon(port), &detection).map(PortPrep::Adopt)
                }
                LaunchDecision::Spawn => {
                    runtime.clone()?;
                    ops.kill_tunnels(port);
                    Ok(PortPrep::Ready)
                }
                LaunchDecision::ReclaimOwnOrphan => {
                    // A server of ours that still answers needs no runtime: use it.
                    if let (Err(_), PortState::Chroxy(p)) = (runtime, held) {
                        return Ok(PortPrep::AdoptOwn(p));
                    }
                    runtime.clone()?;
                    ops.terminate(&own);
                    ops.kill_tunnels(port);
                    Ok(PortPrep::Ready)
                }
                LaunchDecision::Adopt(p) => Ok(PortPrep::Adopt(p)),
                LaunchDecision::Refuse(h) => Err(tray_state::launch_refusal_message(h)),
            }
        }
    }
}

/// The real effects: the live process table, the pid record, `cloudflared`.
struct RealPortOps<'a> {
    cli_js: Option<&'a Path>,
    pid_file: Option<&'a Path>,
    log_buffer: &'a Arc<Mutex<VecDeque<String>>>,
}

impl PortOps for RealPortOps<'_> {
    fn probe(&self, port: u16) -> PortState {
        tray_state::probe_port(port, Duration::from_millis(1500))
    }
    fn is_held(&self, port: u16) -> bool {
        tray_state::port_accepts_connections(port)
    }
    fn own_holder_pids(&self, port: u16) -> Vec<u32> {
        self.cli_js
            .map(|cli| owned_server::find_own_holder_pids(port, self.pid_file, cli))
            .unwrap_or_default()
    }
    fn terminate(&self, pids: &[u32]) {
        // Test builds never signal real processes through the real ops (#9970).
        if cfg!(test) {
            return;
        }
        owned_server::terminate(pids)
    }
    fn kill_tunnels(&self, port: u16) {
        ServerManager::kill_orphan_cloudflared(port, self.log_buffer)
    }
    fn service_detection(&self) -> tray_state::ServiceDetection {
        tray_state::chroxy_service_detection()
    }
    fn probe_service_daemon(&self, port: u16) -> PortState {
        tray_state::probe_port(port, Duration::from_secs(2))
    }
}

/// Apply one [`EnvAction`] to the command that will spawn the server.
fn apply_env_action(cmd: &mut Command, name: &str, action: &EnvAction) {
    match action {
        EnvAction::Set(v) => {
            cmd.env(name, v);
        }
        EnvAction::Clear => {
            cmd.env_remove(name);
        }
    }
}

/// Manages the Chroxy server child process.
pub struct ServerManager {
    /// Where the pid of the server this app spawned is recorded (#8388).
    pid_file: Option<PathBuf>,
    status: Arc<Mutex<ServerStatus>>,
    child: Option<Child>,
    log_buffer: Arc<Mutex<VecDeque<String>>>,
    node_path: Option<PathBuf>,
    node_path_is_custom: bool,
    /// CLI resolved for the current selection, including a refused runtime.
    launch_cli_js: Option<PathBuf>,
    config: ChroxyConfig,
    tunnel_mode: String,
    /// #5356 — when false (the default), the embedded server is spawned with
    /// `CHROXY_HOST=127.0.0.1` so it binds loopback only. Set true (via the
    /// desktop "Expose on LAN" toggle) to bind all interfaces for the LAN
    /// QR-scan flow. Applied on the next `start()`.
    expose_on_lan: bool,
    health_generation: Arc<AtomicU64>,
    supervision_epoch: u64,
    ui_supervision_epoch: Arc<AtomicU64>,
    child_ready: Arc<AtomicBool>,
    /// When the current child was started.
    child_started: Option<Instant>,
    /// Set by stop() to prevent auto-restart after user-initiated stop.
    user_stopped: Arc<AtomicBool>,
    /// Set by health poll when crash detected; cleared by try_auto_restart().
    auto_restart_pending: Arc<AtomicBool>,
    /// Consecutive auto-restart attempts; reset after 60 seconds of stable Running.
    restart_count: Arc<AtomicU32>,
    restart_exhaustion_notified: AtomicBool,
    /// Why no new server could start, when our running one was used instead.
    adoption_refusal: Option<String>,
    stable_running_since: Option<Instant>,
}

/// The port a production Chroxy daemon (and its cloudflared tunnel) listens on
/// by default. The cloudflared reapers match tunnels by command line, so a test
/// that reaches one with this port SIGTERMs the real daemon's tunnel on the
/// developer or CI machine (#9970).
#[cfg(test)]
const PRODUCTION_PORT: u16 = 8765;

/// Test builds only: refuse to run a real cloudflared reaper for the production
/// port. Panics, so the offending test fails loudly and names itself. Release
/// builds compile this to nothing. A test that needs reaper behaviour on this
/// port must inject the enumeration (`*_with` runner) and signal nothing real,
/// or use an ephemeral port.
#[cfg(test)]
fn forbid_real_reap_on_production_port(port: u16) {
    if port == PRODUCTION_PORT {
        panic!(
            "test reached a real cloudflared reaper with production port {PRODUCTION_PORT}; \
             this would SIGTERM the real daemon's tunnel (#9970). Use an ephemeral port or inject the reap."
        );
    }
}

#[cfg(not(test))]
#[inline(always)]
fn forbid_real_reap_on_production_port(_port: u16) {}

/// Test builds only: the real reaper wrappers (`kill_orphan_cloudflared`,
/// `reap_own_orphaned_cloudflared`) never enumerate or signal real processes.
/// They log and return. A unit test cannot know which cloudflared on the machine
/// it owns, whatever port it picked, so the only real signalling a test may do
/// is through the injectable `*_with` cores, fed a listing of processes the test
/// itself spawned (#9970). Release builds return `false` and run the reaper.
#[cfg(test)]
fn test_build_skips_real_reap(port: u16, log_buf: &Arc<Mutex<VecDeque<String>>>) -> bool {
    ServerManager::push_log_line(
        log_buf,
        format!("[cloudflared-cleanup] test build: not reaping real cloudflared on port {port}"),
    );
    true
}

#[cfg(not(test))]
#[inline(always)]
fn test_build_skips_real_reap(_port: u16, _log_buf: &Arc<Mutex<VecDeque<String>>>) -> bool {
    false
}

struct LaunchRuntimeProbe<'a> {
    manager: &'a ServerManager,
    probe: &'a dyn RuntimeProbe,
    cli: &'a Path,
}

impl RuntimeProbe for LaunchRuntimeProbe<'_> {
    fn check(&self, node: &Path, keeper: Option<&Path>) -> Result<String, String> {
        self.check_until(node, keeper, Instant::now() + runtime_probe::SELECTION_BUDGET)
    }
    fn check_until(&self, node: &Path, keeper: Option<&Path>, until: Instant) -> Result<String, String> {
        let environment = self.manager.server_command(&LaunchSelection { node_path: node.into(), cli_js: self.cli.into() })?;
        self.probe.check_in_environment(node, keeper, until, &environment)
    }
}

impl ServerManager {
    /// Maximum auto-restart attempts before giving up.
    pub const MAX_RESTART_ATTEMPTS: u32 = 3;

    /// Ring-buffer ceiling for captured server/health logs. Shared by the
    /// child-stdout drain, child-stderr drain, and health-poll thread so
    /// any source can push up to this many lines before the oldest is
    /// evicted.
    pub const MAX_LOG_LINES: usize = 100;

    pub fn new() -> Self {
        Self {
            pid_file: owned_server::pid_file_path(),
            status: Arc::new(Mutex::new(ServerStatus::Stopped)),
            child: None,
            log_buffer: Arc::new(Mutex::new(VecDeque::with_capacity(Self::MAX_LOG_LINES))),
            node_path: None,
            node_path_is_custom: false,
            launch_cli_js: None,
            config: ChroxyConfig::default(),
            tunnel_mode: "quick".to_string(),
            expose_on_lan: false,
            health_generation: Arc::new(AtomicU64::new(0)),
            supervision_epoch: 0,
            ui_supervision_epoch: Arc::new(AtomicU64::new(0)),
            child_ready: Arc::new(AtomicBool::new(false)),
            child_started: None,
            user_stopped: Arc::new(AtomicBool::new(false)),
            auto_restart_pending: Arc::new(AtomicBool::new(false)),
            restart_count: Arc::new(AtomicU32::new(0)),
            restart_exhaustion_notified: AtomicBool::new(false),
            adoption_refusal: None,
            stable_running_since: None,
        }
    }

    pub fn status(&self) -> ServerStatus {
        lock_or_recover(&self.status).clone()
    }

    pub fn is_running(&self) -> bool {
        matches!(self.status(), ServerStatus::Running)
    }

    pub fn port(&self) -> u16 {
        self.config.port
    }

    pub fn token(&self) -> Option<String> {
        self.config.api_token.clone()
    }

    pub fn tunnel_mode(&self) -> &str {
        &self.tunnel_mode
    }

    pub fn set_tunnel_mode(&mut self, mode: &str) {
        self.tunnel_mode = mode.to_string();
    }

    pub fn expose_on_lan(&self) -> bool {
        self.expose_on_lan
    }

    pub fn set_expose_on_lan(&mut self, expose: bool) {
        self.expose_on_lan = expose;
    }

    /// Take `tunnel` and `host` from the lenient read (#8890); an `Err` refuses the
    /// start and changes nothing.
    fn apply_launch_overrides(&mut self, overrides: Result<config::LaunchOverrides, String>) -> Result<(), String> {
        let o = overrides?;
        self.config.tunnel = o.tunnel;
        self.config.host = o.host;
        Ok(())
    }

    /// What the spawned server is told about its tunnel mode and bind host:
    /// `config.json` wins over the app's own settings (#8890); the app's values
    /// apply only where it is silent. #5356 — with no `host` in config the
    /// embedded server is pinned to loopback unless the user opted into LAN
    /// exposure.
    ///
    /// `Err` when `config.json`'s `tunnel` is not a recognised mode: the start is
    /// refused (the server would reject it, and the app must not substitute its
    /// own, possibly public, mode).
    fn launch_resolutions(&self) -> Result<(launch_env::Resolution, launch_env::Resolution), String> {
        Ok((
            launch_env::resolve_tunnel(self.config.tunnel.as_deref(), &self.tunnel_mode)?,
            launch_env::resolve_host(self.config.host.as_deref(), self.expose_on_lan),
        ))
    }

    /// Set a custom Node binary path from settings.
    /// A non-empty custom path must pass validation; it never falls back silently.
    /// Empty/whitespace-only strings are treated as None.
    pub fn set_node_path(&mut self, path: Option<&str>) {
        self.node_path = path
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        self.node_path_is_custom = self.node_path.is_some();
    }

    pub(crate) fn with_node_path<T>(&mut self, path: Option<&str>, work: impl FnOnce(&mut Self) -> T) -> T {
        self.set_node_path(path);
        work(self)
    }

    pub(crate) fn runtime_version_until(&self, path: &Path, until: Instant) -> Option<String> {
        let cmd = self.server_command(&LaunchSelection { node_path: path.into(), cli_js: PathBuf::new() }).ok()?;
        // Only the environment is reused; the version command has no server args.
        let mut version = Command::new(path);
        for (key, value) in cmd.get_envs() {
            match value { Some(v) => { version.env(key, v); }, None => { version.env_remove(key); } }
        }
        version.env_remove("API_TOKEN");
        let output = runtime_probe::run_command(version.arg("--version"), runtime_probe::VERSION_DEADLINE.min(runtime_probe::remaining(until).ok()?)).ok()?;
        if !output.status.success() { return None; }
        let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
        node::satisfies_range(&version).then_some(version)
    }

    /// Return buffered server log lines (stdout + stderr + health-poll).
    pub fn get_logs(&self) -> Vec<String> {
        lock_or_recover(&self.log_buffer).iter().cloned().collect()
    }

    /// Append a single log line to the shared buffer, enforcing the
    /// `MAX_LOG_LINES` ring-buffer ceiling. Shared by the child stdout
    /// drain, child stderr drain, and the health-poll thread so all three
    /// sources surface in `get_startup_logs` with one consistent cap
    /// (issue #2846).
    fn push_log_line(buf: &Arc<Mutex<VecDeque<String>>>, line: String) {
        let mut logs = lock_or_recover(buf);
        if logs.len() >= Self::MAX_LOG_LINES {
            logs.pop_front();
        }
        logs.push_back(line);
    }

    /// Extract a compact, single-line snippet of stderr suitable for
    /// embedding in a log line. Trims whitespace, collapses newlines to
    /// spaces, and caps the length so one noisy command can't blow past
    /// the per-line log budget (issue #2868).
    ///
    /// When the collapsed text exceeds `MAX_LEN` chars, it is truncated
    /// to `MAX_LEN` and "..." is appended — so the returned string may
    /// be up to `MAX_LEN + 3` chars (the cap applies to the payload, not
    /// including the ellipsis).
    fn stderr_snippet(stderr: &[u8]) -> String {
        const MAX_LEN: usize = 200;
        let text = String::from_utf8_lossy(stderr);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return "<no stderr>".to_string();
        }
        let collapsed: String = trimmed
            .split(['\n', '\r'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" | ");
        if collapsed.chars().count() > MAX_LEN {
            let truncated: String = collapsed.chars().take(MAX_LEN).collect();
            format!("{}...", truncated)
        } else {
            collapsed
        }
    }

    /// Whether auto-restart has been requested by the health poll.
    pub fn is_auto_restart_pending(&self) -> bool {
        self.auto_restart_pending.load(Ordering::Relaxed)
    }

    /// Current consecutive restart attempt count.
    pub fn restart_count(&self) -> u32 {
        self.restart_count.load(Ordering::Relaxed)
    }

    /// Reset consecutive restart count (called by monitoring thread after recovery).
    pub fn reset_restart_count(&self) {
        self.restart_count.store(0, Ordering::Relaxed);
        self.restart_exhaustion_notified.store(false, Ordering::Relaxed);
    }

    /// Re-signal that auto-restart should be attempted.
    /// Called when a restart attempt started the process but it failed to
    /// reach Running. Sets the pending flag so the monitoring loop retries.
    pub fn signal_auto_restart(&self) {
        self.auto_restart_pending.store(true, Ordering::Relaxed);
    }

    /// Backoff delay for auto-restart: 3s, 6s, 12s.
    pub fn restart_backoff(&self) -> Duration {
        let count = self.restart_count.load(Ordering::Relaxed);
        Duration::from_secs(match count {
            0 => 3,
            1 => 6,
            _ => 12,
        })
    }

    pub fn supervision_epoch(&self) -> u64 { self.supervision_epoch }

    pub fn supervises(&self, epoch: u64) -> bool { self.supervision_epoch == epoch }

    pub fn ui_supervision_epoch(&self) -> Arc<AtomicU64> { self.ui_supervision_epoch.clone() }

    // Callers hold the manager lock: process decisions and queued UI effects
    // change ownership together, without making the main thread take that lock.
    fn advance_supervision_epoch(&mut self) {
        self.supervision_epoch += 1;
        self.ui_supervision_epoch.store(self.supervision_epoch, Ordering::SeqCst);
    }

    /// A user Connect supersedes every old queued effect. When the connection
    /// is to our live child, the caller transfers its lifetime monitor; otherwise
    /// there is no owned process left to restart.
    pub fn connect_existing_server(&mut self) -> bool {
        if self.has_live_child() {
            self.advance_supervision_epoch();
            true
        } else {
            self.adopt_service_after_crash();
            false
        }
    }

    /// Startup and lifetime supervision share the same exit consumption path.
    pub fn check_startup_child_exit(&mut self) -> Option<String> {
        self.check_startup_child_exit_with(Self::reap_own_orphaned_cloudflared)
    }

    fn check_startup_child_exit_with(
        &mut self,
        reap: impl FnOnce(u16, u32, &Arc<Mutex<VecDeque<String>>>),
    ) -> Option<String> {
        if !matches!(self.status(), ServerStatus::Starting | ServerStatus::Running | ServerStatus::Restarting) {
            return None;
        }
        self.take_exited_child_with(reap)?;
        match self.status() { ServerStatus::Error(msg) => Some(msg), _ => None }
    }

    pub fn take_exited_child(&mut self) -> Option<StartupExit> {
        self.take_exited_child_with(Self::reap_own_orphaned_cloudflared)
    }

    fn take_exited_child_with(
        &mut self,
        reap: impl FnOnce(u16, u32, &Arc<Mutex<VecDeque<String>>>),
    ) -> Option<StartupExit> {
        let status = self.status.clone();
        let mut status = lock_or_recover(&status);
        let child = self.child.as_mut()?;
        let exit_status = match child.try_wait() {
            Ok(Some(st)) => st,
            Ok(None) | Err(_) => return None,
        };
        let ready = self.child_ready.load(Ordering::SeqCst) || *status == ServerStatus::Running;
        self.health_generation.fetch_add(1, Ordering::SeqCst);
        let server_pid = child.id();
        if let Some(path) = self.pid_file.as_deref() {
            owned_server::clear_pid_if(path, server_pid);
        }
        self.child = None;
        let phase = if ready { "stopped" } else { "exited during startup" };
        Self::push_log_line(&self.log_buffer, format!("[tray] server process {phase}: {exit_status}"));
        reap(self.config.port, server_pid, &self.log_buffer);
        // Another server's health answer can make this child look ready while it starts.
        let starting = !ready || self.child_started.is_some_and(|at| at.elapsed() < STARTUP_WINDOW);
        let exit = StartupExit::classify(&self.get_logs(), exit_status.code(), starting);
        *status = ServerStatus::Error(exit.message_for_child(self.config.port, exit_status.code(), ready));
        self.auto_restart_pending.store(!exit.blocks_restart() && ((ready && exit != StartupExit::PortInUse) || self.restart_count() > 0) && !self.user_stopped.load(Ordering::Relaxed), Ordering::Relaxed);
        Some(exit)
    }

    /// Kill orphan `cloudflared` processes still tunneling the given port
    /// from a previous run (e.g. a crashed server left its tunnel child
    /// orphaned). Uses `ps -eo pid,command` on unix and `wmic` (with a
    /// PowerShell `Get-CimInstance` fallback for Windows 11 22H2+ where
    /// wmic is deprecated/removed) on windows to enumerate processes,
    /// filters with the pure `cloudflared_pids_to_kill()` function, then
    /// sends SIGTERM / terminates. Waits briefly for them to exit.
    #[cfg(unix)]
    fn kill_orphan_cloudflared(port: u16, log_buf: &Arc<Mutex<VecDeque<String>>>) {
        forbid_real_reap_on_production_port(port);
        if test_build_skips_real_reap(port, log_buf) {
            return;
        }
        Self::kill_orphan_cloudflared_with(port, log_buf, &|| {
            Command::new("ps").args(["-eo", "pid=,command="]).output()
        });
    }

    /// Testable core of the Unix by-port reap: enumerate through `runner`,
    /// SIGTERM every cloudflared tunnelling `port`.
    #[cfg(unix)]
    fn kill_orphan_cloudflared_with(
        port: u16,
        log_buf: &Arc<Mutex<VecDeque<String>>>,
        runner: &dyn Fn() -> std::io::Result<std::process::Output>,
    ) {
        let procs = Self::enumerate_unix_processes_with_runner(port, log_buf, runner);

        let pids = cloudflared_pids_to_kill(&procs, port);
        if pids.is_empty() {
            return;
        }
        forbid_real_reap_on_production_port(port);

        eprintln!(
            "[tray] Killing {} orphan cloudflared process(es) on port {}: {:?}",
            pids.len(),
            port,
            pids
        );
        for pid in &pids {
            // SAFETY: pid was just parsed from `ps` output and is about
            // to receive SIGTERM; there's an inherent PID-reuse race
            // (shared with owned_server::terminate) but the verification step
            // in cloudflared_pids_to_kill bounds the damage to
            // processes whose cmdline still matches the cloudflared
            // pattern at enumeration time.
            unsafe {
                libc::kill(*pid as i32, libc::SIGTERM);
            }
        }

        // Wait briefly (< 1s) for processes to exit before we spawn a new tunnel.
        thread::sleep(Duration::from_millis(500));
    }

    #[cfg(windows)]
    fn kill_orphan_cloudflared(port: u16, log_buf: &Arc<Mutex<VecDeque<String>>>) {
        // Try `wmic` first — still present on older Windows (pre-11 22H2)
        // and cheaper than spinning up PowerShell. Fall back to
        // `Get-CimInstance` via PowerShell when wmic is absent (newer
        // Windows has it removed) or returns a non-success exit.
        forbid_real_reap_on_production_port(port);
        if test_build_skips_real_reap(port, log_buf) {
            return;
        }
        let procs = Self::enumerate_windows_processes(log_buf);

        let pids = cloudflared_pids_to_kill(&procs, port);
        if pids.is_empty() {
            return;
        }

        eprintln!(
            "[tray] Killing {} orphan cloudflared process(es) on port {}: {:?}",
            pids.len(),
            port,
            pids
        );
        for pid in &pids {
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F"])
                .output();
        }
        thread::sleep(Duration::from_millis(500));
    }

    /// Reap the cloudflared the app's own (crashed) server started, and nothing
    /// else (#8893). Unlike [`Self::kill_orphan_cloudflared`] this never matches by
    /// port alone, so it is safe when an installed service may be tunnelling the
    /// same port. Identity: on Unix the server and its tunnel inherit the app's
    /// process group, and the tunnel keeps that group when reparented; launchd
    /// and systemd start a service in a group of its own, so its tunnel never
    /// matches. The proof is the app's group, not this server alone: a cloudflared
    /// for the same port started by something else in the app's group (a dev
    /// script that also runs a daemon) would count as the app's. On Windows the
    /// orphan's parent pid still names the dead server.
    #[cfg(unix)]
    fn reap_own_orphaned_cloudflared(
        port: u16,
        _server_pid: u32,
        log_buf: &Arc<Mutex<VecDeque<String>>>,
    ) {
        // SAFETY: getpgrp has no preconditions and cannot fail.
        let own_pgid = unsafe { libc::getpgrp() } as u32;
        forbid_real_reap_on_production_port(port);
        if test_build_skips_real_reap(port, log_buf) {
            return;
        }
        Self::reap_own_cloudflared_in_group_with(port, own_pgid, log_buf, &|| {
            Command::new("ps").args(["-eo", "pid=,pgid=,command="]).output()
        });
    }

    /// Testable core of the Unix own-tunnel reap: enumerate through `runner`,
    /// keep only cloudflared on `port` in process group `pgid`, SIGTERM them.
    /// A failed enumeration is logged and reaps nothing.
    #[cfg(any(unix, test))]
    fn reap_own_cloudflared_in_group_with(
        port: u16,
        pgid: u32,
        log_buf: &Arc<Mutex<VecDeque<String>>>,
        runner: &dyn Fn() -> std::io::Result<std::process::Output>,
    ) -> Vec<u32> {
        let output = match runner() {
            Ok(out) => out,
            Err(err) => {
                let msg = format!(
                    "[cloudflared-cleanup] ps spawn failed: {} — not reaping the crashed server's tunnel on port {}",
                    err, port
                );
                eprintln!("{}", msg);
                Self::push_log_line(log_buf, msg);
                return Vec::new();
            }
        };
        if !output.status.success() {
            let msg = format!(
                "[cloudflared-cleanup] ps exited {} — not reaping the crashed server's tunnel on port {}: {}",
                output.status,
                port,
                Self::stderr_snippet(&output.stderr)
            );
            eprintln!("{}", msg);
            Self::push_log_line(log_buf, msg);
            return Vec::new();
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let procs: Vec<(u32, u32, String)> =
            stdout.lines().filter_map(parse_ps_pgid_line).collect();
        let pids = own_cloudflared_pids(&procs, port, pgid);
        if pids.is_empty() {
            return pids;
        }
        Self::log_own_reap(port, &pids, log_buf);
        forbid_real_reap_on_production_port(port);
        #[cfg(unix)]
        for pid in &pids {
            // SAFETY: the pid was just listed in the app's own process group with
            // a cloudflared command line for this port; the PID-reuse window is
            // the same one `kill_orphan_cloudflared` accepts.
            unsafe {
                libc::kill(*pid as i32, libc::SIGTERM);
            }
        }
        pids
    }

    #[cfg(windows)]
    fn reap_own_orphaned_cloudflared(
        port: u16,
        server_pid: u32,
        log_buf: &Arc<Mutex<VecDeque<String>>>,
    ) {
        forbid_real_reap_on_production_port(port);
        if test_build_skips_real_reap(port, log_buf) {
            return;
        }
        let script = orphaned_children_script(server_pid);
        let output = match Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
        {
            Ok(out) if out.status.success() => out,
            Ok(out) => {
                let msg = format!(
                    "[cloudflared-cleanup] powershell exited {} — not reaping the crashed server's tunnel on port {}: {}",
                    out.status,
                    port,
                    Self::stderr_snippet(&out.stderr)
                );
                eprintln!("{}", msg);
                Self::push_log_line(log_buf, msg);
                return;
            }
            Err(err) => {
                let msg = format!(
                    "[cloudflared-cleanup] powershell spawn failed: {} — not reaping the crashed server's tunnel on port {}",
                    err, port
                );
                eprintln!("{}", msg);
                Self::push_log_line(log_buf, msg);
                return;
            }
        };
        // The script already filters by parent; the parent pid is read back and
        // matched here as well, so the proof does not rest on the query text.
        let stdout = String::from_utf8_lossy(&output.stdout);
        let procs = parse_powershell_children_json(&stdout);
        let pids = own_cloudflared_pids(&procs, port, server_pid);
        if pids.is_empty() {
            return;
        }
        Self::log_own_reap(port, &pids, log_buf);
        for pid in &pids {
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F"])
                .output();
        }
    }

    #[cfg(any(unix, windows, test))]
    fn log_own_reap(port: u16, pids: &[u32], log_buf: &Arc<Mutex<VecDeque<String>>>) {
        let msg = format!(
            "[tray] Reaping {} orphaned cloudflared process(es) of the crashed server on port {}: {:?}",
            pids.len(),
            port,
            pids
        );
        eprintln!("{}", msg);
        Self::push_log_line(log_buf, msg);
    }

    /// Testable unix enumerator. Runs the injected process-listing command
    /// via `runner`, logs any failure to `log_buf`, and returns the parsed
    /// (pid, command_line) pairs (empty on failure).
    ///
    /// Production callers pass a runner that spawns `ps -eo pid=,command=`;
    /// tests pass a closure that returns a synthetic `io::Error` or
    /// non-success `Output` to exercise the failure-path diagnostics
    /// added in #2868 (issue #2887).
    ///
    /// Available on unix (production) and in tests on any platform so the
    /// failure paths can be exercised deterministically on dev hosts. The
    /// `#[cfg(any(unix, test))]` gate matches `parse_ps_line` — both symbols
    /// must be available together, and neither needs to exist in a Windows
    /// release build where `kill_orphan_cloudflared` takes a different path.
    #[cfg(any(unix, test))]
    fn enumerate_unix_processes_with_runner(
        port: u16,
        log_buf: &Arc<Mutex<VecDeque<String>>>,
        runner: &dyn Fn() -> std::io::Result<std::process::Output>,
    ) -> Vec<(u32, String)> {
        let output = match runner() {
            Ok(out) => out,
            Err(err) => {
                let msg = format!(
                    "[cloudflared-cleanup] ps spawn failed: {} — skipping orphan cleanup on port {}",
                    err, port
                );
                eprintln!("{}", msg);
                Self::push_log_line(log_buf, msg);
                return Vec::new();
            }
        };

        if !output.status.success() {
            let stderr_snip = Self::stderr_snippet(&output.stderr);
            let msg = format!(
                "[cloudflared-cleanup] ps exited {} — skipping orphan cleanup on port {}: {}",
                output.status, port, stderr_snip
            );
            eprintln!("{}", msg);
            Self::push_log_line(log_buf, msg);
            return Vec::new();
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        stdout.lines().filter_map(parse_ps_line).collect()
    }

    /// Enumerate (pid, command_line) pairs on Windows.
    ///
    /// Primary: `wmic process get ProcessId,CommandLine /format:csv`
    /// (still present on Windows 10 and Windows 11 pre-22H2).
    ///
    /// Fallback: `powershell -NoProfile -Command
    /// "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine
    /// | ConvertTo-Json -Compress"` (Windows 11 22H2+ where wmic is
    /// deprecated and eventually removed). The `-NoProfile` flag skips
    /// user profile loading for faster startup; `-Compress` keeps the
    /// JSON on a single line.
    #[cfg(windows)]
    fn enumerate_windows_processes(log_buf: &Arc<Mutex<VecDeque<String>>>) -> Vec<(u32, String)> {
        Self::enumerate_windows_processes_with_runners(
            log_buf,
            &|| {
                Command::new("wmic")
                    .args(["process", "get", "ProcessId,CommandLine", "/format:csv"])
                    .output()
            },
            &|| {
                Command::new("powershell")
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
                    ])
                    .output()
            },
        )
    }

    /// Testable windows enumerator. Accepts separate runners for the `wmic`
    /// primary path and the PowerShell `Get-CimInstance` fallback so each
    /// of the four failure modes (wmic spawn err, wmic non-success,
    /// powershell spawn err, powershell non-success) can be exercised by
    /// unit tests without a real Windows host (issue #2887).
    ///
    /// Logs exactly match the pre-refactor strings from #2868 so consumers
    /// scraping the log buffer for diagnostics see no wire-format change.
    ///
    /// Available on windows (production) and in tests on any platform so
    /// the failure paths can be exercised deterministically on dev hosts.
    #[cfg(any(windows, test))]
    fn enumerate_windows_processes_with_runners(
        log_buf: &Arc<Mutex<VecDeque<String>>>,
        wmic_runner: &dyn Fn() -> std::io::Result<std::process::Output>,
        powershell_runner: &dyn Fn() -> std::io::Result<std::process::Output>,
    ) -> Vec<(u32, String)> {
        match wmic_runner() {
            Ok(output) => {
                if output.status.success() && !output.stdout.is_empty() {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    let procs = parse_wmic_csv(&stdout);
                    if !procs.is_empty() {
                        return procs;
                    }
                    // wmic ran successfully but produced no usable rows —
                    // fall through to PowerShell silently (not a failure).
                } else {
                    let stderr_snip = Self::stderr_snippet(&output.stderr);
                    let msg = format!(
                        "[cloudflared-cleanup] wmic exited {} — falling back to powershell: {}",
                        output.status, stderr_snip
                    );
                    eprintln!("{}", msg);
                    Self::push_log_line(log_buf, msg);
                }
            }
            Err(err) => {
                // Distinguish "binary genuinely missing" from other spawn
                // failures (permission denial, policy blocks, etc.) so the
                // diagnostic isn't misleading on systems where wmic exists
                // but can't be launched.
                let msg = if err.kind() == std::io::ErrorKind::NotFound {
                    format!(
                        "[cloudflared-cleanup] wmic not present ({}), falling back to powershell",
                        err
                    )
                } else {
                    format!(
                        "[cloudflared-cleanup] wmic spawn failed ({}), falling back to powershell",
                        err
                    )
                };
                eprintln!("{}", msg);
                Self::push_log_line(log_buf, msg);
            }
        }

        // wmic absent or returned nothing — fall back to PowerShell.
        let output = match powershell_runner() {
            Ok(out) => out,
            Err(err) => {
                let msg = format!(
                    "[cloudflared-cleanup] powershell spawn failed: {} — cannot enumerate processes, skipping orphan cleanup",
                    err
                );
                eprintln!("{}", msg);
                Self::push_log_line(log_buf, msg);
                return Vec::new();
            }
        };
        if !output.status.success() {
            let stderr_snip = Self::stderr_snippet(&output.stderr);
            let msg = format!(
                "[cloudflared-cleanup] powershell exited {} — cannot enumerate processes, skipping orphan cleanup: {}",
                output.status, stderr_snip
            );
            eprintln!("{}", msg);
            Self::push_log_line(log_buf, msg);
            return Vec::new();
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_powershell_json(&stdout)
    }

    /// Check whether `cloudflared` is available on PATH.
    pub fn check_cloudflared() -> bool {
        // Check common well-known paths first — macOS GUI apps have a
        // minimal PATH that excludes Homebrew and user-local bins.
        #[cfg(target_os = "macos")]
        for path in &[
            "/opt/homebrew/bin/cloudflared",
            "/usr/local/bin/cloudflared",
        ] {
            if std::path::Path::new(path).exists() {
                return true;
            }
        }

        // Fall back to PATH-based lookup
        #[cfg(unix)]
        let cmd = "which";
        #[cfg(windows)]
        let cmd = "where";
        Command::new(cmd)
            .arg("cloudflared")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    /// A detached runtime check has no child, pid record or shared status. It
    /// can wait on Node without holding up Stop or a newer user Restart.
    pub(crate) fn launch_probe(&self) -> Self {
        let mut probe = Self::new();
        probe.pid_file = None;
        probe.config = self.config.clone();
        probe.node_path = self.node_path.clone();
        probe.node_path_is_custom = self.node_path_is_custom;
        probe.launch_cli_js = self.launch_cli_js.clone();
        probe.tunnel_mode = self.tunnel_mode.clone();
        probe.expose_on_lan = self.expose_on_lan;
        probe
    }

    /// Commit a current probe's selection under the manager lock. A refusal
    /// keeps the live child's configuration, just like select_with_config.
    pub(crate) fn apply_launch_probe(&mut self, probe: &Self, selection: &Result<LaunchSelection, String>) {
        if selection.is_ok() || !self.has_live_child() { self.config = probe.config.clone(); }
        self.node_path = probe.node_path.clone();
        self.node_path_is_custom = probe.node_path_is_custom;
        self.launch_cli_js = probe.launch_cli_js.clone();
        for line in probe.get_logs() { Self::push_log_line(&self.log_buffer, line); }
    }

    pub(crate) fn try_auto_restart_checked(&mut self, selection: Result<LaunchSelection, String>) -> Result<StartOutcome, String> {
        self.auto_restart_with(StartOrigin::Launch, selection, Self::start_server_process_with)
    }

    // A detached launch_probe lets the lifetime loop release the manager lock.
    // The budget is cooperative: spawn and filesystem calls cannot be interrupted.
    pub fn select_and_probe_launch(&mut self) -> Result<LaunchSelection, String> {
        let until = Instant::now() + runtime_probe::SELECTION_BUDGET;
        self.select_and_probe_until(until, || node::candidates_until(until))
    }

    pub(crate) fn select_and_probe_until(
        &mut self,
        until: Instant,
        discover: impl FnOnce() -> Vec<PathBuf>,
    ) -> Result<LaunchSelection, String> {
        self.launch_cli_js = None;
        self.select_with_config(config::load_config(), |manager| {
            manager.apply_launch_overrides(config::load_launch_overrides())?;
            manager.launch_resolutions()?;
            let cli = Self::resolve_cli_js_until(until)?;
            manager.select_launch_until(cli, &RealRuntimeProbe, discover, until)
        })
    }

    fn select_with_config(&mut self, config: ChroxyConfig, work: impl FnOnce(&mut Self) -> Result<LaunchSelection, String>) -> Result<LaunchSelection, String> {
        let previous = std::mem::replace(&mut self.config, config);
        let result = work(self);
        if result.is_err() && self.has_live_child() { self.config = previous; }
        result
    }

    #[cfg(test)]
    fn select_launch_with(
        &mut self,
        cli_js: PathBuf,
        probe: &dyn RuntimeProbe,
        discover: impl FnOnce() -> Vec<PathBuf>,
    ) -> Result<LaunchSelection, String> {
        self.select_launch_until(cli_js, probe, discover, Instant::now() + runtime_probe::SELECTION_BUDGET)
    }

    fn select_launch_until(
        &mut self,
        cli_js: PathBuf,
        probe: &dyn RuntimeProbe,
        discover: impl FnOnce() -> Vec<PathBuf>,
        until: Instant,
    ) -> Result<LaunchSelection, String> {
        runtime_probe::remaining(until)?;
        #[cfg(unix)]
        let cli_js = cli_js.canonicalize()
            .map_err(|e| format!("The Chroxy server file could not be resolved ({e})."))?;
        self.launch_cli_js = Some(cli_js.clone());
        let keeper = cli_js.with_file_name("state-keeper.js");
        self.select_node_until(cli_js, Some(&keeper), probe, discover, until)
    }

    pub(crate) fn select_dependency_runtime_until(&mut self, until: Instant, discover: impl FnOnce() -> Vec<PathBuf>) -> (Result<LaunchSelection, String>, Option<String>) {
        self.config = config::load_config();
        if let Err(e) = self.apply_launch_overrides(config::load_launch_overrides()).and_then(|_| self.launch_resolutions().map(|_| ())) {
            return (Err(e.clone()), Some(e));
        }
        self.select_dependency_runtime_with(until, Self::resolve_cli_js_until(until), discover)
    }

    fn select_dependency_runtime_with(&mut self, until: Instant, cli: Result<PathBuf, String>, discover: impl FnOnce() -> Vec<PathBuf>) -> (Result<LaunchSelection, String>, Option<String>) {
        #[cfg(unix)]
        let cli = cli.and_then(|path| path.canonicalize().map_err(|e| format!("The Chroxy server file could not be resolved ({e}).")));
        match cli {
            Ok(cli) => (self.select_launch_until(cli, &RealRuntimeProbe, discover, until), None),
            Err(error) => (self.select_node_until(PathBuf::new(), None, &RealRuntimeProbe, discover, until), Some(error)),
        }
    }

    fn select_node_until(&mut self, cli_js: PathBuf, keeper: Option<&Path>, probe: &dyn RuntimeProbe, discover: impl FnOnce() -> Vec<PathBuf>, until: Instant) -> Result<LaunchSelection, String> {
        if let Some(path) = self.node_path.clone() {
            let result = LaunchRuntimeProbe { manager: self, probe, cli: &cli_js }
                .check_until(&path, keeper, until);
            if result.is_err() && !self.node_path_is_custom {
                self.node_path = None;
            }
            runtime_probe::remaining(until)?;
            match result {
                Ok(_) => {
                    return Ok(LaunchSelection {
                        node_path: path,
                        cli_js,
                    })
                }
                Err(e) if runtime_probe::is_setup_failure(&e) => return Err(e),
                Err(e) if self.node_path_is_custom => return Err(format!("{}\n{}\n{}", node::requirement(keeper), e, node::recovery(true, true))),
                Err(_) => self.node_path = None,
            }
        }
        let node_path = node::resolve_with_until(discover(), keeper, &LaunchRuntimeProbe { manager: self, probe, cli: &cli_js }, until)?;
        self.node_path = Some(node_path.clone());
        Ok(LaunchSelection { node_path, cli_js })
    }

    pub fn take_adoption_refusal(&mut self) -> Option<String> {
        self.adoption_refusal.take()
    }

    pub fn has_live_child(&mut self) -> bool {
        self.has_live_child_with(Self::reap_own_orphaned_cloudflared)
    }

    fn has_live_child_with(&mut self, reap: impl FnOnce(u16, u32, &Arc<Mutex<VecDeque<String>>>)) -> bool {
        self.take_exited_child_with(reap);
        self.child.is_some()
    }

    fn runtime_refused(&mut self, error: String) -> String {
        let live = self.has_live_child();
        self.auto_restart_pending.store(false, Ordering::Relaxed);
        if live {
            format!("The existing Chroxy server was left running.\n{error}")
        } else {
            self.health_generation.fetch_add(1, Ordering::SeqCst);
            *lock_or_recover(&self.status) = ServerStatus::Error(error.clone());
            error
        }
    }

    /// A failed user action with no child cancels older supervision and backoff.
    pub fn failed_user_start(&mut self, error: &str) -> bool {
        if self.has_live_child() { return false; }
        self.advance_supervision_epoch();
        self.health_generation.fetch_add(1, Ordering::SeqCst);
        self.auto_restart_pending.store(false, Ordering::Relaxed);
        *lock_or_recover(&self.status) = ServerStatus::Error(error.into());
        true
    }

    /// Start the Chroxy server as a child process.
    ///
    /// `origin` says who is asking (see [`StartOrigin`]); it is required so that
    /// no caller can inherit another caller's answer.
    pub fn start(&mut self, origin: StartOrigin) -> Result<StartOutcome, String> {
        self.start_with(origin, Self::start_server_process)
    }

    fn start_with(&mut self, origin: StartOrigin, start: impl FnOnce(&mut Self, StartOrigin) -> Result<StartOutcome, String>) -> Result<StartOutcome, String> {
        if self.has_live_child() && !matches!(self.status(), ServerStatus::Running | ServerStatus::Starting) {
            return Err("Chroxy is still running but not responding; use Restart.".into());
        }
        let count = self.restart_count();
        let notified = self.restart_exhaustion_notified.load(Ordering::Relaxed);
        let result = self.prepare_for_start().and_then(|_| start(self, origin));
        if result.is_err()
            && matches!(self.status(), ServerStatus::Error(_))
            && !self.is_auto_restart_pending()
        {
            self.restart_count.store(count, Ordering::Relaxed);
            self.restart_exhaustion_notified.store(notified, Ordering::Relaxed);
        }
        if matches!(result, Ok(StartOutcome::Spawned)) { self.advance_supervision_epoch(); }
        if let Err(error) = &result { self.failed_user_start(error); }
        result
    }

    /// Refuse a server that is already up, and reset the auto-restart state that
    /// a user-initiated start begins from.
    fn prepare_for_start(&mut self) -> Result<(), String> {
        if matches!(
            self.status(),
            ServerStatus::Running | ServerStatus::Starting
        ) {
            return Err("Server is already running".to_string());
        }

        self.stable_running_since = None;
        // Reset auto-restart state on user-initiated start
        self.user_stopped.store(false, Ordering::Relaxed);
        self.auto_restart_pending.store(false, Ordering::Relaxed);
        self.reset_restart_count();
        Ok(())
    }

    /// Decide what to do about whatever holds the port before a spawn. `None`
    /// means go ahead and spawn; `Some` is a finished start with nothing to spawn.
    #[cfg(test)]
    fn settle_port(
        &mut self,
        origin: StartOrigin,
        ops: &dyn PortOps,
    ) -> Result<Option<StartOutcome>, String> {
        self.settle_port_validated(origin, ops, &Ok(()))
    }

    fn settle_port_validated(
        &mut self,
        origin: StartOrigin,
        ops: &dyn PortOps,
        runtime: &Result<(), String>,
    ) -> Result<Option<StartOutcome>, String> {
        self.adoption_refusal = None;
        let prep = prepare_port_validated(origin, self.config.port, ops, runtime)?;
        if matches!(prep, PortPrep::AdoptOwn(_)) {
            self.adoption_refusal = runtime.clone().err();
        }
        match prep {
            PortPrep::Ready => Ok(None),
            PortPrep::Adopt(port) | PortPrep::AdoptOwn(port) => {
                // The port is served by a daemon this app did not start: there is
                // no child, so the manager is idle, and the caller shows the
                // daemon instead.
                self.advance_supervision_epoch();
                *lock_or_recover(&self.status) = ServerStatus::Stopped;
                Ok(Some(StartOutcome::Adopted(port)))
            }
        }
    }

    /// Internal: spawn the server process and start health polling.
    fn start_server_process(&mut self, origin: StartOrigin) -> Result<StartOutcome, String> {
        let selection = self.select_and_probe_launch();
        self.start_server_process_with(origin, selection)
    }

    fn start_server_process_with(
        &mut self,
        origin: StartOrigin,
        selection: Result<LaunchSelection, String>,
    ) -> Result<StartOutcome, String> {
        // Clear stale logs from any previous run so the buffer only
        // contains output from the current server process.
        lock_or_recover(&self.log_buffer).clear();

        let prepared = (|| {
            // Recheck readability without changing the environment already tested.
            config::load_launch_overrides()?;
            self.launch_resolutions()?;
            match &selection {
                Ok(sel) => Ok(Some(sel.cli_js.clone())),
                Err(_) => Ok(self.launch_cli_js.clone()),
            }
        })();
        let cli_js = match prepared {
            Ok(path) => path,
            Err(e) => {
                return Err(if selection.is_err() {
                    self.runtime_refused(e)
                } else {
                    e
                })
            }
        };

        // Adoption needs no runtime. Only a validated spawn can reclaim an
        // owned orphan or reap its tunnel (#8267, #8388, #2835).
        let pid_file = self.pid_file.clone();
        let log_buffer = Arc::clone(&self.log_buffer);
        let ops = RealPortOps {
            cli_js: cli_js.as_deref(),
            pid_file: pid_file.as_deref(),
            log_buffer: &log_buffer,
        };
        self.start_selected_with(origin, selection, &ops, Self::spawn_server)
    }

    fn start_selected_with(
        &mut self,
        origin: StartOrigin,
        selection: Result<LaunchSelection, String>,
        ops: &dyn PortOps,
        spawn: impl FnOnce(&mut Self, LaunchSelection) -> Result<StartOutcome, String>,
    ) -> Result<StartOutcome, String> {
        let runtime = selection.as_ref().map(|_| ()).map_err(Clone::clone);
        match self.settle_port_validated(origin, ops, &runtime) {
            Ok(Some(outcome)) => return Ok(outcome),
            Err(e) => {
                return Err(if runtime.as_ref().err() == Some(&e) {
                    self.runtime_refused(e)
                } else {
                    e
                })
            }
            Ok(None) => {}
        }
        spawn(self, selection?)
    }

    /// Spawn `<node_path> <cli_js> start --no-supervisor`, record its pid and start
    /// health polling. The port has already been settled.
    fn spawn_server(&mut self, selection: LaunchSelection) -> Result<StartOutcome, String> {
        let mut cmd = self.server_command(&selection)?;
        *lock_or_recover(&self.status) = ServerStatus::Starting;

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn server: {}", e))?;

        // Capture stdout in background thread. Unprefixed — stdout is the
        // default source; stderr and health-poll lines are source-tagged.
        let log_buf = self.log_buffer.clone();
        if let Some(stdout) = child.stdout.take() {
            let buf = log_buf.clone();
            thread::spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines().map_while(Result::ok) {
                    Self::push_log_line(&buf, line);
                }
            });
        }

        // Capture stderr in background thread, prefixed so operators can
        // distinguish normal stdout from error output in the log panel.
        if let Some(stderr) = child.stderr.take() {
            let buf = log_buf;
            thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    Self::push_log_line(&buf, format!("[stderr] {}", line));
                }
            });
        }

        // Record who we spawned, so a later launch can tell this server from a
        // daemon somebody else started (#8388). Best effort: without the record
        // a surviving orphan is adopted rather than replaced, which is safe.
        if let Some(path) = self.pid_file.as_deref() {
            if let Err(e) = owned_server::record_pid(path, child.id()) {
                eprintln!("[tray] could not record the server pid at {}: {}", path.display(), e);
            }
        }
        self.child = Some(child);
        self.child_started = Some(Instant::now());
        self.child_ready.store(false, Ordering::SeqCst);

        // Start health polling in background
        self.start_health_poll();

        Ok(StartOutcome::Spawned)
    }

    /// Internal: kill the child process and clear the handle.
    /// Does NOT change status — callers decide what status to set.
    fn kill_child(&mut self) {
        self.stable_running_since = None;
        // Stop health polling by advancing generation (old threads will see mismatch and exit)
        self.health_generation.fetch_add(1, Ordering::SeqCst);

        if let (Some(path), Some(child)) = (self.pid_file.as_deref(), self.child.as_ref()) {
            // This server is about to be gone; its record must not outlive it.
            owned_server::clear_pid_if(path, child.id());
        }

        if let Some(ref mut child) = self.child {
            // Only send SIGTERM if the child is still running
            match child.try_wait() {
                Ok(Some(_)) | Err(_) => {
                    // Child already exited or cannot be inspected; skip signalling
                }
                Ok(None) => {
                    // Send graceful termination signal
                    #[cfg(unix)]
                    {
                        // SAFETY: We just confirmed the child is still running via try_wait().
                        // The PID (child.id()) belongs to our direct child process, which
                        // has not yet exited, so PID reuse cannot occur here.
                        unsafe {
                            libc::kill(child.id() as i32, libc::SIGTERM);
                        }
                    }
                    #[cfg(windows)]
                    {
                        // Windows: no SIGTERM, kill directly
                        let _ = child.kill();
                    }

                    // Wait up to 5 seconds for graceful shutdown
                    let start = Instant::now();
                    loop {
                        match child.try_wait() {
                            Ok(Some(_)) => break,
                            Ok(None) => {
                                if start.elapsed() > Duration::from_secs(5) {
                                    // Force kill
                                    let _ = child.kill();
                                    let _ = child.wait();
                                    break;
                                }
                                thread::sleep(Duration::from_millis(100));
                            }
                            Err(_) => break,
                        }
                    }
                }
            }
        }

        self.child = None;
    }

    /// Internal stop: kill process and set status to Stopped.
    fn stop_process(&mut self) {
        self.kill_child();
        *lock_or_recover(&self.status) = ServerStatus::Stopped;
    }

    /// Stop the server process gracefully. Prevents auto-restart.
    pub fn stop(&mut self) {
        self.advance_supervision_epoch();
        self.user_stopped.store(true, Ordering::Relaxed);
        self.auto_restart_pending.store(false, Ordering::Relaxed);
        // #6645 — the node server owns cloudflared as a GRANDCHILD. kill_child
        // only signals the direct child (TerminateProcess on Windows gives it no
        // cleanup window), so the server's own tunnel.stop() never runs and
        // cloudflared is orphaned — the public *.trycloudflare.com URL then
        // outlives the app. kill_orphan_cloudflared previously ran ONLY on
        // start(), so an orphaned tunnel stayed live between quit and next
        // launch. Reap it here too (this covers user-stop, window close/exit,
        // and Drop, which all route through stop()). Only when a child actually
        // existed — a childless stop() (e.g. unit tests, or stop with no server
        // running) must NOT spawn a process scan or risk killing an unrelated
        // cloudflared. No-op when the server already stopped its own tunnel
        // (graceful POSIX shutdown).
        self.has_live_child(); // Release a dead, unhealthy child before any by-port reap.
        let had_child = self.child.is_some();
        self.stop_process();
        if had_child {
            Self::kill_orphan_cloudflared(self.config.port, &self.log_buffer);
        }
    }

    /// Validate the replacement before stopping the current server.
    pub fn restart(&mut self, origin: StartOrigin) -> Result<StartOutcome, String> {
        let selection = self.select_and_probe_launch();
        self.restart_with(origin, selection, Self::start_server_process_with)
    }

    /// `restart` with the spawn injected, so the stop-then-start sequencing is
    /// testable without spawning a server.
    fn restart_with(
        &mut self,
        origin: StartOrigin,
        selection: Result<LaunchSelection, String>,
        spawn: impl FnOnce(
            &mut Self,
            StartOrigin,
            Result<LaunchSelection, String>,
        ) -> Result<StartOutcome, String>,
    ) -> Result<StartOutcome, String> {
        if let Err(e) = &selection {
            if self.has_live_child() {
                return Err(self.runtime_refused(e.clone()));
            }
            self.auto_restart_pending.store(false, Ordering::Relaxed);
            self.release_for_service(); // Retain ownership until its tunnel is reaped.
            let result = spawn(self, origin, selection).map_err(|e| self.runtime_refused(e));
            if let Err(error) = &result { self.failed_user_start(error); }
            return result;
        }
        self.stop_process();
        self.prepare_for_start()?;
        let result = spawn(self, origin, selection);
        if matches!(result, Ok(StartOutcome::Spawned)) { self.advance_supervision_epoch(); }
        if let Err(error) = &result { self.failed_user_start(error); }
        result
    }

    fn server_command(&self, selection: &LaunchSelection) -> Result<Command, String> {
        let LaunchSelection { node_path, cli_js } = selection;
        // Before anything is touched: a bad config value refuses the start.
        let (tunnel, host) = self.launch_resolutions()?;

        // Build command
        let mut cmd = Command::new(node_path);
        runtime_probe::apply_runtime_environment(&mut cmd, node_path);
        cmd.arg(cli_js).arg("start");

        // Pass config as env vars (same pattern as supervisor.js)
        if let Some(ref token) = self.config.api_token {
            cmd.env("API_TOKEN", token);
        }
        cmd.env("PORT", self.config.port.to_string());
        if let Some(ref cwd) = self.config.cwd {
            cmd.env("CHROXY_CWD", cwd);
        }
        if let Some(ref model) = self.config.model {
            cmd.env("CHROXY_MODEL", model);
        }
        // Tunnel mode and bind host (#8890, #5356). `config.json` wins: when it
        // sets `tunnel` / `host` the variable is REMOVED (not merely left unset,
        // so an inherited value cannot shadow the file either) and the server
        // reads the file itself, from the same config dir. Otherwise the app's
        // tunnel mode is passed as `CHROXY_TUNNEL`, and the host is pinned to
        // 127.0.0.1 unless the user exposed the app on the LAN, in which case the
        // variable is cleared so the server keeps its 0.0.0.0 default. The
        // control socket drives a billed claude PTY and takes a token over the
        // wire, which is why loopback is the default.
        apply_env_action(&mut cmd, "CHROXY_TUNNEL", &tunnel.env);
        apply_env_action(&mut cmd, "CHROXY_HOST", &host.env);
        for conflict in [&tunnel.conflict, &host.conflict].into_iter().flatten() {
            Self::push_log_line(&self.log_buffer, conflict.clone());
        }
        // Mark this as a bundled .app launch so the doctor Dependencies check
        // downgrades to `warn` instead of `fail` — end users can't run
        // `npm install` to fix a broken bundle; they need to reinstall.
        cmd.env("CHROXY_BUNDLED", "1");
        // No supervisor — tray app IS the supervisor
        cmd.arg("--no-supervisor");

        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        Ok(cmd)
    }

    /// Attempt auto-restart after crash detection.
    /// Increments restart count. Returns Err if max attempts exceeded or start fails.
    ///
    /// `origin` is passed by the caller like any other start. The supervisor loop
    /// passes [`StartOrigin::Launch`]: it must be able to clear an orphan of the
    /// app's own server, and, because that origin never stops anything it cannot
    /// prove it started, a daemon that took the port after the crash is adopted
    /// or refused, never replaced (#8388).
    pub fn try_auto_restart(&mut self, origin: StartOrigin) -> Result<StartOutcome, String> {
        self.auto_restart_select_with(origin, Self::select_and_probe_launch)
    }

    fn auto_restart_select_with(
        &mut self,
        origin: StartOrigin,
        select: impl FnOnce(&mut Self) -> Result<LaunchSelection, String>,
    ) -> Result<StartOutcome, String> {
        self.check_restart_cap()?;
        let selection = select(self);
        self.auto_restart_with(origin, selection, Self::start_server_process_with)
    }

    /// `try_auto_restart` with the spawn injected, so what a crash restart does
    /// with each outcome is testable without spawning a server.
    fn auto_restart_with(
        &mut self,
        origin: StartOrigin,
        selection: Result<LaunchSelection, String>,
        spawn: impl FnOnce(
            &mut Self,
            StartOrigin,
            Result<LaunchSelection, String>,
        ) -> Result<StartOutcome, String>,
    ) -> Result<StartOutcome, String> {
        self.check_restart_cap()?;
        if let Err(e) = &selection {
            if self.has_live_child() {
                return Err(self.runtime_refused(e.clone()));
            }
            self.auto_restart_pending.store(false, Ordering::Relaxed);
            self.release_for_service(); // Retain ownership until its tunnel is reaped.
            return spawn(self, origin, selection).map_err(|e| self.runtime_refused(e));
        }
        self.restart_count.fetch_add(1, Ordering::Relaxed);

        self.auto_restart_pending.store(false, Ordering::Relaxed);
        *lock_or_recover(&self.status) = ServerStatus::Restarting;
        self.kill_child();
        match spawn(self, origin, selection) {
            Ok(outcome) => {
                if let StartOutcome::Adopted(_) = outcome {
                    // Another daemon took the port after the crash and the app
                    // is using it: nothing of ours is left to restart.
                    *lock_or_recover(&self.status) = ServerStatus::Stopped;
                    self.auto_restart_pending.store(false, Ordering::Relaxed);
                }
                Ok(outcome)
            }
            Err(e) => {
                *lock_or_recover(&self.status) = ServerStatus::Error(e.clone());
                self.auto_restart_pending.store(true, Ordering::Relaxed);
                Err(e)
            }
        }
    }

    fn check_restart_cap(&mut self) -> Result<(), String> {
        if self.restart_count() < Self::MAX_RESTART_ATTEMPTS {
            return Ok(());
        }
        self.auto_restart_pending.store(false, Ordering::Relaxed);
        let cause = match self.status() {
            ServerStatus::Error(cause) => format!(". Last error: {cause}"),
            _ => String::new(),
        };
        let message = format!("Auto-restart failed after {} attempts{cause}", Self::MAX_RESTART_ATTEMPTS);
        *lock_or_recover(&self.status) = ServerStatus::Error(message.clone());
        Err(message)
    }

    /// Consumed by the monitor before backoff, notifications or preflight.
    pub fn restart_decision(&mut self) -> RestartDecision {
        self.restart_decision_at(Instant::now())
    }

    fn restart_decision_at(&mut self, now: Instant) -> RestartDecision {
        if self.status() == ServerStatus::Running {
            let since = self.stable_running_since.get_or_insert(now);
            if now.saturating_duration_since(*since) >= Duration::from_secs(60) {
                self.reset_restart_count();
            }
        } else {
            self.stable_running_since = None;
        }
        if !self.is_auto_restart_pending() || !matches!(self.status(), ServerStatus::Error(_)) {
            return RestartDecision::Observe;
        }
        if let Err(message) = self.check_restart_cap() {
            return if self.restart_exhaustion_notified.swap(true, Ordering::Relaxed) {
                RestartDecision::Observe
            } else { RestartDecision::Exhausted(message) };
        }
        RestartDecision::Retry { attempt: self.restart_count() + 1, backoff: self.restart_backoff() }
    }

    /// Hand the port over to an installed chroxy service (#8890): retire the
    /// health monitor (its generation is advanced, so a late successful probe, such
    /// as the service's own answer, can no longer write `Running`), and end and
    /// forget the owned child and its pid record. Unlike [`Self::stop`] this does
    /// NOT reap cloudflared by port: the tunnel on this port may be the service's.
    /// It reaps only the tunnel the app can prove its own server started (#8893):
    /// on Unix a cloudflared on this port still in the app's process group, on
    /// Windows one whose parent pid is the dead server's (see
    /// [`Self::reap_own_orphaned_cloudflared`]). With no owned child nothing is
    /// reaped. Does not change the status; callers decide it.
    pub fn release_for_service(&mut self) {
        self.release_for_service_with(Self::reap_own_orphaned_cloudflared);
    }

    /// [`Self::release_for_service`] with the own-tunnel reap injected; `reap`
    /// receives `(port, server pid, log buffer)` and runs only if there was a child.
    fn release_for_service_with(
        &mut self,
        reap: impl FnOnce(u16, u32, &Arc<Mutex<VecDeque<String>>>),
    ) {
        // Captured before `kill_child` drops the handle.
        let server_pid = self.child.as_ref().map(|c| c.id());
        self.kill_child();
        if let Some(pid) = server_pid {
            reap(self.config.port, pid, &self.log_buffer);
        }
    }

    /// A crash restart found an installed chroxy service serving the port and the
    /// app adopted it (#8890): nothing of ours is left to restart or monitor.
    pub fn adopt_service_after_crash(&mut self) {
        self.advance_supervision_epoch();
        self.release_for_service();
        *lock_or_recover(&self.status) = ServerStatus::Stopped;
        self.auto_restart_pending.store(false, Ordering::Relaxed);
    }

    /// A user Restart of the app's own server with a service installed: end the
    /// owned server and stay stopped, with no restart pending. The caller then
    /// waits for the service with the manager lock released.
    ///
    /// Reaps the app's OWN cloudflared like [`Self::stop`] does (on Windows, or
    /// after the 5 s force-kill, the server never stopped its tunnel and it would
    /// otherwise stay public and point at the port the service is about to take).
    /// Safe here, unlike on the crash path: the app held the port, so the service
    /// was not running and this tunnel is not its.
    pub fn stop_for_service_handoff(&mut self) {
        self.stop_for_service_handoff_with(Self::kill_orphan_cloudflared);
    }

    fn stop_for_service_handoff_with(
        &mut self,
        reap: impl FnOnce(u16, &Arc<Mutex<VecDeque<String>>>),
    ) {
        self.advance_supervision_epoch();
        let had_child = self.child.is_some();
        // The by-port reap below subsumes the proven-own one, so skip the latter.
        self.release_for_service_with(|_, _, _| {});
        *lock_or_recover(&self.status) = ServerStatus::Stopped;
        self.auto_restart_pending.store(false, Ordering::Relaxed);
        if had_child {
            reap(self.config.port, &self.log_buffer);
        }
    }

    /// Sleep in short increments, checking the generation counter between each.
    /// Returns `true` if the full duration elapsed, `false` if generation changed.
    fn sleep_interruptible(dur: Duration, generation: &AtomicU64, my_gen: u64) -> bool {
        let step = Duration::from_millis(100);
        let mut remaining = dur;
        while remaining > Duration::ZERO {
            let chunk = remaining.min(step);
            thread::sleep(chunk);
            if generation.load(Ordering::SeqCst) != my_gen {
                return false;
            }
            remaining = remaining.saturating_sub(chunk);
        }
        true
    }

    /// Poll every 2s during startup, then every 5s after a timeout or recovery.
    /// Keep observing a late-healthy child until its generation is retired. Signals auto-restart on crash detection.
    /// Uses a generation counter to ensure old threads exit when a new poll starts.
    fn start_health_poll(&self) {
        self.start_health_poll_with(
            Arc::new(|port| tray_state::probe_port(port, Duration::from_secs(2))),
            // Read when a crash is flagged, so a service installed since the
            // server started still counts (#8890).
            Arc::new(tray_state::chroxy_service_installed),
        );
    }

    /// [`Self::start_health_poll`] with the probe passed in: what a challenge to
    /// `port` found. The real one ([`tray_state::probe_port`]) reads the token fresh
    /// on every call and retries once with a freshly loaded token.
    ///
    /// `service_blocks_spawn` says whether a chroxy service is installed (or not
    /// ruled out) at the moment a crash is flagged. With one, the monitor stops
    /// there for good: a different daemon, the service, may take the port and
    /// answer, and must never write `Running` over the crash (#8890). Without
    /// one it keeps probing, so a later answer from this server recovers the
    /// status until lifetime supervision handles the pending restart.
    fn start_health_poll_with(
        &self,
        probe: Arc<dyn Fn(u16) -> PortState + Send + Sync>,
        service_blocks_spawn: Arc<dyn Fn() -> bool + Send + Sync>,
    ) {
        self.start_health_poll_timed(probe, service_blocks_spawn, Duration::from_secs(60), Duration::from_secs(2), Duration::from_secs(5));
    }

    fn start_health_poll_timed(&self, probe: Arc<dyn Fn(u16) -> PortState + Send + Sync>, service_blocks_spawn: Arc<dyn Fn() -> bool + Send + Sync>, startup_timeout: Duration, startup_interval: Duration, monitor_interval: Duration) -> thread::JoinHandle<()> {
        let status = self.status.clone();
        let port = self.config.port;
        let generation = self.health_generation.clone();
        let child_ready = self.child_ready.clone();
        let user_stopped = self.user_stopped.clone();
        let auto_restart_pending = self.auto_restart_pending.clone();
        // Clone the shared log buffer so the health thread can surface
        // its own events (attempt counts, timeouts, connect errors) to
        // the dashboard via get_startup_logs (issue #2846).
        let log_buf = self.log_buffer.clone();

        // Advance generation so any existing poll thread sees a mismatch and exits
        let my_gen = generation.fetch_add(1, Ordering::SeqCst) + 1;

        thread::spawn(move || {
            let start = Instant::now();
            // The responder is `Running` only when it answers a fresh health
            // challenge with a proof bound to the token and to this port (loopback
            // 127.0.0.1, not localhost, to avoid IPv6 resolution issues in a macOS
            // GUI app context). A foreign process that answers 200 is not a start.
            // `probe` reads the token fresh on every call (the config file, then the
            // credential store) and retries once with a freshly loaded token when a
            // proof does not verify: a token rotated while the server runs is the
            // server's own, not a foreign answer.

            // Counters used for the timeout summary (issue #2835 sub-fix B).
            let mut attempts: u32 = 0;
            let mut non200: u32 = 0;
            let mut network_errors: u32 = 0;

            loop {
                if generation.load(Ordering::SeqCst) != my_gen {
                    return;
                }

                if start.elapsed() > startup_timeout {
                    let mut s = lock_or_recover(&status);
                    if generation.load(Ordering::SeqCst) != my_gen { return; }
                    if *s == ServerStatus::Starting {
                        let msg = format!(
                            "[health] TIMEOUT after 60s: {} attempt(s) total, {} non-200, {} network errors",
                            attempts, non200, network_errors
                        );
                        eprintln!("{}", msg);
                        Self::push_log_line(&log_buf, msg);
                        *s = ServerStatus::Error(format!(
                            "Health check timeout after 60s ({} attempts: {} non-200, {} errors)",
                            attempts, non200, network_errors
                        ));
                    }
                }

                attempts += 1;
                let attempt_start = Instant::now();
                let observed = probe(port);
                let msg = format!(
                    "[health] attempt #{} port {} -> {} ({}ms)",
                    attempts,
                    port,
                    describe_probe(observed),
                    attempt_start.elapsed().as_millis()
                );
                eprintln!("{}", msg);
                Self::push_log_line(&log_buf, msg);
                match observed {
                    PortState::Chroxy(_) => {
                        // Re-check the generation under the status lock
                        // (#5495): this request may have been in flight
                        // when the child-exit path (or kill_child) bumped
                        // the generation and resolved status — a late answer
                        // must not overwrite Error/Stopped post-mortem.
                        let mut s = lock_or_recover(&status);
                        if generation.load(Ordering::SeqCst) != my_gen {
                            return;
                        }
                        child_ready.store(true, Ordering::SeqCst);
                        *s = ServerStatus::Running;
                        break;
                    }
                    PortState::Foreign(_) => non200 += 1,
                    PortState::Free => network_errors += 1,
                }

                let interval = if start.elapsed() > startup_timeout { monitor_interval } else { startup_interval };
                if !Self::sleep_interruptible(interval, &generation, my_gen) {
                    return;
                }
            }

            // Continue monitoring while running
            loop {
                if generation.load(Ordering::SeqCst) != my_gen {
                    return;
                }

                if !Self::sleep_interruptible(monitor_interval, &generation, my_gen) {
                    return;
                }

                match probe(port) {
                    PortState::Chroxy(_) => {
                        // Same in-flight guard as the startup loop: an answer
                        // that raced a generation bump must not resurrect a
                        // resolved status (#5495).
                        let mut s = lock_or_recover(&status);
                        if generation.load(Ordering::SeqCst) != my_gen {
                            return;
                        }
                        child_ready.store(true, Ordering::SeqCst);
                        *s = ServerStatus::Running;
                    }
                    other => {
                        // No answer, or an answer without a valid proof (the
                        // server died and something else took the port).
                        let mut s = lock_or_recover(&status);
                        if generation.load(Ordering::SeqCst) != my_gen { return; }
                        if *s == ServerStatus::Running {
                            let msg = format!(
                                "[health] monitor port {} -> {}: server stopped responding",
                                port,
                                describe_probe(other)
                            );
                            eprintln!("{}", msg);
                            Self::push_log_line(&log_buf, msg);
                            *s = ServerStatus::Error("Server stopped responding".to_string());
                            // Signal auto-restart unless user explicitly stopped
                            if !user_stopped.load(Ordering::Relaxed) {
                                auto_restart_pending.store(true, Ordering::Relaxed);
                            }
                            // With a service installed the crash is TERMINAL for this
                            // monitor (#8890): it must not keep probing and write
                            // `Running` again if the service takes the port. Recovery
                            // goes through the restart, which starts a new monitor
                            // under a new generation. With none, keep probing.
                            if service_blocks_spawn() {
                                return;
                            }
                        }
                    }
                }
            }
        })
    }

    /// Resolve the chroxy CLI entry point (cli.js).
    /// Checks: bundled resources (next-to-exe on Windows/Linux, Contents/Resources
    /// on macOS), monorepo relative, CHROXY_SERVER_PATH env, `which`/`where chroxy`.
    fn resolve_cli_js_until(until: Instant) -> Result<PathBuf, String> {
        // Strategy 1: Bundled with the installed desktop app. Tauri v2 stages
        // `bundle.resources` next to the executable on Windows (MSI) and Linux
        // (AppImage/deb), and under Contents/Resources on macOS. #6640 — the old
        // code only checked the macOS layout, so the installed Windows/Linux tray
        // could never find its own bundled server and failed to start the daemon.
        if let Ok(exe) = std::env::current_exe() {
            for bundled in bundled_cli_js_candidates(&exe) {
                if bundled.exists() {
                    return Ok(bundled);
                }
            }
        }

        // Strategy 2: Monorepo path relative to the Tauri binary.
        // Walk up to 6 parent directories to find the monorepo root.
        // In dev: packages/desktop/src-tauri/target/debug/chroxy-desktop (5 levels up)
        // In release: packages/desktop/src-tauri/target/release/chroxy-desktop (5 levels up)
        // Extra level provides margin for nested build configurations.
        if let Ok(exe) = std::env::current_exe() {
            let mut dir = exe.parent().map(|p| p.to_path_buf());
            for _ in 0..6 {
                if let Some(d) = dir {
                    let cli = d.join("packages/server/src/cli.js");
                    if cli.exists() {
                        return Ok(cli);
                    }
                    dir = d.parent().map(|p| p.to_path_buf());
                } else {
                    break;
                }
            }
        }

        // Strategy 3: CHROXY_SERVER_PATH env — canonicalize and verify it's a .js file
        if let Ok(path) = std::env::var("CHROXY_SERVER_PATH") {
            let p = PathBuf::from(&path);
            if let Ok(canonical) = p.canonicalize() {
                let is_js = canonical
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("js"))
                    .unwrap_or(false);
                if canonical.is_file() && is_js {
                    return Ok(canonical);
                }
            }
        }

        // Strategy 4: `which chroxy` (Unix) / `where chroxy` (Windows) and resolve to its cli.js
        #[cfg(unix)]
        let which_cmd = "which";
        #[cfg(windows)]
        let which_cmd = "where";
        if let Ok(output) = runtime_probe::run_lookup(Command::new(which_cmd).arg("chroxy"), until) {
            // #6640 — `where` on Windows can print multiple matches (one per
            // line, e.g. chroxy + chroxy.cmd); take only the first. `which`
            // prints a single path. Without this, a multi-line string becomes a
            // single nonsensical PathBuf.
            let which_path = String::from_utf8_lossy(&output.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            if !which_path.is_empty() {
                // chroxy bin is a Node script, the actual cli.js should be nearby
                let p = PathBuf::from(&which_path);
                if p.exists() {
                    return Ok(p);
                }
            }
        }

        runtime_probe::remaining(until)?;
        Err(
            "Could not find chroxy server. Checked: bundled resources (next-to-exe on Windows/Linux, Contents/Resources on macOS), monorepo layout, CHROXY_SERVER_PATH env, and PATH (which/where chroxy)."
                .to_string(),
        )
    }
}

/// Candidate `cli.js` locations for a bundled desktop install, derived from the
/// desktop binary path and ordered by preference. Existence is checked by the
/// caller. #6640 — the next-to-exe layout must come first so the installed
/// Windows MSI (`<install>\server\src\cli.js`) and Linux AppImage/deb resolve;
/// macOS `.app` places resources under `Contents/Resources` instead.
fn bundled_cli_js_candidates(exe: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    // Windows (MSI) + Linux (AppImage/deb): resources sit next to the exe.
    if let Some(dir) = exe.parent() {
        candidates.push(dir.join("server").join("src").join("cli.js"));
    }
    // macOS .app: Contents/MacOS/<bin> -> Contents/Resources/server/src/cli.js
    if let Some(contents_dir) = exe.parent().and_then(|p| p.parent()) {
        candidates.push(
            contents_dir
                .join("Resources")
                .join("server")
                .join("src")
                .join("cli.js"),
        );
    }
    candidates
}

/// One line for the health log: what a challenge to the server's port found.
fn describe_probe(observed: PortState) -> &'static str {
    match observed {
        PortState::Chroxy(_) => "answered the challenge with a valid proof",
        PortState::Foreign(_) => "answered without a valid proof",
        PortState::Free => "no answer",
    }
}

impl Drop for ServerManager {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    // --- an automatic start stops only what it can prove it started (#8267, #8388) ---

    use std::cell::RefCell;

    /// Records every effect `prepare_port_with` asks for.
    struct Rec {
        held: PortState,
        own: Vec<u32>,
        log: RefCell<Vec<String>>,
        service: tray_state::ServiceDetection,
        service_probe: PortState,
    }

    impl Rec {
        fn new(held: PortState, own: &[u32]) -> Self {
            Self {
                held,
                own: own.to_vec(),
                log: RefCell::new(Vec::new()),
                service: tray_state::ServiceDetection::Absent,
                service_probe: PortState::Free,
            }
        }
        /// A chroxy service is installed; `service_probe` is what the single
        /// backstop probe sees.
        fn with_service(mut self, service_probe: PortState) -> Self {
            self.service = tray_state::ServiceDetection::Installed;
            self.service_probe = service_probe;
            self
        }
        /// A definition file with no install record: cannot rule a service out.
        fn with_indeterminate_service(mut self, service_probe: PortState) -> Self {
            self.service = tray_state::ServiceDetection::Indeterminate("/d/chroxy.plist".into());
            self.service_probe = service_probe;
            self
        }
        fn log(&self) -> Vec<String> {
            self.log.borrow().clone()
        }
    }

    impl PortOps for Rec {
        fn probe(&self, _: u16) -> PortState {
            self.log.borrow_mut().push("probe".into());
            self.held
        }
        fn is_held(&self, _: u16) -> bool {
            self.log.borrow_mut().push("is_held".into());
            self.held.is_occupied()
        }
        fn own_holder_pids(&self, _: u16) -> Vec<u32> {
            self.log.borrow_mut().push("own_holder_pids".into());
            self.own.clone()
        }
        fn terminate(&self, pids: &[u32]) {
            self.log.borrow_mut().push(format!("terminate{:?}", pids));
        }
        fn kill_tunnels(&self, _: u16) {
            self.log.borrow_mut().push("kill_tunnels".into());
        }
        fn service_detection(&self) -> tray_state::ServiceDetection {
            self.service.clone()
        }
        fn probe_service_daemon(&self, _: u16) -> PortState {
            self.log.borrow_mut().push("probe_service_daemon".into());
            self.service_probe
        }
    }

    #[test]
    fn refused_runtime_adopts_our_answering_orphan_and_leaves_a_silent_one() {
        let refused = Err("fixture refusal".to_string());
        let rec = Rec::new(PortState::Chroxy(8765), &[42]);
        assert_eq!(prepare_port_validated(StartOrigin::Launch, 8765, &rec, &refused), Ok(PortPrep::AdoptOwn(8765)));
        assert_eq!(rec.log(), vec!["probe".to_string(), "own_holder_pids".to_string()]);
        let rec = Rec::new(PortState::Foreign(8765), &[42]);
        assert_eq!(prepare_port_validated(StartOrigin::Launch, 8765, &rec, &refused), Err("fixture refusal".to_string()));
        assert_eq!(rec.log(), vec!["probe".to_string(), "own_holder_pids".to_string()]);
    }

    // --- the service restart gap (#8890) ---

    #[test]
    fn launch_with_a_service_and_a_free_port_never_spawns() {
        // Wait ends with the service up: adopt it, spawn nothing, reap nothing.
        let rec = Rec::new(PortState::Free, &[]).with_service(PortState::Chroxy(8765));
        assert_eq!(prepare_port_with(StartOrigin::Launch, 8765, &rec), Ok(PortPrep::Adopt(8765)));
        assert_eq!(rec.log(), vec!["probe".to_string(), "probe_service_daemon".to_string()]);
    }

    #[test]
    fn launch_with_a_service_that_never_answers_refuses_instead_of_spawning() {
        for after in [PortState::Free, PortState::Foreign(8765)] {
            let rec = Rec::new(PortState::Free, &[]).with_service(after);
            let err = prepare_port_with(StartOrigin::Launch, 8765, &rec).unwrap_err();
            assert!(err.contains("chroxy service") && !err.is_empty(), "{}", err);
            assert!(!rec.log().iter().any(|l| l == "kill_tunnels"), "a refusal reaps nothing: {:?}", rec.log());
        }
        let rec = Rec::new(PortState::Free, &[]).with_service(PortState::Free);
        assert!(prepare_port_with(StartOrigin::Launch, 8765, &rec).unwrap_err().contains("chroxy service start"));
    }

    #[test]
    fn the_backstop_probes_once_and_never_waits() {
        // Held under the manager lock: exactly one probe_service_daemon, and no
        // other effect (nothing reaped, nothing terminated, no second probe).
        for seen in [PortState::Free, PortState::Foreign(8765), PortState::Chroxy(8765)] {
            let rec = Rec::new(PortState::Free, &[]).with_service(seen);
            let _ = prepare_port_with(StartOrigin::Launch, 8765, &rec);
            assert_eq!(
                rec.log(),
                vec!["probe".to_string(), "probe_service_daemon".to_string()],
                "{:?}",
                seen
            );
        }
    }

    #[test]
    fn a_user_start_with_a_service_and_a_free_port_never_spawns_or_reaps() {
        // The Start that raced an install, and the restart of the app's own server.
        let rec = Rec::new(PortState::Free, &[]).with_service(PortState::Chroxy(8765));
        assert_eq!(prepare_port_with(StartOrigin::User, 8765, &rec), Ok(PortPrep::Adopt(8765)));
        assert_eq!(rec.log(), vec!["is_held".to_string(), "probe_service_daemon".to_string()]);
        for after in [PortState::Free, PortState::Foreign(8765)] {
            let rec = Rec::new(PortState::Free, &[]).with_service(after);
            let err = prepare_port_with(StartOrigin::User, 8765, &rec).unwrap_err();
            assert!(err.contains("chroxy service"), "{}", err);
            assert!(!rec.log().iter().any(|l| l == "kill_tunnels" || l.starts_with("terminate")), "{:?}", rec.log());
        }
    }

    #[test]
    fn an_indeterminate_service_blocks_a_spawn_on_both_origins() {
        // A definition without the install record may still be registered: the
        // app must not spawn into its restart gap, and the refusal names the file.
        for origin in [StartOrigin::Launch, StartOrigin::User] {
            let rec = Rec::new(PortState::Free, &[]).with_indeterminate_service(PortState::Free);
            let err = prepare_port_with(origin, 8765, &rec).unwrap_err();
            assert!(err.contains("/d/chroxy.plist"), "{:?}: {}", origin, err);
            assert!(!rec.log().iter().any(|l| l == "kill_tunnels"), "{:?}", rec.log());
            let rec = Rec::new(PortState::Free, &[]).with_indeterminate_service(PortState::Chroxy(8765));
            assert_eq!(prepare_port_with(origin, 8765, &rec), Ok(PortPrep::Adopt(8765)), "{:?}", origin);
        }
    }

    #[test]
    fn a_user_start_without_a_service_is_unchanged_on_a_free_port() {
        let rec = Rec::new(PortState::Free, &[]);
        assert_eq!(prepare_port_with(StartOrigin::User, 8765, &rec), Ok(PortPrep::Ready));
        assert_eq!(rec.log(), vec!["is_held".to_string(), "kill_tunnels".to_string()]);
    }

    /// The injected "is a service installed" answer; no real filesystem is read.
    fn no_service() -> Arc<dyn Fn() -> bool + Send + Sync> {
        Arc::new(|| false)
    }
    fn with_service() -> Arc<dyn Fn() -> bool + Send + Sync> {
        Arc::new(|| true)
    }

    /// A probe whose answer the test flips, standing in for the service taking
    /// the port over after the app's server crashed.
    fn switchable_probe(mode: std::sync::Arc<std::sync::atomic::AtomicU8>) -> Arc<dyn Fn(u16) -> PortState + Send + Sync> {
        // 1 = nothing answers; anything else = a chroxy daemon answers.
        Arc::new(move |port| match mode.load(Ordering::SeqCst) {
            1 => PortState::Free,
            _ => PortState::Chroxy(port),
        })
    }

    #[test]
    fn a_late_health_answer_after_the_handoff_cannot_resurrect_the_old_server() {
        // The app's server runs, crashes (monitor flags Error + pending), and the
        // installed service then takes the port and ANSWERS the monitor's probes.
        // Once the manager has released for the service, that answer must not
        // write `Running` (it did: the monitor kept going after flagging the crash).
        let mode = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
        let mut mgr = polling_manager(8765);
        mgr.start_health_poll_with(switchable_probe(mode.clone()), with_service());
        assert!(wait_for(&mgr, |s| *s == ServerStatus::Running, 10));
        mode.store(1, Ordering::SeqCst); // crash: nothing answers
        assert!(wait_for(&mgr, |s| matches!(s, ServerStatus::Error(_)), 12), "{:?}", mgr.status());
        assert!(mgr.is_auto_restart_pending());

        mgr.release_for_service(); // the app hands over to the service
        mode.store(2, Ordering::SeqCst); // the service answers
        // Longer than one monitor interval (5 s): at least one more probe runs.
        assert!(
            !wait_for(&mgr, |s| *s == ServerStatus::Running, 7),
            "a late answer resurrected the old server: {:?}",
            mgr.status()
        );
        mgr.adopt_service_after_crash();
        assert_eq!(mgr.status(), ServerStatus::Stopped);
    }

    #[test]
    fn the_monitor_stops_after_flagging_a_crash_so_a_service_answer_cannot_resurrect_running() {
        // No release at all: the monitor itself must not write Running again once
        // it has flagged the crash and a different daemon answers (the window
        // between the crash and the supervisor accepting it).
        let mode = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
        let mgr = polling_manager(8765);
        mgr.start_health_poll_with(switchable_probe(mode.clone()), with_service());
        assert!(wait_for(&mgr, |s| *s == ServerStatus::Running, 10));
        mode.store(1, Ordering::SeqCst);
        assert!(wait_for(&mgr, |s| matches!(s, ServerStatus::Error(_)), 12), "{:?}", mgr.status());
        mode.store(2, Ordering::SeqCst); // the service answers BEFORE any cleanup
        assert!(
            !wait_for(&mgr, |s| *s == ServerStatus::Running, 7),
            "the old monitor resurrected Running: {:?}",
            mgr.status()
        );
        assert!(mgr.is_auto_restart_pending(), "the crash stays pending for the supervisor");
    }

    #[test]
    fn without_a_service_the_monitor_keeps_probing_and_a_later_answer_recovers_running() {
        // Pre-round-3 behaviour, which a user Restart relies on (it runs no
        // supervisor to consume the crash flag): one failed probe must not leave
        // the status Error for good.
        let mode = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
        let mgr = polling_manager(8765);
        mgr.start_health_poll_with(switchable_probe(mode.clone()), no_service());
        assert!(wait_for(&mgr, |s| *s == ServerStatus::Running, 10));
        mode.store(1, Ordering::SeqCst);
        assert!(wait_for(&mgr, |s| matches!(s, ServerStatus::Error(_)), 12), "{:?}", mgr.status());
        mode.store(2, Ordering::SeqCst); // this server answers again
        assert!(
            wait_for(&mgr, |s| *s == ServerStatus::Running, 12),
            "the monitor gave up for good with no service: {:?}",
            mgr.status()
        );
        let mut mgr = mgr;
        mgr.kill_child();
    }

    #[cfg(unix)]
    #[test]
    fn a_handoff_reaps_the_apps_own_tunnel_only_when_it_had_a_child() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mut mgr, _path) = manager_recording_in(dir.path());
        // No child: nothing to reap (a childless stop must not scan processes).
        let mut reaped = Vec::new();
        mgr.stop_for_service_handoff_with(|p, _| reaped.push(p));
        assert!(reaped.is_empty());
        // A child: its tunnel is reaped by the app's port, after the child ended.
        let script = dir.path().join("cli.js");
        std::fs::write(&script, "exec sleep 30\n").unwrap();
        assert_eq!(
            mgr.spawn_server(LaunchSelection {
                node_path: "/bin/sh".into(),
                cli_js: script.clone()
            }),
            Ok(StartOutcome::Spawned)
        );
        let port = mgr.config.port;
        mgr.stop_for_service_handoff_with(|p, _| reaped.push(p));
        assert_eq!(reaped, vec![port]);
        assert!(mgr.child.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_restart_handoff_forgets_the_child_its_pid_record_and_the_monitor() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mut mgr, path) = manager_recording_in(dir.path());
        let script = dir.path().join("cli.js");
        std::fs::write(&script, "exec sleep 30\n").unwrap();
        assert_eq!(
            mgr.spawn_server(LaunchSelection {
                node_path: "/bin/sh".into(),
                cli_js: script.clone()
            }),
            Ok(StartOutcome::Spawned)
        );
        let gen = mgr.health_generation.load(Ordering::SeqCst);
        mgr.stop_for_service_handoff();
        assert!(mgr.child.is_none(), "no owned child is retained");
        assert_eq!(owned_server::read_pid(&path), None);
        assert!(mgr.health_generation.load(Ordering::SeqCst) > gen, "the monitor is retired");
        assert_eq!(mgr.status(), ServerStatus::Stopped);
        assert!(!mgr.is_auto_restart_pending());
        // With no child, a later stop() has no tunnel cleanup to run.
        assert!(mgr.child.is_none());
    }

    fn procs_in(rows: &[(u32, u32, &str)]) -> Vec<(u32, u32, String)> {
        rows.iter().map(|(p, g, c)| (*p, *g, c.to_string())).collect()
    }

    #[test]
    fn own_cloudflared_is_reaped_and_the_services_on_the_same_port_is_kept() {
        let procs = procs_in(&[
            (100, 500, "cloudflared tunnel --url http://localhost:8765"), // the app's orphan
            (200, 900, "cloudflared tunnel --url http://localhost:8765"), // the service's
        ]);
        assert_eq!(own_cloudflared_pids(&procs, 8765, 500), vec![100]);
    }

    #[test]
    fn own_cloudflared_on_another_port_or_a_longer_port_is_kept() {
        let procs = procs_in(&[
            (100, 500, "cloudflared tunnel --url http://localhost:9000"),
            (101, 500, "cloudflared tunnel --url http://localhost:8765"),
        ]);
        assert_eq!(own_cloudflared_pids(&procs, 876, 500), Vec::<u32>::new());
        assert_eq!(own_cloudflared_pids(&procs, 8765, 500), vec![101]);
    }

    #[test]
    fn a_non_cloudflared_process_in_the_owner_group_is_kept() {
        let procs = procs_in(&[(100, 500, "node cli.js start --url http://localhost:8765")]);
        assert!(own_cloudflared_pids(&procs, 8765, 500).is_empty());
    }

    #[test]
    fn an_owner_id_of_zero_or_one_reaps_nothing() {
        let procs = procs_in(&[
            (100, 0, "cloudflared tunnel --url http://localhost:8765"),
            (101, 1, "cloudflared tunnel --url http://localhost:8765"),
        ]);
        assert!(own_cloudflared_pids(&procs, 8765, 0).is_empty());
        assert!(own_cloudflared_pids(&procs, 8765, 1).is_empty());
    }

    #[test]
    fn parse_ps_pgid_line_reads_pid_group_and_command_and_skips_malformed() {
        assert_eq!(
            parse_ps_pgid_line("  123   456 cloudflared tunnel --url http://localhost:1"),
            Some((123, 456, "cloudflared tunnel --url http://localhost:1".to_string()))
        );
        assert_eq!(parse_ps_pgid_line(""), None);
        assert_eq!(parse_ps_pgid_line("abc 456 cmd"), None);
        assert_eq!(parse_ps_pgid_line("123 xyz cmd"), None);
        assert_eq!(parse_ps_pgid_line("123 456"), None);
        assert_eq!(parse_ps_pgid_line("123"), None);
    }

    #[test]
    fn the_windows_orphan_script_targets_the_server_pid_and_refuses_a_live_one() {
        let script = orphaned_children_script(4242);
        assert!(script.contains("-Filter 'ProcessId=4242') { }"), "{}", script);
        assert!(script.contains("-Filter 'ParentProcessId=4242'"), "{}", script);
        assert!(script.contains("ProcessId,ParentProcessId,CommandLine"), "{}", script);
        assert!(script.contains("ConvertTo-Json -Compress"), "{}", script);
    }

    #[test]
    fn a_windows_child_of_the_dead_server_is_reaped_and_anothers_on_the_port_is_kept() {
        // What the orphan query returns, parsed and matched as the Windows reap
        // does: only a cloudflared whose parent is the dead server qualifies.
        let stdout = r#"[
            {"ProcessId":10,"ParentProcessId":4242,"CommandLine":"cloudflared.exe tunnel --url http://localhost:8765"},
            {"ProcessId":11,"ParentProcessId":777,"CommandLine":"cloudflared.exe tunnel --url http://localhost:8765"},
            {"ProcessId":12,"CommandLine":"cloudflared.exe tunnel --url http://localhost:8765"},
            {"ProcessId":13,"ParentProcessId":4242,"CommandLine":"node.exe cli.js start"}
        ]"#;
        let procs = parse_powershell_children_json(stdout);
        assert_eq!(procs.iter().map(|p| p.0).collect::<Vec<_>>(), vec![10, 11, 13]);
        assert_eq!(own_cloudflared_pids(&procs, 8765, 4242), vec![10]);
    }

    #[test]
    fn a_single_windows_child_object_parses_with_its_parent() {
        let stdout = r#"{"ProcessId":10,"ParentProcessId":4242,"CommandLine":"cloudflared tunnel --url http://127.0.0.1:8765"}"#;
        assert_eq!(
            parse_powershell_children_json(stdout),
            vec![(10, 4242, "cloudflared tunnel --url http://127.0.0.1:8765".to_string())]
        );
        assert!(parse_powershell_children_json("").is_empty());
    }

    #[test]
    fn a_failed_ps_enumeration_is_logged_and_reaps_nothing() {
        let log = Arc::new(Mutex::new(VecDeque::new()));
        let reaped = ServerManager::reap_own_cloudflared_in_group_with(8765, 500, &log, &|| {
            Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no ps"))
        });
        assert!(reaped.is_empty());
        assert!(lock_or_recover(&log).iter().any(|l| l.contains("not reaping")));
    }

    #[cfg(unix)]
    struct KillOnDrop(Vec<std::process::Child>);
    #[cfg(unix)]
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            for c in &mut self.0 {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    #[cfg(unix)]
    fn wait_exit(child: &mut std::process::Child, secs: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    // --- #9970: a test must never reap a real tunnel on the production port ---

    #[test]
    #[should_panic(expected = "production port 8765")]
    fn the_guard_refuses_the_production_port() {
        forbid_real_reap_on_production_port(8765);
    }

    #[test]
    fn the_guard_allows_other_ports() {
        forbid_real_reap_on_production_port(38919);
    }

    /// A `ps` listing naming only `pid` (a helper this test spawned) as a
    /// cloudflared tunnelling `port`, in process group `pgid`. Nothing real is
    /// listed, so a missing guard terminates only the helper.
    #[cfg(unix)]
    fn fake_ps(pid: u32, pgid: Option<u32>, port: u16) -> std::io::Result<std::process::Output> {
        use std::os::unix::process::ExitStatusExt;
        let group = pgid.map(|g| format!("{g} ")).unwrap_or_default();
        Ok(std::process::Output {
            status: std::process::ExitStatus::from_raw(0),
            stdout: format!("{pid} {group}cloudflared tunnel --url http://localhost:{port}\n").into_bytes(),
            stderr: Vec::new(),
        })
    }

    /// A real `ps -eo pid=,pgid=,command=` whose rows are cut to the pids in
    /// `owned`, the processes this test itself spawned. Group and port matching in
    /// the reap core does not prove a test owns a process (a dev script can share
    /// the group); this does, so a test that hands the core a live listing can
    /// only ever signal its own fakes (#9970).
    #[cfg(unix)]
    fn ps_of_owned(owned: &[u32]) -> std::io::Result<std::process::Output> {
        let mut out = Command::new("ps").args(["-eo", "pid=,pgid=,command="]).output()?;
        let kept: String = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter(|l| {
                l.split_whitespace()
                    .next()
                    .and_then(|t| t.parse::<u32>().ok())
                    .is_some_and(|pid| owned.contains(&pid))
            })
            .map(|l| format!("{l}\n"))
            .collect();
        out.stdout = kept.into_bytes();
        Ok(out)
    }

    /// Runs `reap` (which must hit the production-port tripwire) with a spawned
    /// `sleep` as the only possible victim, and proves the tripwire fired before
    /// anything was signalled: it panicked, and the helper is still running.
    #[cfg(unix)]
    fn assert_tripwire_fires_before_signalling(reap: impl FnOnce(u32)) {
        let mut helper = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = helper.id();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| reap(pid)));
        // Watch for a bounded interval: a SIGTERM in flight is not seen by one poll.
        let still_running = !wait_exit(&mut helper, 1);
        let _ = helper.kill();
        let _ = helper.wait();
        let err = outcome.expect_err("the tripwire did not fire");
        let msg = err
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| err.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_default();
        assert!(msg.contains("production port 8765"), "unexpected panic: {msg}");
        assert!(still_running, "the helper was signalled before the tripwire fired");
    }

    #[cfg(unix)]
    #[test]
    fn the_own_group_reap_refuses_the_production_port_before_signalling() {
        assert_tripwire_fires_before_signalling(|pid| {
            let log = Arc::new(Mutex::new(VecDeque::new()));
            ServerManager::reap_own_cloudflared_in_group_with(8765, 77, &log, &|| fake_ps(pid, Some(77), 8765));
        });
    }

    #[cfg(unix)]
    #[test]
    fn the_by_port_reap_refuses_the_production_port_before_signalling() {
        assert_tripwire_fires_before_signalling(|pid| {
            let log = Arc::new(Mutex::new(VecDeque::new()));
            ServerManager::kill_orphan_cloudflared_with(8765, &log, &|| fake_ps(pid, None, 8765));
        });
    }

    /// The real wrappers must signal nothing in a test build, whatever port. The
    /// only possible victim is a fake cloudflared this test spawned, in the test
    /// process's own group (so even the own-group reap would match it).
    #[cfg(unix)]
    #[test]
    fn the_real_reap_wrappers_signal_nothing_in_a_test_build() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::TempDir::new().unwrap();
        let bin = dir.path().join("cloudflared");
        std::fs::write(&bin, "#!/bin/sh\ntrap 'exit 0' TERM\nwhile :; do sleep 1; done\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let port = free_port();
        let url = format!("http://localhost:{}", port);
        let fake = Command::new(&bin).args(["tunnel", "--url", &url]).spawn().unwrap();
        let mut guard = KillOnDrop(vec![fake]);
        thread::sleep(Duration::from_millis(400)); // let it exec so `ps` shows the command
        let log = Arc::new(Mutex::new(VecDeque::new()));
        ServerManager::kill_orphan_cloudflared(port, &log);
        ServerManager::reap_own_orphaned_cloudflared(port, 0, &log);
        assert!(
            !wait_exit(&mut guard.0[0], 2),
            "a real reap wrapper signalled a process in a test build"
        );
    }

    #[cfg(unix)]
    fn reap_real_orphans_with_pgid(port: u16, pgid_for: impl Fn(u32) -> u32) -> (bool, bool) {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::CommandExt;
        // Distinct free ports per call (never 8765): tests run in parallel in one
        // process group. The listing is cut to the fakes spawned here.
        let dir = tempfile::TempDir::new().unwrap();
        let bin = dir.path().join("cloudflared");
        std::fs::write(&bin, "#!/bin/sh\ntrap 'exit 0' TERM\nwhile :; do sleep 1; done\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let url = format!("http://localhost:{}", port);
        let own = Command::new(&bin).args(["tunnel", "--url", &url]).spawn().unwrap();
        let foreign = Command::new(&bin)
            .args(["tunnel", "--url", &url])
            .process_group(0)
            .spawn()
            .unwrap();
        let mut guard = KillOnDrop(vec![own, foreign]);
        // Let the shells exec their script so `ps` shows the cloudflared command.
        thread::sleep(Duration::from_millis(400));

        // SAFETY: getpgrp has no preconditions.
        let own_pgid = unsafe { libc::getpgrp() } as u32;
        let log = Arc::new(Mutex::new(VecDeque::new()));
        let owned: Vec<u32> = guard.0.iter().map(|c| c.id()).collect();
        ServerManager::reap_own_cloudflared_in_group_with(port, pgid_for(own_pgid), &log, &|| {
            ps_of_owned(&owned)
        });
        let own_gone = wait_exit(&mut guard.0[0], 5);
        let foreign_gone = wait_exit(&mut guard.0[1], 1);
        (own_gone, foreign_gone)
    }

    #[cfg(unix)]
    #[test]
    fn a_real_own_orphan_is_reaped_and_a_same_port_tunnel_in_another_group_survives() {
        let (own_gone, foreign_gone) = reap_real_orphans_with_pgid(free_port(), |pgid| pgid);
        assert!(own_gone, "the app's own cloudflared was not reaped");
        assert!(!foreign_gone, "a tunnel the app did not start was reaped");
    }

    #[cfg(unix)]
    #[test]
    fn a_real_reap_with_the_wrong_group_touches_neither_tunnel() {
        let (own_gone, foreign_gone) = reap_real_orphans_with_pgid(free_port(), |pgid| pgid + 7919);
        assert!(!own_gone && !foreign_gone);
    }

    #[cfg(unix)]
    #[test]
    fn releasing_for_the_service_reaps_the_own_tunnel_for_the_port_and_server_pid() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mut mgr, _path) = manager_recording_in(dir.path());
        let script = dir.path().join("cli.js");
        std::fs::write(&script, "exec sleep 30\n").unwrap();
        assert_eq!(
            mgr.spawn_server(LaunchSelection {
                node_path: "/bin/sh".into(),
                cli_js: script.clone()
            }),
            Ok(StartOutcome::Spawned)
        );
        let pid = mgr.child.as_ref().unwrap().id();
        let port = mgr.config.port;
        let mut seen = Vec::new();
        mgr.release_for_service_with(|p, server, _| seen.push((p, server)));
        assert_eq!(seen, vec![(port, pid)]);
        assert!(mgr.child.is_none());
    }

    #[test]
    fn releasing_with_no_child_reaps_nothing_and_leaves_the_status_alone() {
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Error("crashed".into());
        let mut called = false;
        mgr.release_for_service_with(|_, _, _| called = true);
        assert!(!called);
        assert_eq!(mgr.status(), ServerStatus::Error("crashed".into()));
    }

    #[test]
    fn a_crash_restart_that_gives_up_for_the_service_leaves_nothing_pending() {
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Error("crashed".into());
        mgr.auto_restart_pending.store(true, Ordering::Relaxed);
        mgr.adopt_service_after_crash();
        assert_eq!(mgr.status(), ServerStatus::Stopped);
        assert!(!mgr.is_auto_restart_pending());
    }

    #[test]
    fn launch_without_a_service_still_spawns_on_a_free_port() {
        let rec = Rec::new(PortState::Free, &[]);
        assert_eq!(prepare_port_with(StartOrigin::Launch, 8765, &rec), Ok(PortPrep::Ready));
        assert!(!rec.log().iter().any(|l| l == "probe_service_daemon"), "{:?}", rec.log());
    }

    #[test]
    fn a_held_port_is_decided_as_before_even_with_a_service_installed() {
        // The service flag matters only on a FREE port: an adopted or refused
        // holder takes the same path it always did and nothing waits.
        let rec = Rec::new(PortState::Chroxy(8765), &[]).with_service(PortState::Free);
        assert_eq!(prepare_port_with(StartOrigin::Launch, 8765, &rec), Ok(PortPrep::Adopt(8765)));
        let rec = Rec::new(PortState::Foreign(8765), &[]).with_service(PortState::Free);
        assert!(prepare_port_with(StartOrigin::Launch, 8765, &rec).unwrap_err().contains("another program"));
        assert!(!rec.log().iter().any(|l| l == "probe_service_daemon"));
    }

    fn killed(log: &[String]) -> bool {
        log.iter().any(|l| l.starts_with("terminate"))
    }

    #[test]
    fn user_start_never_stops_a_holder_whoever_it_is() {
        for held in [PortState::Free, PortState::Chroxy(8765), PortState::Foreign(8765)] {
            // Even a holder that would pass for the app's own.
            let rec = Rec::new(held, &[42]);
            let prep = prepare_port_with(StartOrigin::User, 8765, &rec);
            assert_eq!(prep, Ok(PortPrep::Ready), "{:?}", held);
            assert!(!killed(&rec.log()), "{:?}: {:?}", held, rec.log());
            assert!(!rec.log().contains(&"own_holder_pids".to_string()), "a user start has no use for ownership");
        }
    }

    #[test]
    fn user_start_leaves_an_external_daemons_tunnel_alone_but_reaps_an_orphan() {
        let held = Rec::new(PortState::Chroxy(8765), &[]);
        prepare_port_with(StartOrigin::User, 8765, &held).unwrap();
        assert!(!held.log().contains(&"kill_tunnels".to_string()), "held port: hands off");

        let free = Rec::new(PortState::Free, &[]);
        prepare_port_with(StartOrigin::User, 8765, &free).unwrap();
        assert!(free.log().contains(&"kill_tunnels".to_string()));
    }

    #[test]
    fn launch_on_a_free_port_spawns_and_reaps_a_stale_tunnel_without_asking_about_ownership() {
        let rec = Rec::new(PortState::Free, &[]);
        assert_eq!(prepare_port_with(StartOrigin::Launch, 8765, &rec), Ok(PortPrep::Ready));
        assert_eq!(rec.log(), vec!["probe", "kill_tunnels"]);
    }

    #[test]
    fn launch_adopts_a_chroxy_daemon_it_did_not_start_and_touches_nothing() {
        let rec = Rec::new(PortState::Chroxy(8765), &[]);
        assert_eq!(prepare_port_with(StartOrigin::Launch, 8765, &rec), Ok(PortPrep::Adopt(8765)));
        assert!(!killed(&rec.log()), "{:?}", rec.log());
        assert!(!rec.log().contains(&"kill_tunnels".to_string()), "the daemon's tunnel is not ours either");
    }

    #[test]
    fn launch_refuses_a_foreign_holder_with_a_clear_message_and_kills_nothing() {
        let rec = Rec::new(PortState::Foreign(8765), &[]);
        let err = prepare_port_with(StartOrigin::Launch, 8765, &rec).unwrap_err();
        assert!(err.contains("8765") && err.contains("another program"), "{}", err);
        assert!(!killed(&rec.log()), "{:?}", rec.log());
        assert!(!rec.log().contains(&"kill_tunnels".to_string()));
    }

    #[test]
    fn launch_reclaims_the_apps_own_orphan_then_reaps_its_tunnel() {
        // Healthy or wedged, an orphan proved to be ours is replaced.
        for held in [PortState::Chroxy(8765), PortState::Foreign(8765)] {
            let rec = Rec::new(held, &[42]);
            assert_eq!(prepare_port_with(StartOrigin::Launch, 8765, &rec), Ok(PortPrep::Ready), "{:?}", held);
            assert_eq!(rec.log(), vec!["probe", "own_holder_pids", "terminate[42]", "kill_tunnels"], "{:?}", held);
        }
    }

    // --- the origin is an argument; a crash restart goes through the same decision ---

    fn test_cli() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../server/src/cli.js")
    }

    #[cfg(unix)]
    #[test]
    fn preload_refusal_preserves_child_and_matches_real_server_command() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("cli.js");
        let node = dir.path().join("node");
        std::fs::write(&cli, "").unwrap();
        std::fs::write(&node, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.13.0; exit 0; fi\necho 'Cannot find preload fixture' >&2; exit 9\n").unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o700)).unwrap();
        for keeper in [false, true] {
            if keeper { std::fs::write(dir.path().join("state-keeper.js"), "fixture").unwrap(); }
            let mut mgr = manager_on(18765);
            mgr.set_node_path(node.to_str());
            mgr.child = Some(Command::new("/bin/sleep").arg("30").spawn().unwrap());
            let selected = mgr.select_launch_with(cli.clone(), &RealRuntimeProbe, || panic!("custom node"));
            let error = selected.as_ref().unwrap_err();
            assert!(error.contains("Cannot find preload fixture") && error.contains("9"), "{error}");
            let result = mgr.restart_with(StartOrigin::User, selected, |_, _, _| panic!("must not stop/spawn"));
            assert!(result.unwrap_err().starts_with("The existing Chroxy server was left running."));
            assert!(mgr.has_live_child());
            mgr.kill_child();
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejected_dependency_version_candidate_never_receives_api_token() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let node = dir.path().join("node");
        let marker = dir.path().join("credential-present");
        std::fs::write(&node, format!("#!/bin/sh\nif [ \"${{API_TOKEN+x}}\" = x ]; then /usr/bin/touch '{}'; fi\necho v22.12.0\n", marker.display())).unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut mgr = manager_on(18765);
        mgr.config.api_token = Some("fixture-only".into());
        assert!(mgr.runtime_version_until(&node, Instant::now() + runtime_probe::SELECTION_BUDGET).is_none());
        assert!(!marker.exists(), "rejected dependency checks must not see the server credential");
    }

    #[cfg(unix)]
    #[test]
    fn symlink_cli_checks_real_sibling_and_retains_canonical_selection() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("src");
        let bin = dir.path().join("bin");
        std::fs::create_dir(&real).unwrap();
        std::fs::create_dir(&bin).unwrap();
        let cli = real.join("cli.js");
        let alias = bin.join("chroxy");
        std::fs::write(&cli, "").unwrap();
        std::fs::write(real.join("state-keeper.js"), "fixture").unwrap();
        std::os::unix::fs::symlink(&cli, &alias).unwrap();
        struct SiblingProbe(bool);
        impl RuntimeProbe for SiblingProbe {
            fn check(&self, _: &Path, keeper: Option<&Path>) -> Result<String, String> {
                assert!(keeper.unwrap().is_file(), "symlink must not bypass sibling probe");
                if self.0 { Ok("v22.13.0".into()) } else { Err("SQLite fixture refused".into()) }
            }
        }
        let mut mgr = manager_on(18765);
        let refused = mgr.select_launch_with(alias.clone(), &SiblingProbe(false), || vec!["node".into()]);
        assert!(refused.unwrap_err().contains("SQLite fixture refused"));
        let selected = mgr.select_launch_with(alias, &SiblingProbe(true), || vec!["node".into()]).unwrap();
        assert_eq!(selected.cli_js, cli.canonicalize().unwrap());
    }

    #[test]
    fn launch_selection_shares_one_budget_across_cached_node_and_all_candidates() {
        struct BudgetProbe {
            until: Instant,
            calls: std::cell::RefCell<Vec<PathBuf>>,
        }
        impl RuntimeProbe for BudgetProbe {
            fn check(&self, _: &Path, _: Option<&Path>) -> Result<String, String> {
                panic!("selection must pass its deadline")
            }
            fn check_until(&self, node: &Path, _: Option<&Path>, until: Instant) -> Result<String, String> {
                assert_eq!(until, self.until, "selection must not reset the budget");
                self.calls.borrow_mut().push(node.into());
                Err("fixture refusal".into())
            }
        }
        let mut mgr = manager_on(18765);
        mgr.node_path = Some("cached-node".into());
        let until = Instant::now() + Duration::from_millis(100);
        let probe = BudgetProbe { until, calls: Default::default() };
        let error = mgr.select_launch_until(test_cli(), &probe, || {
            std::thread::sleep(until.saturating_duration_since(Instant::now()));
            vec!["first-node".into(), "last-node".into()]
        }, until).unwrap_err();
        assert!(error.contains("ran out of time"), "{error}");
        assert_eq!(*probe.calls.borrow(), vec![PathBuf::from("cached-node")]);
        assert!(mgr.node_path.is_none(), "timed-out selection must not be cached");
    }

    #[cfg(unix)]
    #[test]
    fn restart_loop_caps_once_without_selecting_and_observes_surviving_child() {
        let mut mgr = manager_on(18765);
        mgr.child = Some(Command::new("/bin/sleep").arg("30").spawn().unwrap());
        mgr.restart_count.store(ServerManager::MAX_RESTART_ATTEMPTS, Ordering::Relaxed);
        mgr.signal_auto_restart();
        *lock_or_recover(&mgr.status) = ServerStatus::Error("unresponsive".into());
        assert!(mgr.auto_restart_select_with(StartOrigin::Launch, |_| panic!("cap must precede selection")).is_err());
        assert!(!mgr.is_auto_restart_pending());
        mgr.signal_auto_restart();
        let mut terminal_notifications = 0;
        let mut probes = 0;
        for _ in 0..4 {
            *lock_or_recover(&mgr.status) = ServerStatus::Running;
            assert_eq!(mgr.restart_decision(), RestartDecision::Observe);
            *lock_or_recover(&mgr.status) = ServerStatus::Error("unresponsive again".into());
            mgr.signal_auto_restart();
            match mgr.restart_decision() {
                RestartDecision::Exhausted(message) => {
                    terminal_notifications += 1;
                    assert_eq!(message, "Auto-restart failed after 3 attempts. Last error: unresponsive again");
                }
                RestartDecision::Retry { attempt, .. } => {
                    assert!(attempt <= ServerManager::MAX_RESTART_ATTEMPTS);
                    probes += 1;
                }
                RestartDecision::Observe => {}
            }
            assert!(mgr.has_live_child(), "monitor must retain surviving child");
        }
        assert_eq!(terminal_notifications, 1);
        assert_eq!(probes, 0);
        assert!(!mgr.is_auto_restart_pending());
        mgr.restart_count.store(2, Ordering::Relaxed);
        mgr.signal_auto_restart();
        assert!(matches!(mgr.restart_decision(), RestartDecision::Retry { attempt: 3, .. }));
        *lock_or_recover(&mgr.status) = ServerStatus::Running;
        assert_eq!(mgr.restart_decision(), RestartDecision::Observe);
        mgr.kill_child();
    }

    #[cfg(unix)]
    #[test]
    fn user_start_with_live_error_child_never_replaces_its_handle() {
        let mut mgr = manager_on(18765);
        mgr.child = Some(Command::new("/bin/sleep").arg("30").spawn().unwrap());
        let pid = mgr.child.as_ref().unwrap().id();
        *lock_or_recover(&mgr.status) = ServerStatus::Error("timeout".into());
        mgr.restart_count.store(2, Ordering::Relaxed);
        let error = mgr.start_with(StartOrigin::User, |_, _| panic!("must not replace a live child")).unwrap_err();
        assert_eq!(error, "Chroxy is still running but not responding; use Restart.");
        assert_eq!(mgr.child.as_ref().unwrap().id(), pid);
        assert!(mgr.has_live_child());
        assert_eq!(mgr.restart_count(), 2);
        mgr.kill_child();
    }

    #[cfg(unix)]
    #[test]
    fn refused_runtime_preserves_the_live_childs_configuration() {
        let mut mgr = manager_on(18765);
        mgr.child = Some(Command::new("/bin/sleep").arg("30").spawn().unwrap());
        let next = ChroxyConfig { port: 18766, ..Default::default() };
        assert!(mgr.select_with_config(next, |m| {
            assert_eq!(m.port(), 18766);
            Err("fixture refusal".into())
        }).is_err());
        assert_eq!(mgr.port(), 18765);
        mgr.kill_child();
    }

    #[test]
    fn node_settings_reach_dependency_and_restart_work_even_for_a_missing_file() {
        let mut mgr = manager_on(18765);
        mgr.with_node_path(Some("/missing/custom-node"), |m| {
            assert!(m.node_path_is_custom);
            let error = m.select_launch_with(test_cli(), &RefusingProbe, || panic!("custom path cannot discover")).unwrap_err();
            assert!(error.contains("/missing/custom-node") && error.contains("nodePath"), "{error}");
        });
    }

    #[cfg(unix)]
    #[test]
    fn missing_cli_is_reported_separately_and_still_checks_node_startup() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let node = dir.path().join("node");
        std::fs::write(&node, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.13.0; else exit 0; fi").unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut mgr = manager_on(18765);
        mgr.set_node_path(node.to_str());
        let (result, server_error) = mgr.select_dependency_runtime_with(Instant::now() + runtime_probe::SELECTION_BUDGET, Err("Could not find chroxy server.".into()), || panic!("custom node"));
        assert_eq!(result.unwrap().node_path, node);
        assert_eq!(server_error.as_deref(), Some("Could not find chroxy server."));
    }

    #[test]
    fn setup_failures_never_recommend_changing_node() {
        struct SetupFailure;
        impl RuntimeProbe for SetupFailure {
            fn check(&self, _: &Path, _: Option<&Path>) -> Result<String, String> { Err(runtime_probe::TEMP_FOLDER_ERROR.into()) }
        }
        for custom in [false, true] {
            let mut mgr = manager_on(18765);
            if custom { mgr.set_node_path(Some("custom-node")); }
            let error = mgr.select_launch_with(test_cli(), &SetupFailure, || vec!["found-node".into()]).unwrap_err();
            assert_eq!(error, runtime_probe::TEMP_FOLDER_ERROR);
        }
    }

    #[cfg(unix)]
    #[test]
    fn refused_dead_child_releases_owned_tunnel_before_dropping_identity() {
        for auto in [false, true] {
            let mut mgr = manager_on(18765);
            let mut child = Command::new("/usr/bin/true").spawn().unwrap();
            child.wait().unwrap();
            mgr.child = Some(child);
            let spawn = |m: &mut ServerManager, _, selection: Result<LaunchSelection, String>| {
                assert!(m.child.is_none());
                assert!(m.get_logs().iter().any(|l| l.contains("test build: not reaping real cloudflared")), "owned tunnel cleanup did not run");
                selection.map(|_| StartOutcome::Spawned)
            };
            let result = if auto { mgr.auto_restart_with(StartOrigin::Launch, Err("fixture refusal".into()), spawn) } else { mgr.restart_with(StartOrigin::User, Err("fixture refusal".into()), spawn) };
            assert!(result.is_err());
        }
    }

    #[test]
    fn refused_user_start_restores_recovery_episode() {
        let mut mgr = manager_on(18765);
        mgr.restart_count.store(2, Ordering::Relaxed);
        mgr.restart_exhaustion_notified.store(true, Ordering::Relaxed);
        let error = mgr.start_with(StartOrigin::User, |m, _| Err(m.runtime_refused("fixture refusal".into()))).unwrap_err();
        assert_eq!(error, "fixture refusal");
        assert_eq!(mgr.restart_count(), 2);
        assert!(mgr.restart_exhaustion_notified.load(Ordering::Relaxed));
    }

    #[test]
    fn all_runtime_checks_use_the_real_server_environment() {
        struct EnvironmentProbe<'a>(&'a ServerManager);
        impl RuntimeProbe for EnvironmentProbe<'_> {
            fn check(&self, _: &Path, _: Option<&Path>) -> Result<String, String> { panic!("environment required") }
            fn check_in_environment(&self, node: &Path, _: Option<&Path>, _: Instant, actual: &Command) -> Result<String, String> {
                let expected = self.0.server_command(&LaunchSelection { node_path: node.into(), cli_js: test_cli() }).unwrap();
                assert_eq!(actual.get_envs().collect::<Vec<_>>(), expected.get_envs().collect::<Vec<_>>());
                assert!(actual.get_envs().any(|(k, _)| k == "PATH"));
                assert!(actual.get_envs().any(|(k, _)| k == "HOME"));
                Ok("v22.13.0".into())
            }
        }
        let mut mgr = manager_on(18765);
        mgr.config.model = Some("fixture-model".into());
        let mut expected = manager_on(18765);
        expected.config.model = Some("fixture-model".into());
        mgr.select_launch_with(test_cli(), &EnvironmentProbe(&expected), || vec!["fixture-node".into()]).unwrap();
    }

    #[test]
    fn startup_timeout_keeps_probing_and_recognises_late_health() {
        let mut mgr = polling_manager(18765);
        let healthy = flag(false);
        let view = healthy.clone();
        mgr.start_health_poll_timed(Arc::new(move |port| if view.load(Ordering::SeqCst) { PortState::Chroxy(port) } else { PortState::Free }), no_service(), Duration::ZERO, Duration::from_millis(10), Duration::from_millis(10));
        assert!(wait_for(&mgr, |s| matches!(s, ServerStatus::Error(_)), 3));
        healthy.store(true, Ordering::SeqCst);
        assert!(wait_for(&mgr, |s| *s == ServerStatus::Running, 3), "late health was not recognised");
        mgr.kill_child();
    }

    #[test]
    fn stable_running_restores_retries_and_one_notice_without_sleeping() {
        let mut mgr = manager_on(18765);
        let now = Instant::now();
        mgr.restart_count.store(ServerManager::MAX_RESTART_ATTEMPTS, Ordering::Relaxed);
        *lock_or_recover(&mgr.status) = ServerStatus::Error("unresponsive".into());
        mgr.signal_auto_restart();
        assert!(matches!(mgr.restart_decision_at(now), RestartDecision::Exhausted(_)));

        *lock_or_recover(&mgr.status) = ServerStatus::Running;
        assert_eq!(mgr.restart_decision_at(now), RestartDecision::Observe);
        assert_eq!(mgr.restart_decision_at(now + Duration::from_secs(59)), RestartDecision::Observe);
        assert_eq!(mgr.restart_count(), ServerManager::MAX_RESTART_ATTEMPTS);
        // A short recovery must not renew the exhausted retry/notice budget.
        *lock_or_recover(&mgr.status) = ServerStatus::Error("blip".into());
        mgr.signal_auto_restart();
        assert_eq!(mgr.restart_decision_at(now + Duration::from_secs(59)), RestartDecision::Observe);
        *lock_or_recover(&mgr.status) = ServerStatus::Running;
        mgr.restart_decision_at(now + Duration::from_secs(60));
        mgr.restart_decision_at(now + Duration::from_secs(119));
        assert_eq!(mgr.restart_count(), ServerManager::MAX_RESTART_ATTEMPTS);
        mgr.restart_decision_at(now + Duration::from_secs(120));
        assert_eq!(mgr.restart_count(), 0);
        *lock_or_recover(&mgr.status) = ServerStatus::Error("later hang".into());
        mgr.signal_auto_restart();
        assert_eq!(mgr.restart_decision_at(now + Duration::from_secs(121)), RestartDecision::Retry { attempt: 1, backoff: Duration::from_secs(3) });
        mgr.restart_count.store(ServerManager::MAX_RESTART_ATTEMPTS, Ordering::Relaxed);
        assert!(matches!(mgr.restart_decision_at(now + Duration::from_secs(122)), RestartDecision::Exhausted(_)), "a new outage gets its own notice");
        mgr.signal_auto_restart();
        assert_eq!(mgr.restart_decision_at(now + Duration::from_secs(123)), RestartDecision::Observe);
    }

    #[cfg(unix)]
    #[test]
    fn timed_out_child_exit_retires_poll_and_reaps_only_its_own_tunnel() {
        use std::sync::mpsc;
        let dir = tempfile::tempdir().unwrap();
        let mut mgr = polling_manager(18765);
        let record = dir.path().join("server.pid");
        mgr.pid_file = Some(record.clone());
        let child = Command::new("/bin/cat").stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
        let pid = child.id();
        owned_server::record_pid(&record, pid).unwrap();
        mgr.child = Some(child);
        let (entered_tx, entered_rx) = mpsc::channel();
        let (answer_tx, answer_rx) = mpsc::channel();
        let answer_rx = Mutex::new(answer_rx);
        let poll = mgr.start_health_poll_timed(Arc::new(move |port| {
            entered_tx.send(()).unwrap();
            if answer_rx.lock().unwrap().recv().unwrap() { PortState::Chroxy(port) } else { PortState::Free }
        }), no_service(), Duration::ZERO, Duration::from_millis(10), Duration::from_millis(10));
        entered_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        // The first check can land in the clock tick the poll started in.
        for _ in 0..100 {
            if !matches!(mgr.status(), ServerStatus::Starting) { break; }
            answer_tx.send(false).unwrap();
            entered_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        }
        assert!(matches!(mgr.status(), ServerStatus::Error(_)), "startup timed out");
        drop(mgr.child.as_mut().unwrap().stdin.take());
        mgr.child.as_mut().unwrap().wait().unwrap();
        let generation = mgr.health_generation.load(Ordering::SeqCst);
        let mut reaped = Vec::new();
        assert!(!mgr.has_live_child_with(|port, server, _| reaped.push((port, server))));
        assert_eq!(reaped, vec![(18765, pid)], "only the proven-own tunnel may be reaped");
        assert!(mgr.child.is_none());
        assert!(!record.exists());
        assert!(mgr.health_generation.load(Ordering::SeqCst) > generation);
        answer_tx.send(true).unwrap(); // Another daemon answers the in-flight request.
        poll.join().unwrap();
        assert!(matches!(mgr.status(), ServerStatus::Error(_)), "another daemon must not become our Running child");
        mgr.stop_for_service_handoff_with(|_, _| panic!("the new daemon's tunnel must not be touched"));
    }

    #[cfg(unix)]
    #[test]
    fn dead_child_is_released_even_if_a_late_answer_already_set_running() {
        let mut mgr = manager_on(18765);
        let mut child = Command::new("/usr/bin/true").spawn().unwrap();
        child.wait().unwrap();
        let pid = child.id();
        mgr.child = Some(child);
        *lock_or_recover(&mgr.status) = ServerStatus::Running;
        let mut reaped = Vec::new();
        assert!(!mgr.has_live_child_with(|_, server, _| reaped.push(server)));
        assert_eq!(reaped, vec![pid]);
        assert!(mgr.child.is_none());
        assert!(matches!(mgr.status(), ServerStatus::Error(_)));
    }

    #[cfg(unix)]
    #[test]
    fn runtime_refusal_does_not_retry_a_dead_child_with_a_late_healthy_answer() {
        let mut mgr = manager_on(18765);
        let mut child = Command::new("/usr/bin/true").spawn().unwrap();
        child.wait().unwrap();
        mgr.child = Some(child);
        *lock_or_recover(&mgr.status) = ServerStatus::Running;
        assert_eq!(mgr.runtime_refused("fixture refusal".into()), "fixture refusal");
        assert!(mgr.child.is_none());
        assert!(!mgr.is_auto_restart_pending());
        assert_eq!(mgr.restart_decision(), RestartDecision::Observe);
    }

    #[test]
    fn refused_runtime_retains_resolved_cli_for_own_orphan_diagnosis() {
        let mut mgr = manager_on(18765);
        let selection = refusing_selection(&mut mgr);
        assert!(selection.is_err());
        assert_eq!(mgr.launch_cli_js.as_deref(), Some(if cfg!(unix) { test_cli().canonicalize().unwrap() } else { test_cli() }.as_path()));
        let ops = Rec::new(PortState::Foreign(18765), &[42]);
        let error = mgr.start_selected_with(StartOrigin::Launch, selection, &ops, |_, _| panic!("refused runtime must not spawn")).unwrap_err();
        assert!(error.contains("fixture probe refused"), "{error}");
        assert!(!ops.log.borrow().iter().any(|line| line.starts_with("terminate") || line.starts_with("kill_tunnels")));
    }

    fn test_selection() -> Result<LaunchSelection, String> {
        Ok(LaunchSelection {
            node_path: "validated-node".into(),
            cli_js: "cli.js".into(),
        })
    }

    fn manager_on(port: u16) -> ServerManager {
        let mut mgr = ServerManager::new();
        mgr.config.port = port;
        mgr.pid_file = None; // never touch the real record
        mgr
    }

    struct RefusingProbe;
    impl RuntimeProbe for RefusingProbe {
        fn check(&self, path: &Path, _: Option<&Path>) -> Result<String, String> {
            Err(format!("{}: fixture probe refused", path.display()))
        }
    }

    fn refusing_selection(mgr: &mut ServerManager) -> Result<LaunchSelection, String> {
        mgr.select_launch_with(test_cli(), &RefusingProbe, || vec!["bad-node".into()])
    }

    #[cfg(unix)]
    #[test]
    fn runtime_refusal_preserves_live_child_for_manual_and_auto_restart() {
        for (auto, initial_status) in [
            (false, ServerStatus::Running),
            (true, ServerStatus::Running),
            (
                true,
                ServerStatus::Error("Server stopped responding".into()),
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let mut mgr = manager_on(18765);
            let child = Command::new("/bin/sleep").arg("30").spawn().unwrap();
            let pid = child.id();
            let record = dir.path().join("desktop-server.pid");
            owned_server::record_pid(&record, pid).unwrap();
            mgr.pid_file = Some(record.clone());
            mgr.child = Some(child);
            *lock_or_recover(&mgr.status) = initial_status.clone();
            mgr.restart_count.store(2, Ordering::Relaxed);
            mgr.auto_restart_pending.store(true, Ordering::Relaxed);
            let generation = mgr.health_generation.load(Ordering::SeqCst);
            let selection = refusing_selection(&mut mgr);
            let spawn =
                |_: &mut ServerManager, _, _| panic!("refused runtime must never reach stop/spawn");
            let err = if auto {
                mgr.auto_restart_with(StartOrigin::Launch, selection, spawn)
            } else {
                mgr.restart_with(StartOrigin::User, selection, spawn)
            }
            .unwrap_err();
            assert!(
                err.contains("The existing Chroxy server was left running."),
                "{err}"
            );
            assert_eq!(mgr.child.as_mut().unwrap().try_wait().unwrap(), None);
            assert_eq!(mgr.child.as_ref().unwrap().id(), pid);
            assert_eq!(
                std::fs::read_to_string(&record).unwrap(),
                format!("{pid}\n")
            );
            assert_eq!(mgr.health_generation.load(Ordering::SeqCst), generation);
            assert_eq!(mgr.status(), initial_status);
            assert_eq!(mgr.restart_count(), 2);
            assert!(!mgr.is_auto_restart_pending());
            mgr.kill_child();
        }
    }

    #[test]
    fn runtime_refusal_before_orphan_termination_and_tunnel_cleanup() {
        for held in [
            PortState::Chroxy(18765),
            PortState::Foreign(18765),
            PortState::Free,
        ] {
            for origin in [StartOrigin::Launch, StartOrigin::User] {
                let mut mgr = manager_on(18765);
                let rec = Rec::new(held, &[42]);
                let selection = refusing_selection(&mut mgr);
                let result = mgr.start_selected_with(origin, selection, &rec, |_, _| panic!("must not spawn"));
                if matches!((origin, held), (StartOrigin::Launch, PortState::Chroxy(_))) {
                    assert_eq!(result, Ok(StartOutcome::Adopted(18765)), "an answering server needs no runtime");
                    assert!(mgr.take_adoption_refusal().is_some_and(|e| e.contains("fixture probe refused")));
                    assert!(mgr.take_adoption_refusal().is_none(), "told once");
                } else {
                    let err = result.unwrap_err();
                    assert!(err.contains("fixture probe refused"), "{err}");
                }
                assert!(
                    !killed(&rec.log()) && !rec.log().contains(&"kill_tunnels".into()),
                    "{:?}",
                    rec.log()
                );
            }
        }
    }

    #[test]
    fn bad_runtime_still_adopts_daemon_and_service_and_preserves_port_refusal() {
        for service in [false, true] {
            let mut mgr = manager_on(18765);
            let selection = refusing_selection(&mut mgr);
            let rec = if service {
                Rec::new(PortState::Free, &[]).with_service(PortState::Chroxy(18765))
            } else {
                Rec::new(PortState::Chroxy(18765), &[])
            };
            assert_eq!(
                mgr.start_selected_with(StartOrigin::Launch, selection, &rec, |_, _| panic!(
                    "must adopt"
                )),
                Ok(StartOutcome::Adopted(18765))
            );
            assert_eq!(mgr.status(), ServerStatus::Stopped);
            assert!(!killed(&rec.log()) && !rec.log().contains(&"kill_tunnels".into()));
        }
        let mut mgr = manager_on(18765);
        let selection = refusing_selection(&mut mgr);
        let rec = Rec::new(PortState::Foreign(18765), &[]);
        assert!(mgr
            .start_selected_with(StartOrigin::Launch, selection, &rec, |_, _| panic!(
                "must refuse"
            ))
            .unwrap_err()
            .contains("another program"));
    }

    #[test]
    fn bad_runtime_auto_restart_adopts_without_consuming_an_attempt() {
        let mut mgr = manager_on(18765);
        mgr.auto_restart_pending.store(true, Ordering::Relaxed);
        mgr.restart_count.store(2, Ordering::Relaxed);
        let selection = refusing_selection(&mut mgr);
        let rec = Rec::new(PortState::Chroxy(18765), &[]);
        let result = mgr.auto_restart_with(StartOrigin::Launch, selection, |m, origin, sel| {
            m.start_selected_with(origin, sel, &rec, |_, _| panic!("must adopt"))
        });
        assert_eq!(result, Ok(StartOutcome::Adopted(18765)));
        assert_eq!(mgr.status(), ServerStatus::Stopped);
        assert!(!mgr.is_auto_restart_pending());
        assert_eq!(mgr.restart_count(), 2);
    }

    #[test]
    fn dead_child_runtime_refusal_is_terminal_and_consumes_no_restart_attempt() {
        for auto in [false, true] {
            let mut mgr = manager_on(18765);
            mgr.restart_count.store(2, Ordering::Relaxed);
            mgr.auto_restart_pending.store(true, Ordering::Relaxed);
            *lock_or_recover(&mgr.status) = ServerStatus::Restarting;
            let selection = refusing_selection(&mut mgr);
            let rec = Rec::new(PortState::Free, &[]);
            let spawn = |m: &mut ServerManager, origin, selection| {
                m.start_selected_with(origin, selection, &rec, |_, _| panic!("must refuse"))
            };
            let err = if auto {
                mgr.auto_restart_with(StartOrigin::Launch, selection, spawn)
            } else {
                mgr.restart_with(StartOrigin::User, selection, spawn)
            }
            .unwrap_err();
            assert_eq!(mgr.status(), ServerStatus::Error(err));
            assert!(!mgr.is_auto_restart_pending());
            assert_eq!(mgr.restart_count(), 2);
        }
    }

    #[test]
    fn selection_keeps_custom_refusal_but_rediscovers_failed_cached_node() {
        struct Probe;
        impl RuntimeProbe for Probe {
            fn check(&self, path: &Path, _: Option<&Path>) -> Result<String, String> {
                if path == Path::new("good-node") {
                    Ok("v22.13.0".into())
                } else {
                    Err(format!("{} refused", path.display()))
                }
            }
        }
        let mut mgr = manager_on(18765);
        // Use an existing file to exercise the settings path filter.
        let file = tempfile::NamedTempFile::new().unwrap();
        mgr.set_node_path(Some(file.path().to_str().unwrap()));
        let error = mgr
            .select_launch_with(test_cli(), &Probe, || {
                panic!("custom path must not fall back")
            })
            .unwrap_err();
        assert!(error.contains(file.path().to_str().unwrap()));
        mgr.node_path_is_custom = false;
        let selection = mgr
            .select_launch_with(test_cli(), &Probe, || vec!["good-node".into()])
            .unwrap();
        assert_eq!(mgr.node_path, Some("good-node".into()));
        let rec = Rec::new(PortState::Free, &[]);
        let expected = selection.clone();
        assert_eq!(
            mgr.start_selected_with(StartOrigin::Launch, Ok(selection), &rec, |_, actual| {
                assert_eq!(actual, expected);
                Ok(StartOutcome::Spawned)
            }),
            Ok(StartOutcome::Spawned)
        );
        mgr.node_path = Some("good-node".into());
        mgr.node_path_is_custom = true;
        let custom = mgr
            .select_launch_with(test_cli(), &Probe, || {
                panic!("custom path must be reused")
            })
            .unwrap();
        assert_eq!(
            mgr.start_selected_with(StartOrigin::User, Ok(custom), &rec, |_, actual| {
                assert_eq!(actual.node_path, Path::new("good-node"));
                #[cfg(unix)]
                assert_eq!(actual.cli_js, test_cli().canonicalize().unwrap());
                #[cfg(windows)]
                assert_eq!(actual.cli_js, test_cli());
                Ok(StartOutcome::Spawned)
            }),
            Ok(StartOutcome::Spawned)
        );
    }

    #[test]
    fn settle_port_adopting_leaves_the_manager_idle() {
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Error("crashed".into());
        let rec = Rec::new(PortState::Chroxy(8765), &[]);
        assert_eq!(mgr.settle_port(StartOrigin::Launch, &rec), Ok(Some(StartOutcome::Adopted(8765))));
        assert_eq!(mgr.status(), ServerStatus::Stopped);
        assert!(mgr.child.is_none());
    }

    #[test]
    fn settle_port_refusing_spawns_nothing_and_does_not_disturb_the_status() {
        let mut mgr = manager_on(8765);
        let rec = Rec::new(PortState::Foreign(8765), &[]);
        assert!(mgr.settle_port(StartOrigin::Launch, &rec).unwrap_err().contains("another program"));
        assert_eq!(mgr.status(), ServerStatus::Stopped);
    }

    #[test]
    fn settle_port_on_a_free_port_says_go_ahead() {
        let mut mgr = manager_on(8765);
        assert_eq!(mgr.settle_port(StartOrigin::Launch, &Rec::new(PortState::Free, &[])), Ok(None));
    }

    #[test]
    fn a_crash_restart_that_finds_the_port_taken_by_a_chroxy_daemon_adopts_it() {
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Error("Server stopped responding".into());
        mgr.auto_restart_pending.store(true, Ordering::Relaxed);
        let rec = Rec::new(PortState::Chroxy(8765), &[]);
        let r = mgr.auto_restart_with(StartOrigin::Launch, test_selection(), |m, o, _| {
            Ok(m.settle_port(o, &rec)?.expect("adopted"))
        });
        assert_eq!(r, Ok(StartOutcome::Adopted(8765)));
        assert_eq!(mgr.status(), ServerStatus::Stopped, "not Restarting, not Error");
        assert!(!mgr.is_auto_restart_pending(), "nothing left to restart");
        assert!(!killed(&rec.log()), "{:?}", rec.log());
    }

    #[test]
    fn a_crash_restart_that_adopts_leaves_the_manager_idle_whatever_the_spawn_did_to_the_status() {
        // The restart marks itself Restarting before it spawns; an adopted
        // outcome must not leave that (or an Error) behind.
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Error("crashed".into());
        let r = mgr.auto_restart_with(StartOrigin::Launch, test_selection(), |_, _, _| {
            Ok(StartOutcome::Adopted(9))
        });
        assert_eq!(r, Ok(StartOutcome::Adopted(9)));
        assert_eq!(mgr.status(), ServerStatus::Stopped);
    }

    #[test]
    fn a_crash_restart_that_finds_a_foreign_holder_fails_with_its_message_and_kills_nothing() {
        let mut mgr = manager_on(8765);
        let rec = Rec::new(PortState::Foreign(8765), &[]);
        let r = mgr.auto_restart_with(StartOrigin::Launch, test_selection(), |m, o, _| {
            m.settle_port(o, &rec)?;
            panic!("must not reach the spawn")
        });
        let msg = r.unwrap_err();
        assert!(msg.contains("another program"), "{}", msg);
        assert_eq!(mgr.status(), ServerStatus::Error(msg));
        assert!(!killed(&rec.log()), "{:?}", rec.log());
    }

    #[test]
    fn a_crash_restart_with_a_service_installed_adopts_it_and_never_spawns() {
        let mut mgr = manager_on(8765);
        let rec = Rec::new(PortState::Free, &[]).with_service(PortState::Chroxy(8765));
        let r = mgr.auto_restart_with(StartOrigin::Launch, test_selection(), |m, o, _| {
            Ok(m.settle_port(o, &rec)?.expect("adopted, so no spawn"))
        });
        assert_eq!(r, Ok(StartOutcome::Adopted(8765)));
        assert_eq!(mgr.status(), ServerStatus::Stopped);
    }

    #[test]
    fn a_crash_restart_with_a_service_that_does_not_answer_fails_without_spawning() {
        let mut mgr = manager_on(8765);
        let rec = Rec::new(PortState::Free, &[]).with_service(PortState::Free);
        let r = mgr.auto_restart_with(StartOrigin::Launch, test_selection(), |m, o, _| {
            m.settle_port(o, &rec)?;
            panic!("must not reach the spawn")
        });
        let msg = r.unwrap_err();
        assert!(msg.contains("chroxy service start"), "{}", msg);
        assert_eq!(mgr.status(), ServerStatus::Error(msg));
    }

    #[test]
    fn a_crash_restart_passes_the_callers_origin_to_the_spawn() {
        for origin in [StartOrigin::Launch, StartOrigin::User] {
            let mut mgr = manager_on(8765);
            let mut seen = None;
            let _ = mgr.auto_restart_with(origin, test_selection(), |_, o, _| {
                seen = Some(o);
                Ok(StartOutcome::Spawned)
            });
            assert_eq!(seen, Some(origin));
        }
    }

    #[test]
    fn restart_of_a_running_server_reaches_the_spawn() {
        // Before: start() saw the still-Running status and refused, so every
        // Restart of a running server failed with "Server is already running".
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Running;
        let mut spawned_from = None;
        let r = mgr.restart_with(StartOrigin::User, test_selection(), |m, o, _| {
            spawned_from = Some((o, m.status()));
            Ok(StartOutcome::Spawned)
        });
        assert_eq!(r, Ok(StartOutcome::Spawned));
        assert_eq!(spawned_from, Some((StartOrigin::User, ServerStatus::Stopped)));
    }

    #[test]
    fn start_still_refuses_a_server_that_is_already_up() {
        let mut mgr = manager_on(8765);
        for status in [ServerStatus::Running, ServerStatus::Starting] {
            *lock_or_recover(&mgr.status) = status;
            assert_eq!(mgr.start(StartOrigin::User), Err("Server is already running".to_string()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_dead_childs_pid_record_is_cleared_but_a_newer_ones_is_not() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("desktop-server.pid");
        let mut mgr = manager_on(8765);
        mgr.pid_file = Some(path.clone());
        let mut child = Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();

        owned_server::record_pid(&path, pid + 1).unwrap(); // a newer server's record
        mgr.child = Some(child);
        mgr.kill_child();
        assert_eq!(owned_server::read_pid(&path), Some(pid + 1));

        let mut child = Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        owned_server::record_pid(&path, pid).unwrap();
        mgr.child = Some(child);
        mgr.kill_child();
        assert_eq!(owned_server::read_pid(&path), None);
    }

    /// An unused ephemeral port. Not a safety mechanism: the real reaper wrappers
    /// do nothing in test builds, so a manager that reaps on drop signals nothing.
    #[cfg(unix)]
    fn free_port() -> u16 {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    /// A manager on a free port, with its pid record in `dir`.
    #[cfg(unix)]
    fn manager_recording_in(dir: &std::path::Path) -> (ServerManager, PathBuf) {
        let port = free_port();
        let path = dir.join("desktop-server.pid");
        let mut mgr = manager_on(port);
        mgr.pid_file = Some(path.clone());
        (mgr, path)
    }

    // --- readiness needs a proof, not just an answer -----------------------

    type SharedToken = std::sync::Arc<Mutex<String>>;

    fn shared(t: &str) -> SharedToken {
        std::sync::Arc::new(Mutex::new(t.to_string()))
    }

    /// A server on a free port that answers `/health` as chroxy and, while `proving`
    /// is set, proves a challenge with whatever `token` holds at that moment.
    fn serve_switchable(token: SharedToken, proving: std::sync::Arc<std::sync::atomic::AtomicBool>) -> u16 {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).to_string();
                let nonce = request
                    .split("challenge=")
                    .nth(1)
                    .and_then(|r| r.split_whitespace().next())
                    .map(str::to_string);
                let body = match nonce {
                    Some(n) if proving.load(Ordering::SeqCst) => format!(
                        r#"{{"status":"ok","mode":"cli","version":"1","proof":"{}"}}"#,
                        crate::health_proof::compute_proof_hex(&token.lock().unwrap(), port, &n)
                    ),
                    _ => r#"{"status":"ok","mode":"cli","version":"1"}"#.to_string(),
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(reply.as_bytes());
            }
        });
        port
    }

    /// What the app has on file: the token its cache holds and the one a fresh
    /// load returns. A rotation changes the second and leaves the first stale.
    type AppView = std::sync::Arc<Mutex<(String, String)>>;

    fn app_view(cached: &str, fresh: &str) -> AppView {
        std::sync::Arc::new(Mutex::new((cached.to_string(), fresh.to_string())))
    }

    /// The probe the real poll uses, with the token sources taken from `view`.
    fn probe_from(view: AppView) -> Arc<dyn Fn(u16) -> PortState + Send + Sync> {
        Arc::new(move |port| {
            let (cached, fresh) = view.lock().unwrap().clone();
            tray_state::probe_with_retry(
                port,
                Duration::from_secs(2),
                Some(cached),
                move || Some(fresh),
                tray_state::probe_port_outcome,
            )
            .0
        })
    }

    fn wait_for(mgr: &ServerManager, want: impl Fn(&ServerStatus) -> bool, secs: u64) -> bool {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(secs) {
            if want(&mgr.status()) {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn polling_manager(port: u16) -> ServerManager {
        let mgr = manager_on(port);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        mgr
    }

    fn flag(on: bool) -> std::sync::Arc<std::sync::atomic::AtomicBool> {
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(on))
    }

    #[test]
    fn a_responder_that_proves_itself_makes_the_server_running() {
        let mgr = polling_manager(serve_switchable(shared("tok"), flag(true)));
        mgr.start_health_poll_with(probe_from(app_view("tok", "tok")), no_service());
        assert!(wait_for(&mgr, |s| *s == ServerStatus::Running, 10), "status {:?}", mgr.status());
        let mut mgr = mgr;
        mgr.kill_child(); // stops the poll
    }

    #[test]
    fn a_responder_that_answers_200_without_a_proof_does_not_make_the_server_running() {
        let mut mgr = polling_manager(serve_switchable(shared("tok"), flag(false)));
        mgr.start_health_poll_with(probe_from(app_view("tok", "tok")), no_service());
        assert!(
            !wait_for(&mgr, |s| *s == ServerStatus::Running, 3),
            "a bare 200 must not start the server"
        );
        assert_eq!(mgr.status(), ServerStatus::Starting);
        mgr.kill_child();
    }

    #[test]
    fn a_proof_made_with_another_token_does_not_make_the_server_running() {
        let mut mgr = polling_manager(serve_switchable(shared("someone-elses-token"), flag(true)));
        mgr.start_health_poll_with(probe_from(app_view("tok", "tok")), no_service());
        assert!(!wait_for(&mgr, |s| *s == ServerStatus::Running, 3));
        mgr.kill_child();
    }

    #[test]
    fn a_running_server_whose_port_is_taken_by_a_responder_without_a_proof_is_an_error() {
        let proving = flag(true);
        let mut mgr = polling_manager(serve_switchable(shared("tok"), proving.clone()));
        mgr.start_health_poll_with(probe_from(app_view("tok", "tok")), no_service());
        assert!(wait_for(&mgr, |s| *s == ServerStatus::Running, 10));
        // The proving server is replaced: the same port now answers without a proof.
        proving.store(false, Ordering::SeqCst);
        assert!(
            wait_for(&mgr, |s| matches!(s, ServerStatus::Error(_)), 12),
            "status {:?}",
            mgr.status()
        );
        mgr.kill_child();
    }

    #[test]
    fn a_token_rotated_while_the_server_runs_keeps_it_running_and_is_not_restarted() {
        let daemon_token = shared("before");
        let view = app_view("before", "before");
        let mut mgr = polling_manager(serve_switchable(daemon_token.clone(), flag(true)));
        mgr.start_health_poll_with(probe_from(view.clone()), no_service());
        assert!(wait_for(&mgr, |s| *s == ServerStatus::Running, 10));
        // Scheduled rotation: the daemon proves with the new token, the app's cache
        // still holds the old one, and a fresh load returns the new one.
        *daemon_token.lock().unwrap() = "after".to_string();
        *view.lock().unwrap() = ("before".to_string(), "after".to_string());
        // Longer than one monitor interval (5 s): at least one probe runs.
        assert!(
            !wait_for(&mgr, |s| matches!(s, ServerStatus::Error(_)), 7),
            "a rotated token must not read as a crash; status {:?}",
            mgr.status()
        );
        assert_eq!(mgr.status(), ServerStatus::Running);
        assert!(!mgr.is_auto_restart_pending(), "no restart is queued for a healthy server");
        mgr.kill_child();
    }

    #[cfg(unix)]
    #[test]
    fn a_spawned_server_is_recorded_under_its_pid_and_the_record_goes_with_it() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mut mgr, path) = manager_recording_in(dir.path());
        let script = dir.path().join("cli.js");
        std::fs::write(&script, "exec sleep 30\n").unwrap();

        assert_eq!(
            mgr.spawn_server(LaunchSelection {
                node_path: "/bin/sh".into(),
                cli_js: script.clone()
            }),
            Ok(StartOutcome::Spawned)
        );
        let pid = mgr.child.as_ref().expect("the spawned child").id();
        assert_eq!(owned_server::read_pid(&path), Some(pid), "the record names the spawned server");

        mgr.kill_child();
        assert_eq!(owned_server::read_pid(&path), None, "a stopped server leaves no record");
    }

    #[cfg(unix)]
    #[test]
    fn a_child_that_dies_during_startup_leaves_no_pid_record() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mut mgr, path) = manager_recording_in(dir.path());
        let child = Command::new("sh").args(["-c", "exit 3"]).spawn().unwrap();
        owned_server::record_pid(&path, child.id()).unwrap();
        mgr.child = Some(child);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;

        let start = Instant::now();
        let msg = loop {
            if let Some(msg) = mgr.check_startup_child_exit() {
                break msg;
            }
            assert!(start.elapsed() < Duration::from_secs(10), "the child never exited");
            thread::sleep(Duration::from_millis(20));
        };
        assert!(!msg.is_empty());
        assert!(mgr.child.is_none());
        assert_eq!(owned_server::read_pid(&path), None);
    }

    use super::*;

    // -- resolve_cli_js candidate layout (#6640) --
    //
    // The installed desktop app must find its bundled server on every platform.
    // Tauri v2 stages resources next to the exe on Windows (MSI) / Linux
    // (AppImage/deb) and under Contents/Resources on macOS. These pin the path
    // derivation — the actual #6640 bug was that the old code only knew the
    // macOS layout, so the installed Windows tray never found its own server.

    #[test]
    fn bundled_cli_js_offers_next_to_exe_first() {
        let exe = PathBuf::from("C:/Program Files/Chroxy/Chroxy.exe");
        let cands = bundled_cli_js_candidates(&exe);
        assert!(cands.len() >= 2, "expected next-to-exe and macOS candidates");
        // Windows MSI / Linux AppImage/deb layout must be tried first.
        assert!(cands[0].ends_with("server/src/cli.js"), "got {:?}", cands[0]);
        assert!(cands[0].starts_with("C:/Program Files/Chroxy"), "got {:?}", cands[0]);
    }

    #[test]
    fn bundled_cli_js_still_handles_macos_app_layout() {
        let exe = PathBuf::from("/Applications/Chroxy.app/Contents/MacOS/chroxy-desktop");
        let cands = bundled_cli_js_candidates(&exe);
        assert!(
            cands
                .iter()
                .any(|p| p.ends_with("Contents/Resources/server/src/cli.js")),
            "macOS Resources layout must still be a candidate: {:?}",
            cands
        );
    }

    // -- bind host (#5356) and config.json precedence (#8890) --
    //
    // Loopback by default: with no `host` in config.json the spawn must pin
    // CHROXY_HOST=127.0.0.1 unless the user explicitly opted into LAN exposure,
    // in which case the var is cleared and the server keeps its 0.0.0.0 default.

    fn host_env(mgr: &ServerManager) -> EnvAction {
        mgr.launch_resolutions().unwrap().1.env
    }

    #[test]
    fn bind_host_env_defaults_to_loopback() {
        let mgr = ServerManager::new();
        assert!(!mgr.expose_on_lan());
        assert_eq!(host_env(&mgr), EnvAction::Set("127.0.0.1".into()));
    }

    #[test]
    fn bind_host_env_none_when_exposed_on_lan() {
        let mut mgr = ServerManager::new();
        mgr.set_expose_on_lan(true);
        assert!(mgr.expose_on_lan());
        assert_eq!(host_env(&mgr), EnvAction::Clear);
    }

    #[test]
    fn set_expose_on_lan_toggles_back_to_loopback() {
        let mut mgr = ServerManager::new();
        mgr.set_expose_on_lan(true);
        mgr.set_expose_on_lan(false);
        assert_eq!(host_env(&mgr), EnvAction::Set("127.0.0.1".into()));
    }

    #[test]
    fn config_tunnel_and_host_beat_the_app_settings_at_spawn() {
        let mut mgr = ServerManager::new();
        mgr.set_tunnel_mode("quick");
        mgr.set_expose_on_lan(true);
        mgr.config.tunnel = Some("named".into());
        mgr.config.host = Some("127.0.0.1".into());
        let (tunnel, host) = mgr.launch_resolutions().unwrap();
        assert_eq!((tunnel.effective.as_str(), tunnel.env), ("named", EnvAction::Clear));
        assert_eq!((host.effective.as_str(), host.env), ("127.0.0.1", EnvAction::Clear));
    }

    #[test]
    fn unset_config_leaves_the_app_tunnel_and_host_unchanged() {
        let mut mgr = ServerManager::new();
        mgr.set_tunnel_mode("quick");
        let (tunnel, host) = mgr.launch_resolutions().unwrap();
        assert_eq!(tunnel.env, EnvAction::Set("quick".into()));
        assert_eq!(host.env, EnvAction::Set("127.0.0.1".into()));
    }

    #[test]
    fn a_bad_config_tunnel_refuses_the_spawn_and_runs_nothing() {
        let mut mgr = ServerManager::new();
        mgr.set_tunnel_mode("quick");
        mgr.config.tunnel = Some("cloudflare:naemd".into());
        let err = mgr.launch_resolutions().unwrap_err();
        assert!(err.contains("cloudflare:naemd"), "{}", err);
        // `/bin/sh` would run and succeed if the spawn were reached.
        assert_eq!(
            mgr.spawn_server(LaunchSelection {
                node_path: "/bin/sh".into(),
                cli_js: "/nonexistent".into()
            }),
            Err(err)
        );
        assert_eq!(mgr.status(), ServerStatus::Stopped, "nothing was started");
    }

    #[test]
    fn an_unreadable_config_refuses_the_start_and_leaves_the_manager_alone() {
        let mut mgr = ServerManager::new();
        mgr.config.tunnel = Some("named".into());
        let err = mgr.apply_launch_overrides(Err("config.json is not valid JSON".into())).unwrap_err();
        assert!(err.contains("config.json"));
        assert_eq!(mgr.config.tunnel.as_deref(), Some("named"), "nothing was replaced by a default");
        // And a good read replaces both values, including clearing them.
        mgr.apply_launch_overrides(Ok(config::LaunchOverrides { tunnel: None, host: Some("127.0.0.1".into()) })).unwrap();
        assert_eq!((mgr.config.tunnel.clone(), mgr.config.host.clone()), (None, Some("127.0.0.1".to_string())));
    }

    #[test]
    fn apply_env_action_sets_or_removes_the_variable() {
        let mut cmd = Command::new("true");
        apply_env_action(&mut cmd, "CHROXY_TUNNEL", &EnvAction::Set("quick".into()));
        apply_env_action(&mut cmd, "CHROXY_HOST", &EnvAction::Clear);
        let env: std::collections::HashMap<_, _> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned())))
            .collect();
        assert_eq!(env["CHROXY_TUNNEL"], Some("quick".to_string()));
        // `None` is an explicit removal: it also beats an inherited value.
        assert_eq!(env["CHROXY_HOST"], None);
    }

    // -- build_enriched_path --
    //
    // These tests pin down the pure PATH-enrichment helper used before
    // spawning the Node server child. They exercise the Unix path shape
    // because the helper is Unix-specific (Windows only gets node_bin +
    // base_path).

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_prepends_node_bin_first() {
        let out = build_enriched_path("/usr/bin:/bin", "/tmp/node/bin", None, ":");
        assert!(
            out.starts_with("/tmp/node/bin:"),
            "node_bin must be prepended first, got: {}",
            out
        );
    }

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_appends_base_path_verbatim() {
        let out = build_enriched_path("/existing:/stuff", "/tmp/node/bin", None, ":");
        assert!(
            out.ends_with("/existing:/stuff"),
            "base_path should end the result, got: {}",
            out
        );
    }

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_includes_system_bins_on_unix() {
        // Base path is deliberately missing Homebrew + /usr/local/bin.
        let out = build_enriched_path("/usr/bin:/bin", "/tmp/node/bin", None, ":");
        assert!(out.contains("/opt/homebrew/bin"), "homebrew missing: {}", out);
        assert!(out.contains("/usr/local/bin"), "/usr/local/bin missing: {}", out);
    }

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_skips_system_dir_already_in_base_path() {
        let out = build_enriched_path(
            "/opt/homebrew/bin:/usr/bin:/bin",
            "/tmp/node/bin",
            None,
            ":",
        );
        // Homebrew appears exactly once (in the base path) — not prepended again.
        let occurrences = out.split(':').filter(|e| *e == "/opt/homebrew/bin").count();
        assert_eq!(occurrences, 1, "homebrew duplicated in: {}", out);
    }

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_includes_user_install_dirs_when_home_is_some() {
        let home = std::path::PathBuf::from("/Users/alice");
        let out = build_enriched_path("/usr/bin:/bin", "/tmp/node/bin", Some(&home), ":");
        assert!(
            out.contains("/Users/alice/.local/bin"),
            "~/.local/bin missing: {}",
            out
        );
        assert!(
            out.contains("/Users/alice/.npm-global/bin"),
            "~/.npm-global/bin missing: {}",
            out
        );
        assert!(
            out.contains("/Users/alice/.claude/local/node_modules/.bin"),
            "~/.claude/local/node_modules/.bin missing: {}",
            out
        );
    }

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_omits_user_install_dirs_when_home_is_none() {
        let out = build_enriched_path("/usr/bin:/bin", "/tmp/node/bin", None, ":");
        assert!(!out.contains(".local/bin"), "should not inject .local/bin without HOME: {}", out);
        assert!(!out.contains(".npm-global/bin"), "should not inject .npm-global/bin without HOME: {}", out);
        assert!(
            !out.contains(".claude/local/node_modules/.bin"),
            "should not inject claude-local without HOME: {}",
            out
        );
    }

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_handles_empty_base_path() {
        // An empty base PATH happens when `env -i` strips it — the helper
        // must still produce a usable PATH (no leading/trailing separators,
        // no empty elements).
        let out = build_enriched_path("", "/tmp/node/bin", None, ":");
        assert!(!out.is_empty());
        assert!(!out.starts_with(':'), "leading separator: {}", out);
        assert!(!out.ends_with(':'), "trailing separator: {}", out);
        assert!(!out.contains("::"), "empty element: {}", out);
    }

    #[cfg(unix)]
    #[test]
    fn build_enriched_path_handles_empty_node_bin() {
        // resolve_node22() could conceivably return a root path with no
        // parent — guard against prepending an empty string (which would
        // produce a leading `:` and silently search CWD).
        let out = build_enriched_path("/usr/bin:/bin", "", None, ":");
        assert!(!out.starts_with(':'), "leading separator: {}", out);
        assert!(!out.contains("::"), "empty element: {}", out);
    }

    #[test]
    fn build_enriched_path_honors_custom_separator() {
        // Windows callers pass ";" — verify the helper does not hardcode ":".
        let out = build_enriched_path("C:\\Windows;C:\\Windows\\System32", "C:\\node", None, ";");
        // The windows branch only prepends node_bin + base_path.
        assert!(out.starts_with("C:\\node;"), "unexpected prefix: {}", out);
        assert!(out.ends_with("C:\\Windows;C:\\Windows\\System32"), "unexpected suffix: {}", out);
    }

    /// User install dir already in base_path must not be duplicated.
    /// Symmetric to `build_enriched_path_skips_system_dir_already_in_base_path`
    /// but exercises the user-dir branch (`~/.local/bin`, `~/.npm-global/bin`).
    #[cfg(unix)]
    #[test]
    fn build_enriched_path_skips_user_install_dir_already_in_base_path() {
        let home = std::path::PathBuf::from("/Users/alice");
        // base_path already contains both user install dirs.
        let base = "/Users/alice/.local/bin:/Users/alice/.npm-global/bin:/usr/bin:/bin";
        let out = build_enriched_path(base, "/tmp/node/bin", Some(&home), ":");

        let local_bin_count = out.split(':').filter(|e| *e == "/Users/alice/.local/bin").count();
        assert_eq!(local_bin_count, 1, "~/.local/bin duplicated in: {}", out);

        let npm_bin_count = out.split(':').filter(|e| *e == "/Users/alice/.npm-global/bin").count();
        assert_eq!(npm_bin_count, 1, "~/.npm-global/bin duplicated in: {}", out);
    }

    /// When `node_bin` equals a system bin (e.g. `/usr/bin`) the contract is:
    /// that directory appears exactly once in the output — node_bin is
    /// prepended, and the dedup logic then suppresses the duplicate from the
    /// system-bins list.
    #[cfg(unix)]
    #[test]
    fn build_enriched_path_node_bin_equals_system_bin_appears_once() {
        // node_bin == "/usr/bin" — also a system bin candidate.
        let out = build_enriched_path("/bin", "/usr/bin", None, ":");
        let count = out.split(':').filter(|e| *e == "/usr/bin").count();
        assert_eq!(count, 1, "/usr/bin should appear exactly once, got: {}", out);
        // It should still be first (node_bin is always prepended before system bins).
        assert!(out.starts_with("/usr/bin:"), "node_bin must be first, got: {}", out);
    }

    /// Regression: element-level dedup must not suppress `/bin` because
    /// `base_path` contains `/sbin` (substring match would incorrectly skip it).
    #[cfg(unix)]
    #[test]
    fn build_enriched_path_sbin_does_not_suppress_bin() {
        // base_path contains /sbin but NOT /bin.
        let out = build_enriched_path("/sbin:/usr/sbin", "/tmp/node/bin", None, ":");
        assert!(
            out.split(':').any(|e| e == "/bin"),
            "/bin should be present when base_path only has /sbin, got: {}",
            out
        );
    }

    #[test]
    fn initial_generation_is_zero() {
        let mgr = ServerManager::new();
        let initial = mgr.health_generation.load(Ordering::SeqCst);
        assert_eq!(initial, 0);
    }

    #[test]
    fn stop_increments_generation() {
        let mut mgr = ServerManager::new();
        let gen_before = mgr.health_generation.load(Ordering::SeqCst);
        mgr.stop();
        let gen_after = mgr.health_generation.load(Ordering::SeqCst);
        assert_eq!(gen_after, gen_before + 1);
    }

    #[test]
    fn multiple_stops_increment_generation_each_time() {
        let mut mgr = ServerManager::new();
        mgr.stop();
        mgr.stop();
        mgr.stop();
        let gen = mgr.health_generation.load(Ordering::SeqCst);
        assert_eq!(gen, 3);
    }

    #[test]
    fn health_poll_advances_generation_on_spawn() {
        let mgr = ServerManager::new();
        let gen_before = mgr.health_generation.load(Ordering::SeqCst);
        // start_health_poll increments generation before spawning thread
        mgr.start_health_poll();
        let gen_after = mgr.health_generation.load(Ordering::SeqCst);
        assert_eq!(gen_after, gen_before + 1);
        // Advance generation to stop the spawned thread
        mgr.health_generation.fetch_add(1, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(100));
    }

    #[test]
    fn second_health_poll_invalidates_first() {
        let mgr = ServerManager::new();
        // First poll gets generation 1
        mgr.start_health_poll();
        assert_eq!(mgr.health_generation.load(Ordering::SeqCst), 1);
        // Second poll gets generation 2 — first thread will see mismatch
        mgr.start_health_poll();
        assert_eq!(mgr.health_generation.load(Ordering::SeqCst), 2);
        // Clean up: advance generation to stop the second thread
        mgr.health_generation.fetch_add(1, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(100));
    }

    #[test]
    fn health_poll_exits_within_500ms_of_generation_change() {
        let mgr = ServerManager::new();
        // Start a health poll (spawns a thread that sleeps 2s between checks)
        mgr.start_health_poll();
        let poll_gen = mgr.health_generation.load(Ordering::SeqCst);

        // Wait a bit for the thread to enter its sleep
        thread::sleep(Duration::from_millis(50));

        let before = Instant::now();
        // Invalidate the generation — thread should wake up and exit quickly
        mgr.health_generation.fetch_add(1, Ordering::SeqCst);
        assert_ne!(mgr.health_generation.load(Ordering::SeqCst), poll_gen);

        // Wait for the thread to exit (poll every 50ms, up to 600ms)
        // If interruptible, it exits in <200ms. If not, it takes up to 4s.
        thread::sleep(Duration::from_millis(500));
        let elapsed = before.elapsed();
        // Verify it exited well under the old 2s sleep
        assert!(
            elapsed < Duration::from_secs(1),
            "Thread took {:?} to exit — should be <500ms",
            elapsed
        );
    }

    #[test]
    fn restarting_status_has_correct_label() {
        assert_eq!(ServerStatus::Restarting.label(), "Restarting...");
    }

    #[test]
    fn restart_backoff_increases_with_count() {
        let mgr = ServerManager::new();

        // Initial: 3s
        assert_eq!(mgr.restart_backoff(), Duration::from_secs(3));

        // After 1st attempt: 6s
        mgr.restart_count.store(1, Ordering::Relaxed);
        assert_eq!(mgr.restart_backoff(), Duration::from_secs(6));

        // After 2nd attempt: 12s
        mgr.restart_count.store(2, Ordering::Relaxed);
        assert_eq!(mgr.restart_backoff(), Duration::from_secs(12));

        // Capped at 12s
        mgr.restart_count.store(10, Ordering::Relaxed);
        assert_eq!(mgr.restart_backoff(), Duration::from_secs(12));
    }

    #[test]
    fn try_auto_restart_rejects_at_max_attempts() {
        let mut mgr = ServerManager::new();
        mgr.restart_count
            .store(ServerManager::MAX_RESTART_ATTEMPTS, Ordering::Relaxed);

        let result = mgr.try_auto_restart(StartOrigin::Launch);
        assert!(result.is_err());
        assert_eq!(
            mgr.status(),
            ServerStatus::Error(format!(
                "Auto-restart failed after {} attempts",
                ServerManager::MAX_RESTART_ATTEMPTS
            ))
        );
    }

    #[test]
    fn stop_sets_user_stopped_and_clears_auto_restart() {
        let mut mgr = ServerManager::new();
        mgr.auto_restart_pending.store(true, Ordering::Relaxed);

        mgr.stop();

        assert!(mgr.user_stopped.load(Ordering::Relaxed));
        assert!(!mgr.auto_restart_pending.load(Ordering::Relaxed));
        assert_eq!(mgr.status(), ServerStatus::Stopped);
    }

    // -- exit handler safety: double-stop must not panic (#3696) --
    //
    // The Tauri RunEvent::ExitRequested handler in lib.rs calls
    // ServerManager::stop() to make sure the spawned Node server child
    // is SIGTERM'd before the process tears down. Several user-driven
    // quit paths already call stop() first (tray "Quit" menu item,
    // WindowEvent::CloseRequested), so ExitRequested will routinely
    // invoke stop() a second time on an already-stopped manager. This
    // test pins the contract — back-to-back stops must remain a no-op
    // without panicking or leaving state inconsistent.
    #[test]
    fn double_stop_is_safe_for_exit_handler() {
        let mut mgr = ServerManager::new();

        // First stop: from tray "Quit" or window close handler.
        mgr.stop();
        assert_eq!(mgr.status(), ServerStatus::Stopped);
        assert!(mgr.child.is_none());

        // Second stop: from the new RunEvent::ExitRequested handler.
        // Must not panic, must leave manager in a Stopped state.
        mgr.stop();
        assert_eq!(mgr.status(), ServerStatus::Stopped);
        assert!(mgr.child.is_none());
        assert!(mgr.user_stopped.load(Ordering::Relaxed));
    }

    #[test]
    fn max_restart_attempts_is_three() {
        assert_eq!(ServerManager::MAX_RESTART_ATTEMPTS, 3);
    }

    #[test]
    fn get_logs_returns_buffered_lines() {
        let mgr = ServerManager::new();
        {
            let mut buf = lock_or_recover(&mgr.log_buffer);
            buf.push_back("line 1".to_string());
            buf.push_back("line 2".to_string());
        }
        let logs = mgr.get_logs();
        assert_eq!(logs, vec!["line 1", "line 2"]);
    }

    #[test]
    fn get_logs_returns_empty_vec_when_no_logs() {
        let mgr = ServerManager::new();
        assert!(mgr.get_logs().is_empty());
    }

    // -- push_log_line: shared helper used by health-poll (#2846) --

    #[test]
    fn push_log_line_appends_to_buffer() {
        let mgr = ServerManager::new();
        ServerManager::push_log_line(&mgr.log_buffer, "[health] attempt #1".to_string());
        ServerManager::push_log_line(&mgr.log_buffer, "[health] attempt #2".to_string());
        let logs = mgr.get_logs();
        assert_eq!(
            logs,
            vec!["[health] attempt #1".to_string(), "[health] attempt #2".to_string()]
        );
    }

    #[test]
    fn push_log_line_enforces_100_line_ceiling() {
        let mgr = ServerManager::new();
        let cap = ServerManager::MAX_LOG_LINES;
        let overflow = 50usize;
        for i in 0..(cap + overflow) {
            ServerManager::push_log_line(&mgr.log_buffer, format!("line {}", i));
        }
        let logs = mgr.get_logs();
        assert_eq!(logs.len(), cap, "buffer must cap at MAX_LOG_LINES");
        // Oldest `overflow` lines dropped; buffer should start at "line {overflow}".
        assert_eq!(logs.first().unwrap(), &format!("line {}", overflow));
        assert_eq!(logs.last().unwrap(), &format!("line {}", cap + overflow - 1));
    }

    #[test]
    fn push_log_line_surfaces_through_get_startup_logs_style_tail() {
        // Simulate what the `get_startup_logs` command does: take the last N
        // lines of the buffer after health-poll lines have been pushed.
        let mgr = ServerManager::new();
        // Simulate a stdout line (as the drain thread would push — unprefixed).
        ServerManager::push_log_line(&mgr.log_buffer, "server starting".to_string());
        // Simulate a stderr line (as the drain thread would push — [stderr] prefixed).
        ServerManager::push_log_line(&mgr.log_buffer, "[stderr] warning: bind".to_string());
        // Simulate health-poll lines landing in the same buffer.
        ServerManager::push_log_line(
            &mgr.log_buffer,
            "[health] attempt #1 GET http://127.0.0.1:8765/ -> Err(connection refused) (2ms)"
                .to_string(),
        );
        ServerManager::push_log_line(
            &mgr.log_buffer,
            "[health] TIMEOUT after 60s: 30 attempt(s) total, 0 non-200, 30 network errors"
                .to_string(),
        );

        let all = mgr.get_logs();
        // Mirror the logic in lib.rs::get_startup_logs with limit=30.
        let n = 30usize.min(all.len());
        let start = all.len().saturating_sub(n);
        let tail: Vec<String> = all[start..].to_vec();

        assert_eq!(tail.len(), 4);
        assert!(tail.iter().any(|l| l == "server starting"));
        assert!(tail.iter().any(|l| l.starts_with("[stderr]")));
        assert!(tail.iter().any(|l| l.contains("connection refused")));
        assert!(tail.iter().any(|l| l.contains("TIMEOUT after 60s")));
    }

    // Lifetime supervision is driven through the production loop, including the
    // backoff, service wait and operation gate. Fixtures own every child/pid.
    #[cfg(unix)]
    static LIFETIME_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(unix)]
    type SleepAction = Box<dyn Fn(&LifetimeFixture, u32)>;

    #[cfg(unix)]
    struct LifetimeFixture {
        _serial: std::sync::MutexGuard<'static, ()>,
        manager: Mutex<ServerManager>,
        sleeps: std::cell::Cell<u32>,
        starts: std::cell::Cell<u32>,
        spawns: std::cell::Cell<u32>,
        events: std::cell::RefCell<Vec<&'static str>>,
        records: std::cell::RefCell<Vec<crate::SupervisionEvent>>,
        ui_epoch: Arc<AtomicU64>,
        queued: std::cell::RefCell<Vec<(u64, crate::SupervisionEvent)>>,
        defer_effects: std::cell::Cell<bool>,
        on_startup: Box<dyn Fn(&Self)>,
        spawn_error: Option<String>,
        exit_on_timeout: Option<i32>,
        service: tray_state::ServiceDetection,
        service_wait: tray_state::ServiceWait,
        on_sleep: SleepAction,
        on_wait: Box<dyn Fn(&Self)>,
        on_probe: Box<dyn Fn(&Self)>,
    }

    #[cfg(unix)]
    fn fixture_child(mgr: &mut ServerManager) {
        mgr.child = Some(Command::new("/bin/cat").stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap());
        mgr.child_started = Some(Instant::now());
        mgr.child_ready.store(false, Ordering::SeqCst);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
    }

    #[cfg(unix)]
    fn fixture_restart(mgr: &mut ServerManager) {
        assert_eq!(mgr.restart_with(StartOrigin::User, test_selection(), |m, _, _| {
            fixture_child(m);
            Ok(StartOutcome::Spawned)
        }), Ok(StartOutcome::Spawned));
    }

    #[cfg(unix)]
    fn fixture_crash(mgr: &mut ServerManager) {
        let child = mgr.child.as_mut().unwrap();
        drop(child.stdin.take());
        child.wait().unwrap();
    }

    #[cfg(unix)]
    fn fixture_exit(mgr: &mut ServerManager, code: i32) {
        mgr.kill_child();
        let mut child = Command::new("/bin/sh").args(["-c", &format!("exit {code}")]).spawn().unwrap();
        child.wait().unwrap();
        mgr.child = Some(child);
    }

    #[cfg(unix)]
    impl LifetimeFixture {
        fn new(on_sleep: impl Fn(&Self, u32) + 'static) -> Self {
            let serial = lock_or_recover(&LIFETIME_TEST_LOCK);
            let mut mgr = manager_on(18765);
            fixture_restart(&mut mgr);
            let ui_epoch = mgr.ui_supervision_epoch();
            Self { _serial: serial, manager: Mutex::new(mgr), sleeps: 0.into(), starts: 0.into(), spawns: 0.into(), events: Default::default(), records: Default::default(), ui_epoch, queued: Default::default(), defer_effects: false.into(),
                on_startup: Box::new(|h| {
                    let mgr = lock_or_recover(&h.manager);
                    if mgr.child.is_some() {
                        mgr.child_ready.store(true, Ordering::SeqCst);
                        *lock_or_recover(&mgr.status) = ServerStatus::Running;
                    }
                }),
                spawn_error: None,
                exit_on_timeout: None,
                service: tray_state::ServiceDetection::Absent,
                service_wait: tray_state::ServiceWait::NotInstalled,
                on_sleep: Box::new(on_sleep), on_wait: Box::new(|_| {}), on_probe: Box::new(|_| {}) }

        }
        fn run(&self, epoch: u64) {
            crate::supervise_owned_server_with(self, crate::StartupContext::Restart, epoch);
        }
        fn epoch(&self) -> u64 { lock_or_recover(&self.manager).supervision_epoch() }
    }

    #[cfg(unix)]
    impl crate::OwnedServerMonitor for LifetimeFixture {
        fn manager(&self) -> &Mutex<ServerManager> { &self.manager }
        fn startup(&self, context: crate::StartupContext, epoch: u64) -> crate::StartupOutcome {
            if !lock_or_recover(&self.manager).supervises(epoch) { return crate::StartupOutcome::Observe; }
            self.starts.set(self.starts.get() + 1);
            (self.on_startup)(self);
            crate::monitor_startup_with(self, context, epoch)
        }
        fn startup_sleep(&self) {}
        fn sleep(&self, _: Duration) {
            let tick = self.sleeps.get() + 1;
            self.sleeps.set(tick);
            assert!(tick <= 12, "lifetime loop did not stop");
            (self.on_sleep)(self, tick);
        }
        fn service(&self) -> tray_state::ServiceDetection { self.service.clone() }
        fn wait_service(&self, _: tray_state::ServiceDetection) -> tray_state::ServiceWait {
            (self.on_wait)(self);
            self.service_wait.clone()
        }
        fn probe(&self, _: &mut ServerManager) -> Result<LaunchSelection, String> {
            assert!(self.manager.try_lock().is_ok(), "runtime check must not hold the manager lock");
            (self.on_probe)(self);
            test_selection()
        }
        fn restart(&self, mgr: &mut ServerManager, selection: Result<LaunchSelection, String>) -> Result<StartOutcome, String> {
            self.spawns.set(self.spawns.get() + 1);
            mgr.auto_restart_with(StartOrigin::Launch, selection, |m, _, _| {
                if let Some(error) = &self.spawn_error { return Err(error.clone()); }
                fixture_child(m);
                Ok(StartOutcome::Spawned)
            })
        }
        fn emit(&self, epoch: u64, event: crate::SupervisionEvent) {
            if let (Some(code), crate::SupervisionEvent::Failure("Restart Timeout", _, _)) = (self.exit_on_timeout, &event) {
                fixture_exit(&mut lock_or_recover(&self.manager), code);
            }
            if self.defer_effects.get() {
                self.queued.borrow_mut().push((epoch, event));
            } else {
                self.dispatch(epoch, event);
            }
        }
    }

    #[cfg(unix)]
    impl LifetimeFixture {
        fn dispatch(&self, epoch: u64, event: crate::SupervisionEvent) {
            crate::supervision_effect(&self.ui_epoch, epoch, || {
                self.events.borrow_mut().push(match event {
                    crate::SupervisionEvent::Restarting(_) => "restarting",
                    crate::SupervisionEvent::Failure(_, _, _) => "failure",
                    _ => "other",
                });
                self.records.borrow_mut().push(event);
            });
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_timeout_and_later_exit_report_separate_failures() {
        for (code, consumed) in [1, 75, 78, 74].into_iter().flat_map(|code| [false, true].map(|consumed| (code, consumed))) {
            let mut host = LifetimeFixture::new(move |h, tick| {
                assert_eq!(tick, 1);
                let mut mgr = lock_or_recover(&h.manager);
                fixture_exit(&mut mgr, code);
                if consumed { assert!(!mgr.has_live_child()); }
            });
            host.on_startup = Box::new(|_| {});
            host.run(host.epoch());
            let records = host.records.borrow();
            let failures: Vec<_> = records.iter().filter_map(|e| match e {
                crate::SupervisionEvent::Failure(_, text, live) => Some((text.as_str(), *live)),
                _ => None,
            }).collect();
            let exit = classify_startup_exit(&[], 18765, Some(code));
            assert_eq!(failures, [("Server failed to restart within 60 seconds.", true), (exit.as_str(), false)]);
            assert_eq!(host.spawns.get(), 0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_exit_right_after_the_last_startup_look_keeps_its_own_cause() {
        for code in [1, 75, 78, 74] {
            let mut host = LifetimeFixture::new(|_, tick| assert_eq!(tick, 1));
            host.on_startup = Box::new(|_| {});
            host.exit_on_timeout = Some(code);
            host.run(host.epoch());
            let records = host.records.borrow();
            let failures: Vec<_> = records.iter().filter_map(|e| match e {
                crate::SupervisionEvent::Failure(_, text, live) => Some((text.as_str(), *live)),
                _ => None,
            }).collect();
            let exit = classify_startup_exit(&[], 18765, Some(code));
            assert_eq!(failures, [("Server failed to restart within 60 seconds.", true), (exit.as_str(), false)]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_refused_user_start_ends_only_its_own_attempts_supervision() {
        let _attempts = lock_or_recover(&crate::window::ATTEMPT_TEST_LOCK);
        let host = LifetimeFixture::new(|_, _| {});
        let epoch = host.epoch();
        let old = crate::window::begin_attempt();
        assert!(!crate::refused_start_ends_supervision(&host.manager, old, "refused"), "a live child keeps its monitor");
        fixture_crash(&mut lock_or_recover(&host.manager));
        let newer = crate::window::begin_attempt();
        assert!(!crate::refused_start_ends_supervision(&host.manager, old, "refused"), "a newer attempt keeps its state");
        assert_eq!(host.epoch(), epoch);
        assert!(crate::refused_start_ends_supervision(&host.manager, newer, "refused"));
        assert_ne!(host.epoch(), epoch);
        assert_eq!(lock_or_recover(&host.manager).status(), ServerStatus::Error("refused".into()));
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_respawn_that_cannot_start_ends_the_loop() {
        let mut host = LifetimeFixture::new(|h, tick| {
            if tick == 1 { fixture_crash(&mut lock_or_recover(&h.manager)); }
        });
        host.spawn_error = Some("Port 18765 is in use".into());
        host.run(host.epoch());
        assert_eq!(host.spawns.get(), 1);
        let records = host.records.borrow();
        assert_eq!(records.iter().filter(|e| matches!(e, crate::SupervisionEvent::Notice("Server Crashed", _))).count(), 1);
        let failures: Vec<_> = records.iter().filter_map(|e| match e {
            crate::SupervisionEvent::Failure(_, text, false) => Some(text.as_str()),
            _ => None,
        }).collect();
        assert_eq!(failures, ["Auto-restart failed: Port 18765 is in use. Fix the problem above, then click Start Server in the tray menu."]);
        assert!(matches!(records.last(), Some(crate::SupervisionEvent::Failure(_, _, false))));
        assert!(matches!(records.get(records.len() - 2), Some(crate::SupervisionEvent::Menu(crate::MenuState::Stopped))));
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_failed_user_attempt_retires_backoff_and_preserves_the_new_cause() {
        for action in ["start-runtime", "start-port", "restart-runtime", "restart-port", "guard-port"] {
            let host = LifetimeFixture::new(move |h, tick| {
                let mut mgr = lock_or_recover(&h.manager);
                match tick {
                    1 => fixture_crash(&mut mgr),
                    2 => {
                        let cause = "new user attempt refused";
                        let result = match action {
                            "start-runtime" => mgr.start_with(StartOrigin::User, |m, _| Err(m.runtime_refused(cause.into()))),
                            "start-port" => mgr.start_with(StartOrigin::User, |_, _| Err(cause.into())),
                            "restart-runtime" => mgr.restart_with(StartOrigin::User, Err(cause.into()), |_, _, selection| selection.map(|_| StartOutcome::Spawned)),
                            "restart-port" => mgr.restart_with(StartOrigin::User, test_selection(), |_, _, _| Err(cause.into())),
                            "guard-port" => { assert!(mgr.failed_user_start(cause)); Err(cause.into()) },
                            _ => unreachable!(),
                        };
                        assert_eq!(result, Err(cause.into()));
                        assert_eq!(mgr.status(), ServerStatus::Error(cause.into()));
                        h.records.borrow_mut().clear();
                    }
                    _ => panic!("the overridden backoff resumed"),
                }
            });
            let epoch = host.epoch();
            host.run(epoch);
            assert!(!lock_or_recover(&host.manager).supervises(epoch), "{action}");
            assert_eq!(host.spawns.get(), 0, "{action}");
            assert!(host.records.borrow().is_empty(), "the older loop reported over the newer failure: {action}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_stale_connect_preserves_a_newer_start_or_restart() {
        let _attempts = lock_or_recover(&crate::window::ATTEMPT_TEST_LOCK);
        for restart in [false, true] {
            let host = LifetimeFixture::new(|h, _| lock_or_recover(&h.manager).stop());
            let connect = crate::window::begin_attempt();
            let newer = crate::window::begin_attempt();
            let epoch = {
                let mut mgr = lock_or_recover(&host.manager);
                if restart {
                    fixture_restart(&mut mgr);
                } else {
                    mgr.stop();
                    mgr.start_with(StartOrigin::User, |m, _| { fixture_child(m); Ok(StartOutcome::Spawned) }).unwrap();
                }
                mgr.supervision_epoch()
            };
            assert_eq!(crate::connect_existing_for_attempt(&host.manager, connect), None);
            assert_eq!(host.epoch(), epoch);
            assert_eq!(crate::window::attempt_generation(), newer);
            assert!(!crate::window::awaiting_daemon());
            assert_eq!(lock_or_recover(&host.manager).status(), ServerStatus::Starting);
            host.run(epoch);
            assert!(host.records.borrow().iter().any(|e| matches!(e, crate::SupervisionEvent::Ready(18765))), "the newer startup must still open its dashboard");
            let connect = crate::window::begin_attempt();
            assert_eq!(crate::connect_existing_for_attempt(&host.manager, connect).map(|(owned, _)| owned), Some(false), "a current Connect may adopt after the child stopped");
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_port_conflict_keeps_its_diagnosis_despite_another_daemons_health() {
        let mut host = LifetimeFixture::new(|_, tick| assert_eq!(tick, 1));
        host.on_startup = Box::new(|h| {
            let mut mgr = lock_or_recover(&h.manager);
            fixture_exit(&mut mgr, 1);
            mgr.child_ready.store(true, Ordering::SeqCst);
            *lock_or_recover(&mgr.status) = ServerStatus::Running;
            ServerManager::push_log_line(&mgr.log_buffer, "[stderr] EADDRINUSE".into());
        });
        host.run(host.epoch());
        assert_eq!(host.spawns.get(), 0);
        assert!(!lock_or_recover(&host.manager).is_auto_restart_pending());
        let records = host.records.borrow();
        let failures: Vec<_> = records.iter().filter_map(|e| match e {
            crate::SupervisionEvent::Failure(_, text, false) => Some(text.as_str()),
            _ => None,
        }).collect();
        assert_eq!(failures, [StartupExit::PortInUse.message(18765, Some(1))]);
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_port_text_in_a_long_running_servers_log_does_not_block_its_restart() {
        let host = LifetimeFixture::new(|h, tick| {
            let mut mgr = lock_or_recover(&h.manager);
            match tick {
                1 => {
                    mgr.child_started = Instant::now().checked_sub(STARTUP_WINDOW);
                    assert!(mgr.child_started.is_some());
                    ServerManager::push_log_line(&mgr.log_buffer, "a session's dev server: EADDRINUSE".into());
                    fixture_crash(&mut mgr);
                }
                2 => assert!(mgr.is_auto_restart_pending()),
                3 => mgr.stop(),
                _ => panic!("unexpected tick"),
            }
        });
        host.run(host.epoch());
        assert_eq!(host.spawns.get(), 1);
        assert!(host.events.borrow().contains(&"restarting"));
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_real_adoption_retires_supervision_before_the_handoff() {
        for accepted in [false, true] {
            let host = LifetimeFixture::new(|_, _| panic!("no old monitor may run"));
            let epoch = host.epoch();
            lock_or_recover(&host.manager).signal_auto_restart();
            let calls = std::cell::RefCell::new(Vec::new());
            crate::adopt_external_daemon_with(&host.manager, || {
                let mut mgr = lock_or_recover(&host.manager);
                assert!(!mgr.supervises(epoch));
                assert!(!mgr.has_live_child());
                assert!(!mgr.is_auto_restart_pending());
                assert_eq!(mgr.status(), ServerStatus::Stopped);
                assert_eq!(*calls.borrow(), ["stopped"]);
                calls.borrow_mut().push("show");
                accepted
            }, || calls.borrow_mut().push("stopped"), |_| calls.borrow_mut().push("adopted"));
            host.dispatch(epoch, crate::SupervisionEvent::Failure("Server Error", "stale".into(), false));
            assert!(host.records.borrow().is_empty());
            assert_eq!(*calls.borrow(), if accepted { vec!["stopped", "show", "adopted"] } else { vec!["stopped", "show"] });
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_never_ready_start_and_user_restart_report_once_without_retry() {
        for context in [crate::StartupContext::Start, crate::StartupContext::Restart] {
            let mut host = LifetimeFixture::new(|_, tick| assert_eq!(tick, 1));
            host.on_startup = Box::new(|h| {
                let mut mgr = lock_or_recover(&h.manager);
                fixture_exit(&mut mgr, 1);
                *lock_or_recover(&mgr.status) = ServerStatus::Starting;
            });
            crate::supervise_owned_server_with(&host, context, host.epoch());
            assert_eq!(host.spawns.get(), 0, "a first startup failure must not retry");
            assert!(!lock_or_recover(&host.manager).is_auto_restart_pending());
            let records = host.records.borrow();
            let failures: Vec<_> = records.iter().filter_map(|e| match e {
                crate::SupervisionEvent::Failure(_, cause, false) => Some(cause.as_str()),
                _ => None,
            }).collect();
            assert_eq!(failures, ["Server exited during startup (exit code 1). See logs below."], "one error, notice and focus through the failure sink");
            assert!(matches!(records.last(), Some(crate::SupervisionEvent::Menu(crate::MenuState::Stopped))));
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_failed_automatic_replacements_keep_count_backoff_and_last_cause() {
        let mut host = LifetimeFixture::new(|h, tick| {
            if tick == 1 { fixture_crash(&mut lock_or_recover(&h.manager)); }
        });
        host.on_startup = Box::new(|h| {
            let mut mgr = lock_or_recover(&h.manager);
            if h.starts.get() == 1 {
                mgr.child_ready.store(true, Ordering::SeqCst);
                *lock_or_recover(&mgr.status) = ServerStatus::Running;
            } else {
                fixture_exit(&mut mgr, 2);
                *lock_or_recover(&mgr.status) = ServerStatus::Starting;
            }
        });
        host.run(host.epoch());
        assert_eq!(host.spawns.get(), 3);
        assert_eq!(lock_or_recover(&host.manager).restart_count(), 3);
        let records = host.records.borrow();
        let notices: Vec<_> = records.iter().filter_map(|e| match e {
            crate::SupervisionEvent::Notice("Server Crashed", text) => Some(text.as_str()),
            _ => None,
        }).collect();
        assert_eq!(notices, [
            "Runtime check in 3s (attempt 1/3). Restart requires a passing check.",
            "Runtime check in 6s (attempt 2/3). Restart requires a passing check.",
            "Runtime check in 12s (attempt 3/3). Restart requires a passing check.",
        ]);
        let failures: Vec<_> = records.iter().filter_map(|e| match e {
            crate::SupervisionEvent::Failure(_, text, _) => Some(text.as_str()),
            _ => None,
        }).collect();
        assert_eq!(failures.len(), 4, "each replacement reports once, followed by one terminal summary");
        assert_eq!(failures[3], "Auto-restart failed after 3 attempts. Last error: Server exited during startup (exit code 2). See logs below. Fix the problem above, then click Start Server in the tray menu.");
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_startup_state_refusal_is_not_reported_twice() {
        let mut host = LifetimeFixture::new(|_, tick| assert_eq!(tick, 1));
        host.on_startup = Box::new(|h| {
            let mut mgr = lock_or_recover(&h.manager);
            fixture_exit(&mut mgr, 75);
            *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        });
        host.run(host.epoch());
        assert_eq!(host.events.borrow().iter().filter(|e| **e == "failure").count(), 1);
        assert_eq!(host.spawns.get(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_user_connect_adopt_stop_handoff_and_quit_retire_old_effects() {
        for phase in [ServerStatus::Starting, ServerStatus::Running, ServerStatus::Error("backoff".into()), ServerStatus::Error("failed".into())] {
            for action in ["connect", "adopt", "stop", "handoff", "quit"] {
                let phase = phase.clone();
                let host = LifetimeFixture::new(move |h, tick| {
                    assert_eq!(tick, 1, "a superseded loop must end");
                    let mut mgr = lock_or_recover(&h.manager);
                    *lock_or_recover(&mgr.status) = phase.clone();
                    mgr.auto_restart_pending.store(phase == ServerStatus::Error("backoff".into()), Ordering::Relaxed);
                    match action {
                        "connect" => assert!(mgr.connect_existing_server()),
                        "adopt" => mgr.adopt_service_after_crash(),
                        "handoff" => mgr.stop_for_service_handoff(),
                        "stop" | "quit" => mgr.stop(),
                        _ => unreachable!(),
                    }
                    h.events.borrow_mut().clear();
                });
                let epoch = host.epoch();
                host.run(epoch);
                let mut mgr = lock_or_recover(&host.manager);
                assert!(!mgr.supervises(epoch), "{action} must supersede the old monitor");
                assert!(host.events.borrow().is_empty(), "no old error, focus, reload or notice after {action}");
                assert_eq!(host.spawns.get(), 0);
                if action == "connect" {
                    assert!(mgr.has_live_child(), "connecting to our child transfers supervision");
                } else {
                    assert_eq!(mgr.status(), ServerStatus::Stopped);
                    assert!(!mgr.is_auto_restart_pending());
                }
                mgr.stop();
            }
        }
        // With no child Connect must also cancel backoff and the old monitor.
        let host = LifetimeFixture::new(|h, tick| {
            assert_eq!(tick, 1);
            let mut mgr = lock_or_recover(&h.manager);
            fixture_crash(&mut mgr);
            assert!(!mgr.connect_existing_server());
            h.events.borrow_mut().clear();
        });
        host.run(host.epoch());
        assert!(host.events.borrow().is_empty());
        assert!(!lock_or_recover(&host.manager).is_auto_restart_pending());
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_user_connect_transfers_the_live_childs_monitor() {
        let host = LifetimeFixture::new(|h, tick| match tick {
            1 => {
                let mut mgr = lock_or_recover(&h.manager);
                assert!(mgr.connect_existing_server());
                h.events.borrow_mut().clear();
            }
            2 => fixture_crash(&mut lock_or_recover(&h.manager)),
            4 => lock_or_recover(&h.manager).stop(),
            _ => {},
        });
        host.run(host.epoch());
        assert!(host.events.borrow().is_empty());
        crate::monitor_owned_lifetime_with(&host, false, host.epoch());
        assert_eq!(host.spawns.get(), 1, "Connect must keep our child supervised");
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_service_release_rechecks_live_and_stops_before_adoption() {
        for adopt in [false, true] {
            let mut host = LifetimeFixture::new(move |h, tick| {
                if tick == 1 {
                    let mgr = lock_or_recover(&h.manager);
                    *lock_or_recover(&mgr.status) = ServerStatus::Error("lost health".into());
                    mgr.signal_auto_restart();
                }
            });
            host.service = tray_state::ServiceDetection::Installed;
            host.service_wait = if adopt { tray_state::ServiceWait::Adopt(18765) }
                else { tray_state::ServiceWait::Refuse(None, "service unavailable".into()) };
            host.on_wait = Box::new(|h| {
                assert!(!lock_or_recover(&h.manager).has_live_child());
                assert!(matches!(h.records.borrow().last(), Some(crate::SupervisionEvent::Notice("Server Crashed", _))), "notice must not claim the released process is still running");
                assert!(h.records.borrow().iter().any(|e| matches!(e, crate::SupervisionEvent::Menu(crate::MenuState::Restarting))));
                assert!(!h.records.borrow().iter().any(|e| matches!(e, crate::SupervisionEvent::Menu(crate::MenuState::Unresponsive))));
            });
            host.run(host.epoch());
            assert_eq!(host.spawns.get(), 0);
            if adopt {
                let records = host.records.borrow();
                let index = records.iter().position(|e| matches!(e, crate::SupervisionEvent::Adopt(18765))).unwrap();
                assert!(matches!(records[index - 1], crate::SupervisionEvent::Menu(crate::MenuState::Stopped)), "even a refused handoff must leave Start usable");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_ready_child_exit_uses_stopped_wording_and_exit_code() {
        let mut host = LifetimeFixture::new(|h, tick| {
            assert_eq!(tick, 1);
            let mut mgr = lock_or_recover(&h.manager);
            fixture_exit(&mut mgr, 9);
            mgr.child_ready.store(true, Ordering::SeqCst);
            // User stopped prevents a retry but must not erase readiness.
            mgr.user_stopped.store(true, Ordering::Relaxed);
        });
        host.on_startup = Box::new(|h| {
            let mgr = lock_or_recover(&h.manager);
            mgr.child_ready.store(true, Ordering::SeqCst);
            *lock_or_recover(&mgr.status) = ServerStatus::Running;
        });
        host.run(host.epoch());
        let records = host.records.borrow();
        assert!(records.iter().any(|e| matches!(e, crate::SupervisionEvent::Failure(_, text, false) if text == "Server stopped (exit code 9). See logs below.")));
        let mgr = lock_or_recover(&host.manager);
        assert!(mgr.get_logs().iter().any(|line| line.contains("server process stopped:")));
        assert!(!mgr.get_logs().iter().any(|line| line.contains("during startup")));
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_user_restart_without_an_older_loop_restarts_a_later_crash() {
        let host = LifetimeFixture::new(|h, tick| match tick {
            1 => fixture_crash(&mut lock_or_recover(&h.manager)),
            2 => assert!(lock_or_recover(&h.manager).is_auto_restart_pending(), "child exit must schedule a restart"),
            3 => lock_or_recover(&h.manager).stop(),
            _ => panic!("unexpected tick"),
        });
        let epoch = host.epoch();
        host.run(epoch);
        assert_eq!(host.spawns.get(), 1);
        assert_eq!(host.starts.get(), 2, "auto-restart must re-enter startup supervision");
        assert!(host.events.borrow().contains(&"restarting"));
        // These are the real entry-point call sites, rather than a helper-only
        // test that could pass with Restart still launching just startup.
        let lib = include_str!("lib.rs");
        for (entry, context) in [("fn handle_start(app:", "Start"), ("fn restart_own_server(", "Restart")] {
            let start = lib.find(entry).unwrap();
            let tail = &lib[start..];
            let end = tail.find("\n}\n").unwrap();
            assert!(tail[..end].contains(&format!("supervise_owned_server(&app_handle, StartupContext::{context}, epoch)")), "{entry} must wire the lifetime loop");
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_refused_restart_keeps_the_old_child_and_monitor() {
        let host = LifetimeFixture::new(|h, tick| match tick {
            1 => {
                let mut mgr = lock_or_recover(&h.manager);
                let epoch = mgr.supervision_epoch();
                let pid = mgr.child.as_ref().unwrap().id();
                assert!(mgr.restart_with(StartOrigin::User, Err("Node.js check refused".into()), |_, _, _| panic!("refused runtime must not spawn")).is_err());
                assert_eq!(mgr.supervision_epoch(), epoch, "a refusal must not retire the old monitor");
                assert_eq!(mgr.child.as_ref().unwrap().id(), pid);
                fixture_crash(&mut mgr);
            }
            3 => lock_or_recover(&h.manager).stop(),
            _ => {}
        });
        host.run(host.epoch());
        assert_eq!(host.spawns.get(), 1, "old monitor must still handle the later crash");
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_stale_backoff_and_service_wait_cannot_touch_a_new_child() {
        for during_wait in [false, true] {
            let mut host = LifetimeFixture::new(move |h, tick| {
                if tick == 1 { fixture_crash(&mut lock_or_recover(&h.manager)); }
                if tick == 2 && !during_wait {
                    fixture_restart(&mut lock_or_recover(&h.manager));
                    h.events.borrow_mut().clear();
                }
            });
            if during_wait {
                host.on_wait = Box::new(|h| {
                    fixture_restart(&mut lock_or_recover(&h.manager));
                    h.events.borrow_mut().clear();
                });
            }
            let epoch = host.epoch();
            host.run(epoch);
            let mut mgr = lock_or_recover(&host.manager);
            assert!(!mgr.supervises(epoch));
            assert_eq!(host.spawns.get(), 0, "stale monitor must not spawn");
            assert!(host.events.borrow().is_empty(), "stale monitor must emit no UI effects");
            assert_eq!(mgr.status(), ServerStatus::Starting);
            assert!(!mgr.is_auto_restart_pending(), "stale loop must not change the new child's pending flag");
            mgr.stop();
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_a_new_child_during_the_runtime_probe_cancels_the_old_restart() {
        let mut host = LifetimeFixture::new(|h, tick| {
            if tick == 1 { fixture_crash(&mut lock_or_recover(&h.manager)); }
        });
        host.on_probe = Box::new(|h| {
            let mut mgr = lock_or_recover(&h.manager);
            fixture_restart(&mut mgr);
            *lock_or_recover(&mgr.status) = ServerStatus::Error("new child needs recovery".into());
            mgr.signal_auto_restart();
            h.events.borrow_mut().clear();
        });
        let epoch = host.epoch();
        host.run(epoch);
        let mut mgr = lock_or_recover(&host.manager);
        assert!(!mgr.supervises(epoch));
        assert_eq!(host.spawns.get(), 0, "a stale runtime check must not spawn");
        assert_eq!(mgr.status(), ServerStatus::Error("new child needs recovery".into()));
        assert!(mgr.is_auto_restart_pending());
        assert!(host.events.borrow().is_empty());
        mgr.stop();
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_two_quick_restarts_leave_exactly_one_current_monitor() {
        let host = LifetimeFixture::new(|h, tick| match tick {
            3 => fixture_crash(&mut lock_or_recover(&h.manager)),
            5 => lock_or_recover(&h.manager).stop(),
            _ => {}
        });
        let first = host.epoch();
        fixture_restart(&mut lock_or_recover(&host.manager));
        let second = host.epoch();
        fixture_restart(&mut lock_or_recover(&host.manager));
        let third = host.epoch();
        host.run(first);
        host.run(second);
        assert_eq!(host.starts.get(), 0, "stale monitors must skip startup");
        host.run(third);
        assert_eq!(host.spawns.get(), 1, "only the newest monitor may restart");
        assert_eq!(host.starts.get(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_stop_during_backoff_never_spawns() {
        let host = LifetimeFixture::new(|h, tick| match tick {
            1 => fixture_crash(&mut lock_or_recover(&h.manager)),
            2 => { lock_or_recover(&h.manager).stop(); h.events.borrow_mut().clear(); }
            _ => panic!("stopped loop must return"),
        });
        host.run(host.epoch());
        assert_eq!(host.spawns.get(), 0);
        assert_eq!(lock_or_recover(&host.manager).status(), ServerStatus::Stopped);
        assert!(host.events.borrow().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_a_queued_effect_cannot_land_for_a_newer_child() {
        use crate::OwnedServerMonitor;
        let host = LifetimeFixture::new(|h, tick| {
            assert_eq!(tick, 1);
            fixture_restart(&mut lock_or_recover(&h.manager));
        });
        host.defer_effects.set(true);
        // Queue real startup UI work, then supersede it before dispatch.
        host.run(host.epoch());
        assert_eq!(host.queued.borrow().len(), 1);
        assert_eq!(host.startup(crate::StartupContext::Restart, host.epoch()), crate::StartupOutcome::Ready);
        assert_eq!(host.queued.borrow().len(), 2);
        // A queued effect must run even with the process manager held. The old
        // effect is discarded; the newer Restart's own update lands afterward.
        let held = lock_or_recover(&host.manager);
        for (epoch, event) in host.queued.take() { host.dispatch(epoch, event); }
        assert_eq!(host.records.borrow().len(), 1, "stale queued window/tray effect must be dropped");
        assert!(matches!(host.records.borrow()[0], crate::SupervisionEvent::Ready(18765)));
        drop(held);
        lock_or_recover(&host.manager).stop();
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_state_exit_codes_clear_even_an_already_pending_restart() {
        for (code, kind, message) in [
            (75, StartupExit::StateLocked, "Another Chroxy server is already using this data folder. Quit it, then click Start Server."),
            (78, StartupExit::StateUnsupported, "Chroxy can't lock its data folder on this system, so it did not start. The server log has the reason."),
            (74, StartupExit::StateLockError, "Chroxy couldn't open the lock file in its data folder. Check the folder's permissions and free space."),
        ] {
            for pending in [false, true] {
                let host = LifetimeFixture::new(move |h, tick| {
                    assert_eq!(tick, 1, "state refusal must not enter backoff");
                    let mut mgr = lock_or_recover(&h.manager);
                    mgr.kill_child();
                    let mut child = Command::new("/bin/sh").args(["-c", &format!("exit {code}")]).spawn().unwrap();
                    child.wait().unwrap();
                    mgr.child = Some(child);
                    mgr.child_ready.store(false, Ordering::SeqCst);
                    *lock_or_recover(&mgr.status) = ServerStatus::Starting;
                    mgr.auto_restart_pending.store(pending, Ordering::Relaxed);
                    ServerManager::push_log_line(&mgr.log_buffer, "EADDRINUSE".into());
                });
                host.run(host.epoch());
                let mgr = lock_or_recover(&host.manager);
                assert_eq!(mgr.status(), ServerStatus::Error(message.into()));
                assert!(!mgr.is_auto_restart_pending());
                assert_eq!(host.spawns.get(), 0);
                assert_eq!(StartupExit::classify(&["EADDRINUSE".into()], Some(code), true), kind);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_state_exit_during_a_service_wait_or_runtime_probe_never_spawns() {
        for during_probe in [false, true] {
            let mut host = LifetimeFixture::new(|h, tick| {
                if tick == 1 {
                    let mgr = lock_or_recover(&h.manager);
                    // A never-ready, unresponsive child already has a retry set.
                    mgr.child_ready.store(false, Ordering::SeqCst);
                    *lock_or_recover(&mgr.status) = ServerStatus::Error("startup timeout".into());
                    mgr.signal_auto_restart();
                }
            });
            {
                let mut mgr = lock_or_recover(&host.manager);
                mgr.kill_child();
                mgr.child = Some(Command::new("/bin/sh").args(["-c", "read signal; exit 75"]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap());
            }
            if during_probe {
                host.on_probe = Box::new(|h| fixture_crash(&mut lock_or_recover(&h.manager)));
            } else {
                host.on_wait = Box::new(|h| fixture_crash(&mut lock_or_recover(&h.manager)));
                host.on_probe = Box::new(|_| panic!("state refusal after the wait must not reach a runtime probe"));
            }
            host.run(host.epoch());
            let mgr = lock_or_recover(&host.manager);
            assert_eq!(host.spawns.get(), 0, "a child that refused its data folder must never be replaced automatically");
            assert!(!mgr.is_auto_restart_pending());
            assert_eq!(mgr.status(), ServerStatus::Error(StartupExit::StateLocked.message(18765, Some(75))));
        }
    }

    // The former "state code after Running is ordinary" test is deliberately
    // removed: a different server on the same port can have supplied readiness.
    #[cfg(unix)]
    #[test]
    fn lifetime_state_codes_after_readiness_still_refuse_the_data_folder() {
        for code in [75, 78, 74] {
            let host = LifetimeFixture::new(move |h, tick| {
                assert_eq!(tick, 1);
                let mut mgr = lock_or_recover(&h.manager);
                fixture_exit(&mut mgr, code);
                mgr.child_ready.store(true, Ordering::SeqCst);
                *lock_or_recover(&mgr.status) = ServerStatus::Running;
                mgr.signal_auto_restart();
                ServerManager::push_log_line(&mgr.log_buffer, "EADDRINUSE".into());
            });
            host.run(host.epoch());
            let mgr = lock_or_recover(&host.manager);
            assert!(!mgr.is_auto_restart_pending());
            assert_eq!(host.spawns.get(), 0);
            assert_eq!(mgr.status(), ServerStatus::Error(StartupExit::classify(&[], Some(code), true).message(18765, Some(code))));
            assert_eq!(host.events.borrow().iter().filter(|e| **e == "failure").count(), 1);
        }
    }

    #[test]
    fn lifetime_late_good_and_bad_runtime_health_answers_are_ignored() {
        use std::sync::mpsc;
        for answer in [PortState::Chroxy(18765), PortState::Free, PortState::Foreign(18765)] {
            let mut mgr = polling_manager(18765);
            let (entered_tx, entered_rx) = mpsc::channel();
            let (answer_tx, answer_rx) = mpsc::channel();
            let answers = Mutex::new(answer_rx);
            let calls = AtomicU32::new(0);
            let poll = mgr.start_health_poll_timed(Arc::new(move |port| {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 { return PortState::Chroxy(port); }
                entered_tx.send(()).unwrap();
                answers.lock().unwrap().recv_timeout(Duration::from_secs(3)).unwrap()
            }), no_service(), Duration::from_secs(1), Duration::from_millis(1), Duration::from_millis(1));
            entered_rx.recv_timeout(Duration::from_secs(3)).unwrap();
            // Retire the old poll and make a newer child Running before its
            // in-flight answer returns. A bad answer must not signal a restart.
            mgr.kill_child();
            let newer = if matches!(answer, PortState::Chroxy(_)) { ServerStatus::Error("new child is starting".into()) } else { ServerStatus::Running };
            *lock_or_recover(&mgr.status) = newer.clone();
            mgr.auto_restart_pending.store(false, Ordering::Relaxed);
            answer_tx.send(answer).unwrap();
            poll.join().unwrap();
            assert_eq!(mgr.status(), newer, "late {answer:?} changed the newer status");
            assert!(!mgr.is_auto_restart_pending(), "late {answer:?} scheduled a restart");
        }
    }

    #[cfg(unix)]
    #[test]
    fn lifetime_exit_preserves_someone_elses_pid_record() {
        let dir = tempfile::tempdir().unwrap();
        let (mut mgr, path) = manager_recording_in(dir.path());
        let mut child = Command::new("/usr/bin/true").spawn().unwrap();
        child.wait().unwrap();
        let ours = child.id();
        let other = ours + 1;
        owned_server::record_pid(&path, other).unwrap();
        mgr.child = Some(child);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        let mut reaped = Vec::new();
        assert!(mgr.take_exited_child_with(|_, pid, _| reaped.push(pid)).is_some());
        assert_eq!(owned_server::read_pid(&path), Some(other));
        assert_eq!(reaped, vec![ours], "the own-tunnel reaper must receive only our identity");
    }

    // -- classify_startup_exit + check_startup_child_exit (#5492) --

    #[test]
    fn classify_startup_exit_detects_eaddrinuse() {
        let logs = vec![
            "[chroxy] starting server".to_string(),
            "[stderr] Error: listen EADDRINUSE: address already in use 0.0.0.0:8765".to_string(),
        ];
        let msg = classify_startup_exit(&logs, 8765, Some(1));
        assert!(msg.contains("Port 8765 is in use"), "got: {}", msg);
        assert!(
            msg.contains("another chroxy server may already be running on port 8765"),
            "got: {}",
            msg
        );
    }

    #[test]
    fn classify_startup_exit_generic_fallback_includes_exit_code() {
        let logs = vec!["[stderr] something unrelated blew up".to_string()];
        let msg = classify_startup_exit(&logs, 8765, Some(7));
        assert!(msg.contains("exit code 7"), "got: {}", msg);
        assert!(!msg.contains("EADDRINUSE"), "got: {}", msg);
    }

    #[test]
    fn classify_startup_exit_signal_fallback_when_no_exit_code() {
        let msg = classify_startup_exit(&[], 8765, None);
        assert!(msg.contains("terminated by signal"), "got: {}", msg);
    }

    #[cfg(unix)]
    #[test]
    fn check_startup_child_exit_flags_dead_child_and_stops_health_poll() {
        let mut mgr = ServerManager::new();
        mgr.config.port = 9911;
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        ServerManager::push_log_line(
            &mgr.log_buffer,
            "[stderr] Error: listen EADDRINUSE: address already in use 0.0.0.0:9911".to_string(),
        );

        // Spawn a child that exits immediately and reap it so try_wait()
        // deterministically reports the cached exit status.
        let mut child = Command::new("sh").args(["-c", "exit 1"]).spawn().unwrap();
        child.wait().unwrap();
        mgr.child = Some(child);

        let gen_before = mgr.health_generation.load(Ordering::SeqCst);
        let msg = mgr
            .check_startup_child_exit()
            .expect("dead child during Starting must surface an error");

        assert!(msg.contains("Port 9911 is in use"), "got: {}", msg);
        assert!(matches!(mgr.status(), ServerStatus::Error(_)));
        assert!(mgr.child.is_none(), "child handle must be cleared");
        assert!(
            mgr.health_generation.load(Ordering::SeqCst) > gen_before,
            "health poll generation must advance so a foreign 200 can't flip status"
        );
        // The exit itself is logged so it shows up in the startup-log panel.
        assert!(
            mgr.get_logs()
                .iter()
                .any(|l| l.contains("exited during startup")),
            "logs: {:?}",
            mgr.get_logs()
        );
    }

    #[cfg(unix)]
    #[test]
    fn check_startup_child_exit_ignores_live_child() {
        let mut mgr = ServerManager::new();
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;

        let child = Command::new("sleep").arg("30").spawn().unwrap();
        mgr.child = Some(child);

        assert!(mgr.check_startup_child_exit().is_none());
        assert_eq!(mgr.status(), ServerStatus::Starting);
        assert!(mgr.child.is_some(), "live child must not be cleared");

        // Cleanup.
        if let Some(ref mut c) = mgr.child {
            let _ = c.kill();
            let _ = c.wait();
        }
        mgr.child = None;
    }

    #[cfg(unix)]
    #[test]
    fn check_startup_child_exit_noop_when_not_starting() {
        let mut mgr = ServerManager::new();
        // Status is Stopped (default) — even a dead child must not flip it.
        let mut child = Command::new("sh").args(["-c", "exit 1"]).spawn().unwrap();
        child.wait().unwrap();
        mgr.child = Some(child);

        assert!(mgr.check_startup_child_exit().is_none());
        assert_eq!(mgr.status(), ServerStatus::Stopped);
    }

    #[cfg(unix)]
    #[test]
    fn check_startup_child_exit_flags_dead_child_when_running() {
        // A foreign 200 can flip status to Running before the child finishes
        // dying (pre-mortem masking) — the dead child must still be surfaced
        // while the startup monitor is watching.
        let mut mgr = ServerManager::new();
        mgr.config.port = 9912;
        *lock_or_recover(&mgr.status) = ServerStatus::Running;

        let mut child = Command::new("sh").args(["-c", "exit 1"]).spawn().unwrap();
        child.wait().unwrap();
        mgr.child = Some(child);

        let msg = mgr
            .check_startup_child_exit()
            .expect("dead child during Running must surface an error");
        assert!(msg.contains("exit code 1"), "got: {}", msg);
        assert!(matches!(mgr.status(), ServerStatus::Error(_)));
        assert!(mgr.child.is_none(), "child handle must be cleared");
    }

    #[test]
    fn check_startup_child_exit_noop_without_child() {
        let mut mgr = ServerManager::new();
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        assert!(mgr.check_startup_child_exit().is_none());
        assert_eq!(mgr.status(), ServerStatus::Starting);
    }

    // -- a server dead during startup has its own tunnel reaped (#8897) --------

    #[cfg(unix)]
    #[test]
    fn a_server_dead_during_startup_reaps_its_own_tunnel_for_the_port_and_its_pid() {
        let dir = tempfile::TempDir::new().unwrap();
        let (mut mgr, path) = manager_recording_in(dir.path());
        let mut child = Command::new("sh").args(["-c", "exit 1"]).spawn().unwrap();
        child.wait().unwrap();
        let pid = child.id();
        owned_server::record_pid(&path, pid).unwrap();
        mgr.child = Some(child);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        let port = mgr.config.port;

        let mut seen = Vec::new();
        let msg = mgr.check_startup_child_exit_with(|p, server, _| {
            // The record is gone by the time the reap runs.
            seen.push((p, server, owned_server::read_pid(&path)));
        });
        assert!(msg.is_some(), "the dead server must still surface an error");
        assert_eq!(seen, vec![(port, pid, None)]);
        assert!(mgr.child.is_none());
    }

    #[test]
    fn no_startup_reap_without_a_child() {
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        let mut called = false;
        assert!(mgr.check_startup_child_exit_with(|_, _, _| called = true).is_none());
        assert!(!called);
    }

    #[cfg(unix)]
    #[test]
    fn no_startup_reap_while_the_server_is_alive() {
        let mut mgr = manager_on(8765);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;
        mgr.child = Some(Command::new("sleep").arg("30").spawn().unwrap());
        let mut called = false;
        assert!(mgr.check_startup_child_exit_with(|_, _, _| called = true).is_none());
        assert!(!called);
        mgr.kill_child();
    }

    #[cfg(unix)]
    #[test]
    fn no_startup_reap_once_the_status_is_settled() {
        // Holds a child, so dropping it runs stop()'s real by-port reap: not on 8765.
        let mut mgr = manager_on(free_port());
        let mut child = Command::new("sh").args(["-c", "exit 1"]).spawn().unwrap();
        child.wait().unwrap();
        mgr.child = Some(child);
        let mut called = false;
        assert!(mgr.check_startup_child_exit_with(|_, _, _| called = true).is_none());
        assert!(!called, "a Stopped manager is not watching a startup");
    }

    /// End to end on real processes: the server backgrounds a fake cloudflared
    /// (which stays in the app's process group, as a real one does) and dies;
    /// the startup check reaps that tunnel and leaves a same-port tunnel in
    /// another group alone.
    #[cfg(unix)]
    #[test]
    fn a_real_server_dead_during_startup_has_its_own_tunnel_reaped_and_no_other() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::CommandExt;
        struct KillPid(Option<i32>);
        impl Drop for KillPid {
            fn drop(&mut self) {
                if let Some(pid) = self.0 {
                    // SAFETY: a pid this test started, killed only on failure.
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
        }

        let dir = tempfile::TempDir::new().unwrap();
        let (mut mgr, _path) = manager_recording_in(dir.path());
        let port = mgr.config.port;
        let url = format!("http://localhost:{}", port);
        let bin = dir.path().join("cloudflared");
        // Touches $CHROXY_TEST_TUNNEL_READY (when set) once it has exec'd, so `ps`
        // shows its command.
        std::fs::write(
            &bin,
            "#!/bin/sh\n[ -n \"$CHROXY_TEST_TUNNEL_READY\" ] && : > \"$CHROXY_TEST_TUNNEL_READY\"\ntrap 'exit 0' TERM\nwhile :; do sleep 1; done\n",
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let foreign = Command::new(&bin)
            .args(["tunnel", "--url", &url])
            .process_group(0)
            .spawn()
            .unwrap();
        let mut foreign = KillOnDrop(vec![foreign]);

        // The server records its tunnel's pid, waits until it has exec'd (a
        // fixed sleep can lose that race on a loaded runner), then dies.
        let tunnel_pid_file = dir.path().join("tunnel.pid");
        let ready = dir.path().join("tunnel.ready");
        let server = Command::new("sh")
            .args([
                "-c",
                "\"$0\" tunnel --url \"$1\" & echo $! > \"$2\"; while [ ! -e \"$CHROXY_TEST_TUNNEL_READY\" ]; do sleep 0.05; done; exit 1",
            ])
            .arg(&bin)
            .arg(&url)
            .arg(&tunnel_pid_file)
            .env("CHROXY_TEST_TUNNEL_READY", &ready)
            .spawn()
            .unwrap();
        mgr.child = Some(server);
        *lock_or_recover(&mgr.status) = ServerStatus::Starting;

        let start = Instant::now();
        // The real wrapper does nothing in test builds; inject the real own-group
        // core with a live `ps` cut to the pids this test spawned: the foreign
        // fake, and the server's tunnel once its pid file is written.
        let foreign_pid = foreign.0[0].id();
        let tunnel_file = tunnel_pid_file.clone();
        let reap = move |port: u16, _server: u32, log: &Arc<Mutex<VecDeque<String>>>| {
            // SAFETY: getpgrp has no preconditions.
            let own_pgid = unsafe { libc::getpgrp() } as u32;
            ServerManager::reap_own_cloudflared_in_group_with(port, own_pgid, log, &|| {
                let mut owned = vec![foreign_pid];
                if let Some(pid) = std::fs::read_to_string(&tunnel_file).ok().and_then(|t| t.trim().parse().ok()) {
                    owned.push(pid);
                }
                ps_of_owned(&owned)
            });
        };
        while mgr.check_startup_child_exit_with(&reap).is_none() {
            assert!(start.elapsed() < Duration::from_secs(10), "the server never exited");
            thread::sleep(Duration::from_millis(20));
        }
        let tunnel_pid: i32 = std::fs::read_to_string(&tunnel_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut tunnel = KillPid(Some(tunnel_pid));

        // The orphan is reparented to init. It is gone once `ps` no longer lists
        // it (exit 1), or lists it as a zombie that init has not collected yet.
        // Any other exit is a failed probe, never "gone", and the probe must see
        // the live foreign tunnel, or "not reaped" could not be observed at all.
        let alive = |pid: u32| {
            let out = Command::new("ps")
                .args(["-o", "stat=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            match out.status.code() {
                Some(0) => !String::from_utf8_lossy(&out.stdout).trim_start().starts_with('Z'),
                Some(1) => false,
                other => panic!(
                    "ps -o stat= -p {} failed ({:?}): {}",
                    pid,
                    other,
                    String::from_utf8_lossy(&out.stderr)
                ),
            }
        };
        assert!(alive(foreign.0[0].id()), "the probe cannot see a live tunnel");
        let tunnel_alive = || alive(tunnel_pid as u32);
        let start = Instant::now();
        while tunnel_alive() && start.elapsed() < Duration::from_secs(5) {
            thread::sleep(Duration::from_millis(50));
        }
        assert!(!tunnel_alive(), "the server's own cloudflared was not reaped");
        tunnel.0 = None;
        assert!(
            !wait_exit(&mut foreign.0[0], 1),
            "a tunnel the server did not start was reaped"
        );
    }

    #[test]
    fn reset_restart_count_clears_to_zero() {
        let mgr = ServerManager::new();
        mgr.restart_count.store(2, Ordering::Relaxed);
        assert_eq!(mgr.restart_count(), 2);

        mgr.reset_restart_count();
        assert_eq!(mgr.restart_count(), 0);
    }

    #[test]
    fn set_node_path_stores_existing_path() {
        let mut mgr = ServerManager::new();
        assert!(mgr.node_path.is_none());

        // A directory that genuinely exists on every platform. The previous
        // hardcoded "/usr" does not exist on Windows, so set_node_path's
        // `.exists()` filter dropped it and this test failed on a Windows runner.
        let existing = std::env::temp_dir();
        // A non-UTF-8 temp dir (rare, mainly Windows) can't be passed through
        // set_node_path's &str API — skip rather than panic; the UTF-8 contract
        // is unchanged (#6659 review).
        if let Some(existing_str) = existing.to_str() {
            mgr.set_node_path(Some(existing_str));
            assert_eq!(mgr.node_path, Some(PathBuf::from(existing_str)));
        }
    }

    #[test]
    fn set_node_path_none_clears_path() {
        let mut mgr = ServerManager::new();
        mgr.set_node_path(Some("/usr"));
        mgr.set_node_path(None);
        assert!(mgr.node_path.is_none());
    }

    #[test]
    fn set_node_path_empty_string_treated_as_none() {
        let mut mgr = ServerManager::new();
        mgr.set_node_path(Some(""));
        assert!(mgr.node_path.is_none());
    }

    #[test]
    fn set_node_path_whitespace_treated_as_none() {
        let mut mgr = ServerManager::new();
        mgr.set_node_path(Some("   "));
        assert!(mgr.node_path.is_none());
    }

    #[test]
    fn set_node_path_nonexistent_path_stays_custom() {
        let mut mgr = ServerManager::new();
        mgr.set_node_path(Some("/this/path/does/not/exist/node"));
        assert_eq!(mgr.node_path, Some("/this/path/does/not/exist/node".into()));
        assert!(mgr.node_path_is_custom);
    }

    // -- cloudflared_pids_to_kill: pure filter (#2835) --

    #[test]
    fn cloudflared_filter_matches_localhost_port() {
        let procs = vec![(
            123u32,
            "cloudflared tunnel --url http://localhost:8765".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![123]);
    }

    #[test]
    fn cloudflared_filter_matches_127_0_0_1_port() {
        let procs = vec![(
            456u32,
            "cloudflared tunnel --url http://127.0.0.1:8765 --no-autoupdate".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![456]);
    }

    #[test]
    fn cloudflared_filter_matches_full_path_binary() {
        // macOS GUI apps may run /opt/homebrew/bin/cloudflared with full path
        let procs = vec![(
            789u32,
            "/opt/homebrew/bin/cloudflared tunnel --url http://localhost:8765".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![789]);
    }

    #[test]
    fn cloudflared_filter_rejects_wrong_port() {
        let procs = vec![(
            111u32,
            "cloudflared tunnel --url http://localhost:9999".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert!(pids.is_empty());
    }

    #[test]
    fn cloudflared_filter_rejects_non_cloudflared_process() {
        let procs = vec![
            (222u32, "node server.js http://localhost:8765".to_string()),
            (223u32, "ssh -R 8765:localhost:8765 user@host".to_string()),
        ];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert!(pids.is_empty());
    }

    #[test]
    fn cloudflared_filter_rejects_cloudflared_on_different_port() {
        // Another Chroxy instance on port 9000 must NOT be killed when we clean up port 8765.
        let procs = vec![(
            333u32,
            "cloudflared tunnel --url http://localhost:9000".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert!(pids.is_empty());
    }

    #[test]
    fn cloudflared_filter_allows_substring_port_discrimination() {
        // Port 876 must not match 8765, even though "876" is a substring of "8765".
        let procs = vec![(
            444u32,
            "cloudflared tunnel --url http://localhost:876".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert!(pids.is_empty());
    }

    #[test]
    fn cloudflared_filter_picks_only_matching_from_mixed() {
        let procs = vec![
            (
                1u32,
                "cloudflared tunnel --url http://localhost:8765".to_string(),
            ),
            (
                2u32,
                "cloudflared tunnel --url http://localhost:9000".to_string(),
            ),
            (3u32, "node cli.js start".to_string()),
            (
                4u32,
                "cloudflared tunnel --url http://127.0.0.1:8765 --no-autoupdate".to_string(),
            ),
        ];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![1, 4]);
    }

    #[test]
    fn cloudflared_filter_empty_input_returns_empty() {
        let procs: Vec<(u32, String)> = vec![];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert!(pids.is_empty());
    }

    #[test]
    fn cloudflared_filter_handles_tcp_scheme() {
        // cloudflared also supports tcp:// and tls:// URLs; don't false-match these for an http port.
        let procs = vec![(
            555u32,
            "cloudflared tunnel --url tcp://localhost:8765".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert!(pids.is_empty());
    }

    // -- Windows-style binary detection (#2845 review follow-up) --

    #[test]
    fn cloudflared_filter_matches_windows_exe() {
        // Windows command lines commonly include .exe and backslash paths.
        let procs = vec![(
            666u32,
            r"C:\Program Files\cloudflared\cloudflared.exe tunnel --url http://localhost:8765"
                .to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![666]);
    }

    #[test]
    fn cloudflared_filter_matches_quoted_windows_path() {
        // Processes spawned via shell often have the exe path quoted.
        let procs = vec![(
            777u32,
            r#""C:\Program Files\cloudflared\cloudflared.exe" tunnel --url http://localhost:8765"#
                .to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![777]);
    }

    #[test]
    fn cloudflared_filter_is_case_insensitive_for_binary() {
        // Some Windows setups preserve case differently (CLOUDFLARED.EXE / Cloudflared.exe).
        let procs = vec![(
            888u32,
            r"C:\tools\CLOUDFLARED.EXE tunnel --url http://localhost:8765".to_string(),
        )];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![888]);
    }

    #[test]
    fn cloudflared_filter_rejects_non_cloudflared_exe() {
        // e.g. "someapp.exe --url http://localhost:8765" must NOT match just because of the URL.
        let procs = vec![(999u32, "someapp.exe --url http://localhost:8765".to_string())];
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert!(pids.is_empty());
    }

    #[test]
    fn cloudflared_filter_tolerates_non_ascii_command_lines() {
        // Regression: the .exe suffix check previously sliced `base` as a
        // &str at byte offset `len - 4`, which panics when that offset
        // lands inside a multi-byte UTF-8 codepoint. Any process with
        // non-ASCII glyphs in its command (common on localized systems,
        // or bash wrappers using Unicode math symbols like ×) would
        // crash startup before the real Chroxy server was spawned.
        let procs = vec![
            (10u32, "bash -c 'echo t=2×5s'".to_string()),
            (11u32, "python3 résumé.py".to_string()),
            (12u32, "/usr/bin/日本語-app --foo".to_string()),
            (13u32, "cloudflared tunnel --url http://localhost:8765".to_string()),
        ];
        // Must not panic and must still find the real cloudflared process.
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![13]);
    }

    // -- Windows process enumeration parsers (#2850) --

    #[test]
    fn parse_wmic_csv_extracts_pid_and_command() {
        // wmic /format:csv emits "Node,CommandLine,ProcessId" header.
        let stdout = "Node,CommandLine,ProcessId\r\n\
            MYHOST,\"C:\\cloudflared\\cloudflared.exe tunnel --url http://localhost:8765\",4242\r\n\
            MYHOST,notepad.exe,1234\r\n";
        let procs = parse_wmic_csv(stdout);
        assert_eq!(procs.len(), 2);
        assert_eq!(procs[0].0, 4242);
        assert!(procs[0].1.contains("cloudflared.exe"));
        assert!(procs[0].1.contains("http://localhost:8765"));
        assert_eq!(procs[1].0, 1234);
    }

    #[test]
    fn parse_wmic_csv_skips_malformed_lines() {
        let stdout = "Node,CommandLine,ProcessId\r\n\
            garbage-no-commas\r\n\
            MYHOST,cmd.exe,not-a-number\r\n\
            MYHOST,cmd.exe,777\r\n";
        let procs = parse_wmic_csv(stdout);
        assert_eq!(procs.len(), 1);
        assert_eq!(procs[0].0, 777);
    }

    #[test]
    fn parse_powershell_json_single_object() {
        // PowerShell ConvertTo-Json emits an object (not array) when there's
        // exactly one result.
        let stdout = r#"{"ProcessId":4242,"CommandLine":"C:\\cloudflared\\cloudflared.exe tunnel --url http://localhost:8765"}"#;
        let procs = parse_powershell_json(stdout);
        assert_eq!(procs.len(), 1);
        assert_eq!(procs[0].0, 4242);
        assert!(procs[0].1.contains("cloudflared.exe"));
        assert!(procs[0].1.contains("http://localhost:8765"));
    }

    #[test]
    fn parse_powershell_json_array() {
        let stdout = r#"[
            {"ProcessId":4242,"CommandLine":"C:\\cloudflared\\cloudflared.exe tunnel --url http://localhost:8765"},
            {"ProcessId":1234,"CommandLine":"notepad.exe"},
            {"ProcessId":5678,"CommandLine":"C:\\Windows\\System32\\svchost.exe -k netsvcs"}
        ]"#;
        let procs = parse_powershell_json(stdout);
        assert_eq!(procs.len(), 3);
        assert_eq!(procs[0].0, 4242);
        assert_eq!(procs[1].0, 1234);
        assert_eq!(procs[2].0, 5678);
    }

    #[test]
    fn parse_powershell_json_skips_null_commandline() {
        // Kernel/system processes often have null CommandLine — those can
        // never match the cloudflared filter, so skipping is fine.
        let stdout = r#"[
            {"ProcessId":4,"CommandLine":null},
            {"ProcessId":4242,"CommandLine":"cloudflared tunnel --url http://localhost:8765"}
        ]"#;
        let procs = parse_powershell_json(stdout);
        assert_eq!(procs.len(), 1);
        assert_eq!(procs[0].0, 4242);
    }

    #[test]
    fn parse_powershell_json_empty_input() {
        assert!(parse_powershell_json("").is_empty());
        assert!(parse_powershell_json("   \n  ").is_empty());
    }

    #[test]
    fn parse_powershell_json_malformed() {
        // Garbage input must not panic — returns empty.
        assert!(parse_powershell_json("not json at all").is_empty());
        assert!(parse_powershell_json("{\"ProcessId\":").is_empty());
    }

    // -- stderr_snippet: enumeration-failure diagnostic helper (#2868) --

    #[test]
    fn stderr_snippet_returns_placeholder_for_empty() {
        assert_eq!(ServerManager::stderr_snippet(b""), "<no stderr>");
        assert_eq!(ServerManager::stderr_snippet(b"   \n\n  "), "<no stderr>");
    }

    #[test]
    fn stderr_snippet_collapses_multiline() {
        let stderr = b"line one\nline two\r\nline three";
        let snip = ServerManager::stderr_snippet(stderr);
        assert_eq!(snip, "line one | line two | line three");
    }

    #[test]
    fn stderr_snippet_trims_whitespace() {
        let stderr = b"   hello world   \n";
        let snip = ServerManager::stderr_snippet(stderr);
        assert_eq!(snip, "hello world");
    }

    #[test]
    fn stderr_snippet_truncates_long_output() {
        // 300-char stderr should be truncated to 200 chars + ellipsis.
        let stderr = vec![b'x'; 300];
        let snip = ServerManager::stderr_snippet(&stderr);
        assert!(snip.ends_with("..."));
        // 200 chars + "..." = 203 chars total
        assert_eq!(snip.chars().count(), 203);
    }

    #[test]
    fn stderr_snippet_preserves_short_single_line() {
        let stderr = b"wmic: command not found";
        let snip = ServerManager::stderr_snippet(stderr);
        assert_eq!(snip, "wmic: command not found");
    }

    #[test]
    fn stderr_snippet_handles_invalid_utf8() {
        // Must not panic on non-UTF-8 bytes — String::from_utf8_lossy
        // replaces invalid sequences with U+FFFD.
        let stderr = &[0xff, 0xfe, b'h', b'i'];
        let snip = ServerManager::stderr_snippet(stderr);
        assert!(snip.contains("hi"));
    }

    // -- kill_orphan_cloudflared: enumeration-failure logging (#2868, #2887) --

    #[cfg(unix)]
    #[test]
    fn kill_orphan_cloudflared_logs_when_ps_spawn_fails() {
        // Drives the `_with` core with a failing runner, so no real `ps` runs and
        // nothing real can be signalled. Deterministic failure-path coverage of
        // the enumeration itself lives in the `enumerate_unix_processes_*` tests.
        let mgr = ServerManager::new();
        ServerManager::kill_orphan_cloudflared_with(1, &mgr.log_buffer, &|| {
            Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no ps"))
        });
        assert!(lock_or_recover(&mgr.log_buffer).iter().any(|l| l.contains("ps")));
    }

    // -- enumerate_unix_processes_with_runner: deterministic unix
    //    failure-path coverage via injected command factory (#2887) --

    /// Build a synthetic non-success `Output`. Uses
    /// `ExitStatus::from_raw` with a non-zero code so `.success()` is
    /// false across both unix (raw wait status) and windows (raw
    /// exit code) targets.
    fn fake_failed_output(stderr: &[u8]) -> std::process::Output {
        #[cfg(unix)]
        let status = {
            use std::os::unix::process::ExitStatusExt;
            // Encode exit code 2 in the high byte of wait(2) status.
            std::process::ExitStatus::from_raw(2 << 8)
        };
        #[cfg(windows)]
        let status = {
            use std::os::windows::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(2)
        };
        std::process::Output {
            status,
            stdout: Vec::new(),
            stderr: stderr.to_vec(),
        }
    }

    fn fake_ok_output(stdout: &[u8]) -> std::process::Output {
        #[cfg(unix)]
        let status = {
            use std::os::unix::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(0)
        };
        #[cfg(windows)]
        let status = {
            use std::os::windows::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(0)
        };
        std::process::Output {
            status,
            stdout: stdout.to_vec(),
            stderr: Vec::new(),
        }
    }

    fn log_buffer_contains(
        buf: &Arc<Mutex<VecDeque<String>>>,
        needle: &str,
    ) -> bool {
        lock_or_recover(buf).iter().any(|line| line.contains(needle))
    }

    #[test]
    fn enumerate_unix_processes_logs_and_returns_empty_on_spawn_err() {
        let mgr = ServerManager::new();
        let procs = ServerManager::enumerate_unix_processes_with_runner(
            9876,
            &mgr.log_buffer,
            &|| Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no ps here")),
        );
        assert!(procs.is_empty());
        assert!(
            log_buffer_contains(&mgr.log_buffer, "[cloudflared-cleanup] ps spawn failed: "),
            "expected ps-spawn-failed log line, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "no ps here"),
            "expected io::Error message in log, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "port 9876"),
            "expected port in log line, got: {:?}",
            mgr.get_logs()
        );
    }

    #[test]
    fn enumerate_unix_processes_logs_and_returns_empty_on_non_zero_exit() {
        let mgr = ServerManager::new();
        let procs = ServerManager::enumerate_unix_processes_with_runner(
            4242,
            &mgr.log_buffer,
            &|| Ok(fake_failed_output(b"ps: permission denied")),
        );
        assert!(procs.is_empty());
        assert!(
            log_buffer_contains(&mgr.log_buffer, "[cloudflared-cleanup] ps exited "),
            "expected ps-exited log prefix, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "ps: permission denied"),
            "expected stderr snippet in log, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "port 4242"),
            "expected port in log line, got: {:?}",
            mgr.get_logs()
        );
    }

    #[test]
    fn enumerate_unix_processes_returns_parsed_pairs_on_success() {
        let mgr = ServerManager::new();
        let stdout = b"  1234 /usr/bin/cloudflared tunnel --url http://localhost:8765\n  5678 /bin/bash\n";
        let procs = ServerManager::enumerate_unix_processes_with_runner(
            8765,
            &mgr.log_buffer,
            &|| Ok(fake_ok_output(stdout)),
        );
        assert_eq!(procs.len(), 2);
        assert_eq!(procs[0].0, 1234);
        assert!(procs[0].1.contains("cloudflared"));
        assert!(
            lock_or_recover(&mgr.log_buffer).is_empty(),
            "success path must not emit any log lines"
        );
    }

    // -- enumerate_windows_processes_with_runners: deterministic
    //    windows failure-path coverage via injected command factories
    //    (#2887). All four paths run on dev macOS/Linux via cross-
    //    platform `cfg(any(windows, test))` gating. --

    #[test]
    fn enumerate_windows_processes_logs_wmic_spawn_err_then_falls_back() {
        let mgr = ServerManager::new();
        // wmic spawn fails, powershell returns empty JSON array.
        let procs = ServerManager::enumerate_windows_processes_with_runners(
            &mgr.log_buffer,
            &|| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "blocked by policy")),
            &|| Ok(fake_ok_output(b"[]")),
        );
        assert!(procs.is_empty());
        assert!(
            log_buffer_contains(&mgr.log_buffer, "[cloudflared-cleanup] wmic spawn failed "),
            "expected wmic-spawn-failed log prefix, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "blocked by policy"),
            "expected io::Error message in log, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "falling back to powershell"),
            "expected fallback notice in log, got: {:?}",
            mgr.get_logs()
        );
    }

    #[test]
    fn enumerate_windows_processes_logs_wmic_non_success_then_falls_back() {
        let mgr = ServerManager::new();
        let procs = ServerManager::enumerate_windows_processes_with_runners(
            &mgr.log_buffer,
            &|| Ok(fake_failed_output(b"wmic: access denied")),
            &|| Ok(fake_ok_output(b"[]")),
        );
        assert!(procs.is_empty());
        assert!(
            log_buffer_contains(&mgr.log_buffer, "[cloudflared-cleanup] wmic exited "),
            "expected wmic-exited log prefix, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "wmic: access denied"),
            "expected stderr snippet in log, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "falling back to powershell"),
            "expected fallback notice in log, got: {:?}",
            mgr.get_logs()
        );
    }

    #[test]
    fn enumerate_windows_processes_logs_powershell_spawn_err() {
        let mgr = ServerManager::new();
        let procs = ServerManager::enumerate_windows_processes_with_runners(
            &mgr.log_buffer,
            // wmic fails too so we actually reach the powershell fallback.
            &|| Ok(fake_failed_output(b"wmic broken")),
            &|| Err(std::io::Error::new(std::io::ErrorKind::NotFound, "powershell missing")),
        );
        assert!(procs.is_empty());
        assert!(
            log_buffer_contains(&mgr.log_buffer, "[cloudflared-cleanup] powershell spawn failed: "),
            "expected powershell-spawn-failed log prefix, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "powershell missing"),
            "expected io::Error message in log, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "cannot enumerate processes"),
            "expected terminal diagnostic, got: {:?}",
            mgr.get_logs()
        );
    }

    #[test]
    fn enumerate_windows_processes_logs_powershell_non_success() {
        let mgr = ServerManager::new();
        let procs = ServerManager::enumerate_windows_processes_with_runners(
            &mgr.log_buffer,
            &|| Ok(fake_failed_output(b"wmic exit 1")),
            &|| Ok(fake_failed_output(b"Get-CimInstance: The WMI provider returned an error")),
        );
        assert!(procs.is_empty());
        assert!(
            log_buffer_contains(&mgr.log_buffer, "[cloudflared-cleanup] powershell exited "),
            "expected powershell-exited log prefix, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "Get-CimInstance: The WMI provider returned an error"),
            "expected stderr snippet in log, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "cannot enumerate processes"),
            "expected terminal diagnostic, got: {:?}",
            mgr.get_logs()
        );
    }

    #[test]
    fn enumerate_windows_processes_wmic_success_skips_powershell() {
        let mgr = ServerManager::new();
        let wmic_stdout = b"Node,CommandLine,ProcessId\r\nWIN-HOST,cloudflared tunnel --url http://localhost:8765,4242\r\n";
        let powershell_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ps_flag = powershell_called.clone();
        let procs = ServerManager::enumerate_windows_processes_with_runners(
            &mgr.log_buffer,
            &|| Ok(fake_ok_output(wmic_stdout)),
            &|| {
                ps_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(fake_ok_output(b"[]"))
            },
        );
        assert!(!procs.is_empty(), "wmic success should yield parsed procs");
        assert_eq!(procs[0].0, 4242);
        assert!(
            !powershell_called.load(std::sync::atomic::Ordering::SeqCst),
            "powershell fallback must not run when wmic returns usable rows"
        );
        assert!(
            lock_or_recover(&mgr.log_buffer).is_empty(),
            "wmic-success path must not emit any log lines"
        );
    }

    #[test]
    fn enumerate_windows_processes_wmic_not_found_uses_distinct_log() {
        // ErrorKind::NotFound is special-cased to "wmic not present"
        // rather than "wmic spawn failed" so the diagnostic matches
        // the systemic case (Windows 11 22H2+ ships without wmic).
        let mgr = ServerManager::new();
        ServerManager::enumerate_windows_processes_with_runners(
            &mgr.log_buffer,
            &|| Err(std::io::Error::new(std::io::ErrorKind::NotFound, "wmic not on PATH")),
            &|| Ok(fake_ok_output(b"[]")),
        );
        assert!(
            log_buffer_contains(&mgr.log_buffer, "[cloudflared-cleanup] wmic not present "),
            "expected wmic-not-present log prefix, got: {:?}",
            mgr.get_logs()
        );
        assert!(
            !log_buffer_contains(&mgr.log_buffer, "wmic spawn failed"),
            "spawn-failed log must not appear for NotFound errors"
        );
    }

    #[test]
    fn parse_powershell_json_feeds_cloudflared_filter() {
        // End-to-end sanity check: PowerShell JSON → filter → expected pid.
        let stdout = r#"[
            {"ProcessId":4242,"CommandLine":"\"C:\\Program Files\\cloudflared\\cloudflared.exe\" tunnel --url http://localhost:8765"},
            {"ProcessId":1234,"CommandLine":"notepad.exe"},
            {"ProcessId":9999,"CommandLine":"cloudflared tunnel --url http://localhost:9999"}
        ]"#;
        let procs = parse_powershell_json(stdout);
        let pids = cloudflared_pids_to_kill(&procs, 8765);
        assert_eq!(pids, vec![4242]);
    }
}
