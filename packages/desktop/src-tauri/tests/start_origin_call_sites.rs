//! Pins which `StartOrigin` each start call site passes (#8393).
//!
//! `StartOrigin` is a required argument of `ServerManager::start`, `restart` and
//! `try_auto_restart`, so a call site that forgets it does not compile. What the
//! compiler cannot check is that a site passes the RIGHT one:
//!
//! - every path a user can click (tray, app menu Shell submenu, the loading page
//!   and the dashboard through the `start_server` / `restart_server` commands)
//!   must start as `User`, which never stops a port holder;
//! - the launch-time auto-start and the crash auto-restart are the only `Launch`
//!   starts, and `Launch` itself stops nothing it cannot prove it started (#8388).
//!
//! The sites live in Tauri glue that a unit test cannot run, so this scrapes the
//! source, deliberately lo-fi in the style of `command_drift.rs`. Every assertion
//! collapses to a boolean before it is made: a failing `assert!(x.contains(..))`
//! on a multi-KB source slice would otherwise carry the whole slice as its error.

use std::fs;
use std::path::PathBuf;

fn read(rel: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(rel);
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {}", path.display(), e))
}

/// Collapse all whitespace runs so formatting changes do not move a match.
fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The body of the top-level `fn <name>(`: from its header to the first `}` in
/// column 0. Panics if the function is gone, so a rename cannot silently turn a
/// pin into a no-op.
fn fn_body(src: &str, name: &str) -> String {
    let header = format!("\nfn {}(", name);
    let start = src
        .find(&header)
        .unwrap_or_else(|| panic!("top-level fn {} not found in lib.rs", name));
    let rest = &src[start + 1..];
    let end = rest.find("\n}\n").unwrap_or_else(|| panic!("fn {} has no closing brace", name));
    squash(&rest[..end])
}

fn method_body(src: &str, name: &str) -> String {
    let header = format!("fn {}(", name);
    let start = src.find(&header).expect("method header");
    let rest = &src[start..];
    let end = rest.find("\n    }\n").expect("method closing brace");
    squash(&rest[..end])
}

/// Scope adapter checks to the production implementation, excluding the trait
/// declarations and the injected test host in server.rs.
fn app_monitor(src: &str) -> String {
    let start = pos(src, "impl OwnedServerMonitor for AppServerMonitor<'_> {");
    let rest = &src[start..];
    let end = rest.find("\n}\n").expect("AppServerMonitor closing brace");
    squash(&rest[..end])
}

/// The top-level, whitespace-squashed arguments of the call that `src` starts at.
fn call_args(src: &str) -> Vec<String> {
    let call = balanced_call(src);
    let open = call.find('(').expect("a call");
    let inner = &call[open + 1..call.len() - 1];
    let (mut depth, mut cur, mut out) = (0i32, String::new(), Vec::new());
    for c in inner.chars() {
        match c {
            '(' | '{' | '[' => depth += 1,
            ')' | '}' | ']' => depth -= 1,
            ',' if depth == 0 => {
                out.push(squash(&cur));
                cur.clear();
                continue;
            }
            _ => {}
        }
        cur.push(c);
    }
    if !cur.trim().is_empty() {
        out.push(squash(&cur));
    }
    out
}

/// `src` starts at a call's name; returns it through its matching `)`.
fn balanced_call(src: &str) -> String {
    let mut depth = 0usize;
    for (i, c) in src.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return src[..=i].to_string();
                }
            }
            _ => {}
        }
    }
    panic!("unclosed call");
}

#[test]
fn every_user_entry_point_starts_as_user() {
    let lib = read("src/lib.rs");

    let checked = fn_body(&lib, "handle_start_checked_with");
    assert!(checked.contains("handle_start(&app, StartOrigin::User)"), "handle_start_checked must start as User");
    assert!(!checked.contains("StartOrigin::Launch"), "handle_start_checked must never start as Launch");

    let restart = fn_body(&lib, "restart_own_server");
    assert!(restart.contains("m.restart(StartOrigin::User)"), "restart_own_server must restart as User");
    assert!(!restart.contains("StartOrigin::Launch"), "restart_own_server must never restart as Launch");
}

#[test]
fn every_refused_user_start_ends_the_older_supervision() {
    let lib = read("src/lib.rs");
    for name in ["handle_start_checked_with", "handle_restart", "await_installed_service"] {
        assert!(fn_body(&lib, name).contains("refused_start_ends_supervision("), "{name} must end older supervision when it refuses");
    }
    assert!(fn_body(&lib, "handle_stop").contains("window::begin_attempt(); mgr.stop();"), "Stop must make an older Connect stale");
}

#[test]
fn the_startup_timeout_uses_its_last_look() {
    // A second look could consume a real exit and then report only the timeout.
    let body = fn_body(&read("src/lib.rs"), "monitor_startup_with");
    assert!(body.matches("has_live_child()").count() == 1, "one look per second, and the timeout uses the last one");
}

#[test]
fn a_spawned_server_records_its_start_time() {
    let server = squash(&read("src/server.rs"));
    assert!(server.contains("self.child = Some(child); self.child_started = Some(Instant::now());"), "the port-conflict rule needs the real start time");
}

#[test]
fn every_clickable_surface_goes_through_the_user_start_and_restart() {
    let lib = squash(&read("src/lib.rs"));
    for (what, needle) in [
        ("start_server command (loading page, dashboard)", "adopt_allowed = caller_may_hand_off(&webview_page(&webview)); handle_start_checked_with(&app, adopt_allowed); }"),
        ("restart_server command (loading page, dashboard)", "fn restart_server(app: tauri::AppHandle) { handle_restart(&app); }"),
        ("tray Start", "\"start\" => handle_start_checked(app),"),
        ("tray Restart", "\"restart\" => handle_restart(app),"),
        ("Shell menu Start", "\"shell-start\" => { handle_start_checked(app); return; }"),
        ("Shell menu Restart", "\"shell-restart\" => { handle_restart(app); return; }"),
    ] {
        assert!(lib.contains(needle), "{} must call the user-origin handler", what);
    }
}

#[test]
fn every_handle_start_call_names_its_origin_and_only_launch_and_the_user_path_exist() {
    let lib = read("src/lib.rs");
    let mut origins = Vec::new();
    for (i, _) in lib.match_indices("handle_start(") {
        if lib[..i].ends_with("fn ") {
            continue;
        }
        origins.push(squash(&balanced_call(&lib[i..])));
    }
    let named: Vec<&String> = origins.iter().filter(|a| a.contains("StartOrigin::")).collect();
    assert!(named.len() == origins.len(), "a handle_start call does not name its origin: {:?}", origins);
    assert!(
        origins.iter().any(|a| a == "handle_start(app.handle(), StartOrigin::Launch)"),
        "the launch-time auto-start must start as Launch"
    );
    assert!(
        origins.iter().any(|a| a == "handle_start(&app, StartOrigin::User)"),
        "the guarded user start must start as User"
    );
    // The launch-time auto-start has two spellings: inline, and on its own thread
    // when a chroxy service is installed, where the start may wait for the service
    // (#8890). Anything else is a new call site that has to be looked at.
    assert!(
        origins.iter().any(|a| a == "handle_start(&app_handle, StartOrigin::Launch)"),
        "the launch-time auto-start with a service installed must start as Launch"
    );
    assert!(origins.len() == 4, "an unexpected handle_start call site appeared: {:?}", origins);
    // Two User spellings: the guarded start, and the fallback of the service wait
    // (the service turned out to be gone, so the user's Start proceeds).
    assert!(
        origins.iter().filter(|a| a.contains("StartOrigin::User")).count() == 2,
        "exactly two handle_start calls may start as User: {:?}",
        origins
    );
}

#[test]
fn the_launch_time_auto_start_is_a_launch_start() {
    let lib = squash(&read("src/lib.rs"));
    let arm = &lib[lib.find("StartupAction::StartOwn => {").expect("the StartOwn arm")..];
    let arm = &arm[..arm.find("StartupAction::AdoptExternal").expect("the arm after StartOwn")];
    assert!(
        arm.contains("handle_start(app.handle(), StartOrigin::Launch)")
            && arm.contains("handle_start(&app_handle, StartOrigin::Launch)"),
        "auto-start on launch must start as Launch, on either spelling"
    );
    assert!(!arm.contains("StartOrigin::User"), "auto-start on launch must never start as User");
}

#[test]
fn the_crash_auto_restart_passes_launch_explicitly() {
    let lib = read("src/lib.rs");
    let body = fn_body(&lib, "monitor_owned_lifetime_with");
    assert!(
        body.contains("let outcome = host.restart(&mut mgr, selection);"),
        "the lifetime loop must use the checked restart adapter"
    );
    let adapter = app_monitor(&lib);
    assert!(
        adapter.contains("{ mgr.try_auto_restart_checked(selection) }"),
        "the app adapter must forward the checked selection to the manager"
    );
    let checked = method_body(&read("src/server.rs"), "try_auto_restart_checked");
    assert!(
        checked.contains("self.auto_restart_with(StartOrigin::Launch, selection, Self::start_server_process_with)"),
        "the checked crash restart must explicitly pass Launch, not inherit an origin"
    );
    assert!(!body.contains("StartOrigin::User"), "the supervisor loop must never restart as User");
    assert!(!checked.contains("StartOrigin::User"), "the checked restart must never restart as User");
}

#[test]
fn the_origin_is_not_remembered_on_the_manager() {
    let server = read("src/server.rs");
    assert!(!server.contains("fn set_origin"), "a setter would bring the sticky origin back");
    let decl = server.find("pub struct ServerManager {").expect("ServerManager");
    let body = &server[decl..decl + server[decl..].find("\n}\n").unwrap()];
    assert!(!body.contains("origin:"), "ServerManager must not carry an origin field");

    let lib = read("src/lib.rs");
    assert!(!lib.contains("set_origin"), "lib.rs must not set a remembered origin");
}

#[test]
fn user_start_and_restart_and_the_crash_restart_share_one_gate() {
    let lib = read("src/lib.rs");
    for name in ["handle_start_checked_with", "handle_restart"] {
        let body = fn_body(&lib, name);
        assert!(
            body.contains("run_exclusive( &START_RESTART_GATE,"),
            "{} must run under START_RESTART_GATE so a second Start/Restart cannot kill the first's child",
            name
        );
    }
    let supervisor = fn_body(&lib, "monitor_owned_lifetime_with");
    assert!(
        supervisor.contains("let Some(permit) = START_RESTART_GATE.try_acquire() else { continue; };"),
        "the crash auto-restart must take the same gate"
    );
    assert!(
        pos(&supervisor, "START_RESTART_GATE.try_acquire()") < pos(&supervisor, "host.probe(&mut probe)")
            && pos(&supervisor, "host.restart(&mut mgr, selection)") < pos(&supervisor, "drop(permit)"),
        "the gate must cover runtime validation through the actual restart"
    );
}

#[test]
fn the_check_updates_item_is_never_set_with_the_menu_items_lock_held() {
    let lib = read("src/lib.rs");
    let setter = fn_body(&lib, "set_check_updates_enabled");
    assert!(setter.contains("pick_then_act("), "set_check_updates_enabled must release the lock before the setter");
    assert!(!setter.contains("lock_or_recover"), "set_check_updates_enabled must not hold the lock itself");

    let check = fn_body(&lib, "handle_check_updates");
    assert!(
        check.contains("set_check_updates_enabled(&self.1, true)") && check.contains("set_check_updates_enabled(app, false)"),
        "both the disable and the ResetGuard re-enable go through the lock-releasing setter"
    );
    assert!(!check.contains("check_updates.set_enabled"), "a direct setter call in handle_check_updates could run under the lock");
}

/// Position of the first `needle` in `hay`, panicking if it is absent so a rename
/// cannot turn an ordering pin into a no-op.
fn pos(hay: &str, needle: &str) -> usize {
    hay.find(needle).unwrap_or_else(|| panic!("`{}` not found", needle))
}

#[test]
fn every_adopt_route_classifies_the_holder_through_a_challenge() {
    // `probe_port` (and `probe_port_with_token` under it) is the one place a holder
    // becomes an adoptable daemon: it sends a fresh challenge and checks the proof.
    // A route with its own `/health` request would adopt without that check.
    let lib = read("src/lib.rs");
    // `probe_external_health` delegates to `poll_for_daemon`, which owns the probe.
    let delegate = fn_body(&lib, "probe_external_health");
    assert!(delegate.contains("poll_for_daemon("), "the client-mode adopt must go through the shared poll");
    assert!(!delegate.contains("ureq"), "the client-mode adopt must not make its own request");
    let client_mode = fn_body(&lib, "poll_for_daemon");
    assert!(client_mode.contains("tray_state::probe_port("), "the client-mode adopt must challenge the daemon");
    assert!(!client_mode.contains("ureq"), "the client-mode adopt must not make its own request");

    let server = squash(&read("src/server.rs"));
    assert!(
        server.contains("fn probe(&self, port: u16) -> PortState { tray_state::probe_port("),
        "the automatic start must probe the holder with probe_port"
    );
    assert!(
        server.contains("self.start_health_poll_with( Arc::new(|port| tray_state::probe_port(port, Duration::from_secs(2))),"),
        "the spawned server's readiness must challenge the responder with probe_port"
    );
    assert!(
        server.contains("Arc::new(tray_state::chroxy_service_installed), );"),
        "the monitor must be given the real service detector, not a constant"
    );

    let tray = squash(&read("src/tray_state.rs"));
    assert!(
        tray.contains("pub fn probe_port(port: u16, timeout: Duration) -> PortState { probe_effective(port, timeout, &REAL_TOKEN_SOURCES, probe_port_outcome).0 }")
            && tray.contains("match probe_effective(port, timeout, &REAL_TOKEN_SOURCES, probe_port_outcome) {"),
        "probe_port and prove_daemon must both challenge through the real token sources"
    );
    assert!(
        tray.contains("let Some((state, proof_failed)) = probe(port, first.as_deref()) else {") && tray.contains("if proof_failed {"),
        "the fresh token is read only after a chroxy-shaped body's proof failed"
    );
    assert!(
        tray.contains("(Some(t), Some(n)) => health_proof::body_proves_daemon(body, t, port, n)"),
        "a chroxy-shaped body must be accepted only on a verified proof"
    );
}

#[test]
fn the_readiness_poll_never_treats_a_bare_200_as_running() {
    let server = read("src/server.rs");
    let start = pos(&server, "fn start_health_poll_with(");
    let end = start + server[start..].find("fn resolve_cli_js").expect("end of the poll");
    let poll = squash(&server[start..end]);
    assert!(!poll.contains("ureq::get"), "the readiness poll must not make its own request");
    assert!(!poll.contains("resp.status() == 200"), "a bare 200 must not set Running");
    // Every `Running` assignment in the poll sits in a `PortState::Chroxy` arm.
    let assignments = poll.matches("*s = ServerStatus::Running").count();
    let proven_arms = poll.matches("PortState::Chroxy(_) => {").count();
    assert!(assignments >= 1 && assignments == proven_arms, "each Running assignment must follow a proven probe");
    assert!(poll.contains("let observed = probe(port);") && poll.contains("match probe(port) {"), "both loops must probe");
}

#[test]
fn the_window_hands_over_only_through_the_handoff_steps() {
    let window = squash(&read("src/window.rs"));
    // The ready handoff is exactly `begin`, a pause, then `finish`, each with the prover.
    let start = pos(&window, "pub fn try_server_ready(");
    let body = &window[start..pos(&window, "pub fn emit_server_ready(")];
    let begin = pos(body, "handoff::begin(&prove_for_handoff, &sink, port)");
    let spawn = pos(body, "std::thread::spawn(");
    let finish = pos(body, "handoff::finish(&prove_for_handoff, &sink, port)");
    assert!(begin < spawn && spawn < finish, "begin, then the delayed finish");
    assert!(body.contains("return false;"), "a refused begin must not report success");
    // Settings go the same way.
    assert!(
        window.contains("handoff::open_settings(&prove_for_handoff, &AppSink(app.clone()), port)"),
        "settings must open through handoff::open_settings"
    );
    // The prover is the daemon challenge, nothing cached.
    let prover = &window[pos(&window, "fn prove_for_handoff(")..pos(&window, "fn refuse_handoff(")];
    assert!(prover.contains("crate::tray_state::prove_daemon(port, HANDOFF_TIMEOUT)"), "the prover must challenge the daemon");
    // Only the sink emits the token-bearing event and navigates: nowhere else in the module.
    let outside_sink = window.replace(&window[pos(&window, "impl handoff::Sink for AppSink {")..pos(&window, "pub fn try_server_ready(")], "");
    assert!(!outside_sink.contains("\"server_ready\""), "server_ready is emitted only by the sink");
    assert!(!outside_sink.contains("window.location.href"), "navigation happens only in the sink");
    assert!(!window.contains("inject_settings_button_handler"), "no page-side navigation with a credential");
    // A refusal goes through the tray's two-observation rule, not straight to Foreign.
    let refuse = &window[pos(&window, "fn refuse_handoff(")..pos(&window, "pub fn show_handoff_refusal(")];
    assert!(refuse.contains("crate::observe_port(app, crate::tray_state::PortState::Foreign(port))"), "refusal must report an observation");
    assert!(!refuse.contains("update_port_state"), "one refusal must not flip the tray");
}

#[test]
fn the_connect_request_is_preceded_by_a_challenge() {
    let qr = squash(&read("src/qrcode.rs"));
    let start = pos(&qr, "fn fetch_with(");
    let body = &qr[start..pos(&qr, "/// What a refused handoff reports")];
    assert!(pos(body, "prove(port)") < pos(body, "request_connection_info("), "challenge before the request");
    assert!(body.contains("request_connection_info(port, &token)"), "the request carries the token that proved");
    let public = &qr[pos(&qr, "pub fn fetch_daemon_connection_info(")..start];
    assert!(public.contains("crate::tray_state::prove_daemon(p, "), "the public fetch challenges the daemon");
    // The only caller of the request is the verifying fetch: the definition and
    // that one call are the only two mentions outside the tests.
    let code = &qr[..pos(&qr, "#[cfg(test)]")];
    assert_eq!(
        code.matches("request_connection_info(").count(),
        2,
        "request_connection_info must be reached only through fetch_with"
    );
}

#[test]
fn every_dashboard_qr_and_ipc_handoff_goes_through_the_verifying_functions() {
    let lib = read("src/lib.rs");
    // Open Dashboard hands over through emit_server_ready, which challenges.
    let dash = fn_body(&lib, "handle_dashboard");
    assert!(dash.contains("window::emit_server_ready("), "Open Dashboard must navigate through emit_server_ready");
    assert!(!dash.contains("dashboard_url(") && !dash.contains("api_token") && !dash.contains("load_config"), "Open Dashboard must not handle a token itself");
    // The QR path asks through the verifying request, or proves first.
    let qr = fn_body(&lib, "qr_for_reachable_daemon");
    assert!(qr.contains("qrcode::connection_info_for( external, port,"), "Show QR must go through connection_info_for");
    assert!(qr.contains("&qrcode::get_external_connection_info,"), "an external daemon is asked through the verifying request");
    assert!(!qr.contains("fetch_daemon_connection_info") && !qr.contains("ureq"), "no direct /connect request");
    assert!(
        qr.contains("tray_state::prove_daemon(p, std::time::Duration::from_secs(2))")
            && qr.contains("&|p| observe_port(app, PortState::Foreign(p))"),
        "the own server is challenged and a refused QR reports an observation"
    );
    // Adoption hands over through show_adopted_daemon -> emit_server_ready.
    let adopt = fn_body(&lib, "show_adopted_daemon");
    assert!(adopt.contains("window::emit_server_ready(app, port)"), "adoption must navigate through emit_server_ready");
    // The owned-server sink uses the same proof-before-announce / proof-before-
    // navigate steps, with epoch guards around delayed UI effects.
    let monitor = fn_body(&lib, "monitor_startup_with");
    assert!(fn_body(&lib, "monitor_startup").contains("monitor_startup_with(&AppServerMonitor { app, manager: app.state() }, context, epoch)"), "the app must use the tested startup loop");
    assert!(monitor.contains("host.emit(epoch, SupervisionEvent::Ready(port)); return StartupOutcome::Ready;")
        && app_monitor(&lib).contains("if let SupervisionEvent::Ready(port) = event { emit_supervised(self.app, epoch, |app| update_menu_state(app, MenuState::Running)); handoff_owned_server(self.app, port, epoch); return; }"),
        "a refused readiness handoff must keep the server under crash supervision");
    assert!(!monitor.contains("return window::emit_server_ready"), "one refusal must not end supervision");
    let handoff = fn_body(&lib, "handoff_owned_server");
    assert!(handoff.contains("let sink = OwnedServerSink { app, epoch };"), "readiness must use the epoch-guarded sink");
    assert!(handoff.contains("let prove = |port| tray_state::prove_daemon(port, std::time::Duration::from_secs(2));"), "the owned-server handoff must challenge the daemon");
    assert!(
        pos(&handoff, "handoff::begin(&prove, &sink, port)") < pos(&handoff, "std::thread::sleep(std::time::Duration::from_millis(800))")
            && pos(&handoff, "std::thread::sleep(std::time::Duration::from_millis(800))") < pos(&handoff, "handoff::finish(&prove, &sink, port)"),
        "owned readiness must prove before announcement and again before delayed navigation"
    );
    assert!(handoff.contains("for attempt in 0..HANDOFF_ATTEMPTS") && handoff.contains("std::thread::sleep(HANDOFF_RETRY_PAUSE)"), "readiness must retry refused proofs");
    assert!(handoff.contains("window::show_handoff_refusal(app, port)"), "exhausted readiness proofs must show a refusal");
    let sink_start = pos(&lib, "impl handoff::Sink for OwnedServerSink<'_> {");
    let sink = &lib[sink_start..pos(&lib, "\nfn handoff_owned_server(")];
    assert_eq!(sink.matches("emit_supervised(self.app, self.epoch,").count(), 3, "announce, navigate and refuse must all guard their effects");
    let effect = fn_body(&lib, "emit_supervised");
    assert!(effect.contains("app.run_on_main_thread(move || { supervision_effect("), "effects must recheck ownership at UI dispatch");
    // Token-returning IPC proves first (or is an app page).
    let ipc = squash(&lib);
    assert!(
        ipc.contains("let token = server_info_token( &page, port, &|p| tray_state::prove_daemon(p, std::time::Duration::from_secs(2)),"),
        "get_server_info must challenge the daemon for a page it did not serve"
    );
    assert!(
        ipc.contains(".map(|u| caller_page(&u)) .unwrap_or(CallerPage::Remote { host: None, port: None });"),
        "get_server_info must classify the page by its URL, treating an unreadable one as remote"
    );
    // No other module builds a token-bearing dashboard URL for navigation.
    for file in ["src/lib.rs", "src/server.rs", "src/qrcode.rs", "src/tray_state.rs"] {
        let src = read(file);
        let code = &src[..src.find("#[cfg(test)]").unwrap_or(src.len())];
        assert!(!code.contains("dashboard_url("), "{} must not build a dashboard URL", file);
    }
}

#[test]
fn adoption_shows_the_daemon_only_after_the_handoff_succeeds() {
    let lib = read("src/lib.rs");
    // Launch / crash-restart adoption.
    // Both spellings (plain and for a user attempt) share one body, whose `show` step
    // is the handoff.
    let adopt = fn_body(&lib, "adopt_external_daemon_with");
    let shown = pos(&adopt, "if show() {");
    assert!(
        fn_body(&lib, "adopt_external_daemon").contains("finish_external_daemon_adoption(app, port, || show_adopted_daemon(app, port))"),
        "the plain adopt must hand over through show_adopted_daemon"
    );
    assert!(pos(&adopt, "adopted(refusal)") > shown, "the tray and notice callback runs only after the handoff");
    let finish = fn_body(&lib, "finish_external_daemon_adoption");
    assert!(finish.contains("adopt_external_daemon_with(") && finish.contains("update_port_state(app, PortState::Chroxy(port))") && finish.contains("send_notification("), "the app must route adoption through the tested handoff and its tray/notice callback");
    // Client-mode adoption.
    let squashed = squash(&lib);
    assert!(
        squashed.contains("if probe_external_health(port) { show_adopted_daemon(&app_handle, port); }"),
        "client-mode adoption must challenge the daemon, then hand over through show_adopted_daemon"
    );
}

#[test]
fn the_settings_button_opens_settings_through_the_command_not_a_url() {
    // Since #9079 the gear opens App Settings; its "Dashboard Settings..." button is
    // what calls open_settings.
    let js = read("../dist/app-settings.js");
    assert!(js.contains("invoke('open_settings')"), "the dashboard settings button must call open_settings");
    for file in ["../dist/loading.js", "../dist/app-settings.js"] {
        let js = read(file);
        assert!(!js.contains("?token=") && !js.contains("dashboard?"), "{} must not build a dashboard URL", file);
    }
    let build = read("build.rs");
    assert!(build.contains("\"open_settings\""), "open_settings must be a declared command");
    assert!(read("capabilities/default.json").contains("allow-open-settings"), "open_settings must be permitted");
}

#[test]
fn the_two_token_reads_use_their_own_age_limits() {
    let config = squash(&read("src/config.rs"));
    assert!(config.contains("pub fn proof_token() -> Option<String> { read_token(TokenRead::Cached) }"));
    assert!(
        config.contains("pub fn fresh_token() -> Option<String> { read_token(TokenRead::Fresh) }"),
        "the retry's token read must bypass the long cache"
    );
}

#[test]
fn every_path_that_could_spawn_knows_whether_a_service_is_installed() {
    // #8890: the service flag reaches the decision on every route that can spawn.
    // A caller of the flag-less spelling would spawn into the service's restart gap.
    let lib = read("src/lib.rs");
    for name in ["handle_start_checked_with", "handle_restart"] {
        let body = fn_body(&lib, name);
        assert!(
            body.contains("run_guarded_user_start_with_service(") && body.contains("chroxy_service_installed()"),
            "{} must pass whether a service is installed",
            name
        );
        assert!(!body.contains("run_guarded_user_start("), "{} must not use the service-blind spelling", name);
        assert!(body.contains("await_installed_service("), "{} must wait for the service, not proceed", name);
    }
    let server = squash(&read("src/server.rs"));
    assert!(
        server.contains("tray_state::launch_start_decision_with_service(held,")
            && !server.contains("tray_state::launch_start_decision(held"),
        "the automatic start (launch and crash restart) must use the service-aware decision"
    );
    assert!(
        server.contains("LaunchDecision::AwaitService => {"),
        "the automatic start must handle AwaitService, not spawn"
    );
}

#[test]
fn the_service_wait_runs_before_any_lock_and_never_under_one() {
    // #8890: the ~30 s wait for an installed service must run with the
    // ServerManager mutex FREE (tray handlers lock it on the main thread).
    let lib = read("src/lib.rs");
    let body = fn_body(&lib, "handle_start");

    // Launch-time start: the wait precedes the first lock in the function.
    let wait = body.find("wait_for_service(").expect("the launch-time start must wait for a service");
    let first_lock = body.find("lock_or_recover(").expect("handle_start locks the manager");
    assert!(wait < first_lock, "the launch-time wait must come before any lock_or_recover");

    // The shared loop releases its snapshot lock before the match. Its crash-
    // acceptance lock has a separate block ending before backoff; the epoch
    // check after sleep uses only a temporary guard, released before the wait.
    let supervisor = fn_body(&lib, "monitor_owned_lifetime_with");
    assert!(supervisor.contains("let decision = mgr.restart_decision(); drop(mgr); match (status, decision)"), "the snapshot lock must end before the crash arm");
    assert!(supervisor.contains("mgr.release_for_service(); } mgr.has_live_child() }; host.emit("), "the crash-acceptance lock must end before backoff");
    let sleep = pos(&supervisor, "host.sleep(backoff);");
    let crash_wait = pos(&supervisor, "let service_wait = host.wait_service(service);");
    let between = &supervisor[sleep..crash_wait];
    assert!(between.contains("if !lock_or_recover(host.manager()).supervises(epoch) { return; }"), "after backoff the epoch check must use a temporary lock");
    assert_eq!(between.matches("lock_or_recover(").count(), 1, "no guard may be retained across the service wait");
    assert!(supervisor.contains("let service_wait = host.wait_service(service); let mut mgr = lock_or_recover(host.manager());"), "reacquire the manager only after the service wait");
    assert!(crash_wait < pos(&supervisor, "host.restart(&mut mgr, selection)"), "the crash-restart wait must precede restart");
    assert!(app_monitor(&lib).contains("{ wait_for_service(service) }"), "the adapter must delegate to the shared wait");

    // The wait is one implementation, shared with the user path.
    assert!(fn_body(&lib, "await_installed_service").contains("wait_for_service(tray_state::chroxy_service_detection())"));
    assert!(fn_body(&lib, "wait_for_service").contains("poll_for_daemon_within("));
    let within = fn_body(&lib, "poll_for_daemon_within");
    assert!(within.contains("poll_until_chroxy_within(") && within.contains("tray_state::probe_port_within(port, time)"), "the deadline poll must challenge through probe_port_within, bounded by the wait's time");
    // #8892: and that probe reads the app's real token sources through the bounded reader.
    let tray = squash(&read("src/tray_state.rs"));
    assert!(
        tray.contains("probe_within(port, time, &REAL_TOKEN_SOURCES, probe_port_outcome_within)")
            && tray.contains("let limit = time.left(); read_token_within(source, limit)")
            && tray.contains("probe_with_retry_within(port, || read(sources.first), read_fresh,")
            && tray.contains("let read_fresh = || match read(sources.fresh) {"),
        "the service-wait probe must read the real token sources, each bounded by the time left"
    );
}

#[test]
fn the_under_lock_backstop_probes_once_and_cannot_sleep() {
    let server = read("src/server.rs");
    let slice = |start: &str, end: &str| {
        let from = server.find(start).unwrap_or_else(|| panic!("{} not found", start));
        let rest = &server[from..];
        squash(&rest[..rest.find(end).unwrap_or_else(|| panic!("no end after {}", start))])
    };
    let prep = slice("fn prepare_port_validated(", "\n}\n");
    assert!(prep.contains("probe_service_daemon("), "the backstop must use the single-probe method");
    assert!(!prep.contains("await_service") && !prep.contains("sleep") && !prep.contains("poll_until_chroxy"), "the backstop must not wait");
    let real = slice("    fn probe_service_daemon(&self, port: u16) -> PortState {\n        tray_state", "\n    }\n");
    assert!(real.contains("tray_state::probe_port("), "the real probe challenges through probe_port");
    assert!(!real.contains("sleep") && !real.contains("poll_until_chroxy") && !real.contains("SERVICE_WAIT"), "the real probe must not wait");
}

const DETECTOR: &str = "tray_state::chroxy_service_installed()";
const DETECTION: &str = "tray_state::chroxy_service_detection()";

#[test]
fn the_detector_itself_is_what_reaches_every_decision() {
    // Spelling is not enough: `{ let _ = chroxy_service_installed(); false }` names
    // the detector and still passes a constant. The argument must BE the call.
    let lib = read("src/lib.rs");
    for name in ["handle_start_checked_with", "handle_restart"] {
        let body = lib[lib.find(&format!("\nfn {}(", name)).expect("fn")..].to_string();
        let at = body.find("run_guarded_user_start_with_service(").expect("the guarded start");
        let args = call_args(&body[at..]);
        assert_eq!(args.get(2).map(String::as_str), Some(DETECTOR), "{}: the service argument must be the detector's result: {:?}", name, args);
    }
    // Every wait for a service is given the detection itself, or the binding that
    // is exactly the detection.
    let mut checked = 0;
    for (i, _) in lib.match_indices("wait_for_service(") {
        if lib[..i].ends_with("fn ") {
            continue;
        }
        let args = call_args(&lib[i..]);
        let ok = args.len() == 1 && (args[0] == DETECTION || args[0] == "service");
        assert!(ok, "wait_for_service must be given the detection: {:?}", args);
        checked += 1;
    }
    assert_eq!(checked, 4, "expected the launch, crash adapter, restart and user paths");
    let adapter = app_monitor(&lib);
    assert!(adapter.contains("fn service(&self) -> tray_state::ServiceDetection { tray_state::chroxy_service_detection() }"), "the real monitor must return the detection itself, not a constant");
    assert!(adapter.contains("{ wait_for_service(service) }"), "the real monitor must wait on the passed detection");
    let supervisor = fn_body(&lib, "monitor_owned_lifetime_with");
    assert!(supervisor.contains("let service = host.service();"), "the lifetime loop must bind the real detection");
    assert!(supervisor.contains("host.wait_service(service)"), "the crash wait must receive that detection");
    assert_eq!(supervisor.matches("let service =").count(), 1, "the crash loop must not shadow the detection");
    let binding = format!("let service = {};", DETECTION);
    assert_eq!(lib.matches(&binding).count(), 1, "the direct detection binding belongs to user Restart");
    assert_eq!(
        lib.matches("let service =").count(),
        lib.matches(&binding).count() + supervisor.matches("let service = host.service();").count(),
        "another `let service =` binding is not the detection"
    );

    // The restart branch is driven by the pure plan, over the detection binding.
    let restart = fn_body(&lib, "restart_own_server");
    let at = restart.find("restart_plan(").expect("the restart plan");
    assert!(restart[..at].contains(&binding), "the plan must be computed from the detection binding");
    assert_eq!(call_args(&restart[at..]), vec!["&service".to_string()], "the plan must be given the detection binding");
    assert!(
        restart.contains("if tray_state::restart_plan(&service) == tray_state::RestartPlan::HandOffToService {"),
        "the restart plan must drive the branch (not a constant or a bare condition)"
    );
    assert!(restart.find("restart_plan(").unwrap() < restart.find("m.restart(StartOrigin::User)").unwrap());
    assert!(restart.contains("stop_for_service_handoff()"));
}

#[test]
fn the_crash_restart_retires_the_old_monitor_when_the_crash_is_accepted() {
    // Before the backoff, not after it: the monitor must not be left able to act
    // on the port for the whole delay.
    let lib = read("src/lib.rs");
    let body = fn_body(&lib, "monitor_owned_lifetime_with");
    let arm = pos(&body, "let service = host.service();");
    let release = body[arm..].find("mgr.release_for_service()").map(|i| i + arm).expect("release at acceptance");
    let sleep = pos(&body, "host.sleep(backoff)");
    let wait = pos(&body, "host.wait_service(service)");
    assert!(arm < release && release < sleep && sleep < wait, "release must come before the backoff, and the backoff before the wait");
    assert!(body[arm..release].contains("service.blocks_spawn()"), "the release is conditional on the detection");
    let server = read("src/server.rs");
    assert!(method_body(&server, "release_for_service").contains("self.release_for_service_with(Self::reap_own_orphaned_cloudflared)"), "release must retain the proven-own tunnel cleanup");
    assert!(method_body(&server, "release_for_service_with").contains("self.kill_child();"), "release must retire the child's health poll");
    assert!(method_body(&server, "kill_child").contains("self.health_generation.fetch_add(1, Ordering::SeqCst)"), "the retired health poll must not write a late answer");
}

#[test]
fn the_start_reads_tunnel_and_host_leniently_and_before_settling_the_port() {
    // #8890: an unrelated bad field must not hide tunnel/host, and an unreadable
    // config.json refuses the start before anything is adopted, reaped or spawned.
    let server = squash(&read("src/server.rs"));
    let start = server.find("fn start_server_process_with(").expect("start_server_process_with");
    let body = &server[start..];
    let selection = method_body(&read("src/server.rs"), "select_and_probe_until");
    assert!(selection.contains("manager.apply_launch_overrides(config::load_launch_overrides())?;"), "invalid config must refuse before runtime selection");
    let read_at = body.find("match &selection").expect("reuse the already checked selection");
    let settle_at = body.find("self.start_selected_with(").expect("validated port preparation");
    assert!(read_at < settle_at, "the config read must come before the port is settled");
    let lib = read("src/lib.rs");
    assert!(fn_body(&lib, "handle_start").contains("cloudflared_missing_notice("), "the cloudflared notice must say who chose the tunnel");
}

#[test]
fn refused_auto_restart_keeps_observing_a_live_child_without_retry_or_disconnect() {
    let lib = read("src/lib.rs");
    let body = fn_body(&lib, "monitor_owned_lifetime_with");
    let error = body.find("(ServerStatus::Error(message), _) => {").expect("idle error branch");
    let rest = &body[error..];
    let end = rest.find("(ServerStatus::Running, _) =>").expect("recovery branch");
    let idle = &rest[..end];
    assert!(idle.contains("SupervisionEvent::Menu(if live { MenuState::Unresponsive } else { MenuState::Stopped })"), "retained children must be shown as unresponsive");
    assert!(idle.contains("if live { continue; }"), "retained children must remain under observation");
    assert!(!idle.contains("host.restart(") && !idle.contains("signal_auto_restart("), "refused runtime must not retry while unhealthy");
    assert!(pos(idle, "continue;") < pos(idle, "SupervisionEvent::Failure(\"Server Error\", message, false)"), "live child must not disconnect the dashboard");
    assert!(pos(&body, "mgr.take_exited_child();") < pos(&body, "let status = mgr.status();"), "dead retained children must be consumed before the idle error decision");
    let server = read("src/server.rs");
    let exit = method_body(&server, "take_exited_child_with");
    assert!(exit.contains("self.health_generation.fetch_add(1, Ordering::SeqCst)") && exit.contains("owned_server::clear_pid_if(path, server_pid)") && exit.contains("self.child = None;"), "consuming a dead retained child must retire its health poll and owned pid record");
    assert!(body.contains("Ok(StartOutcome::Spawned) => { host.emit(epoch, SupervisionEvent::Restarting(attempt));"), "restart progress must wait for a validated spawn");
    assert!(fn_body(&lib, "app_server_active").contains("mgr.has_live_child()"), "the watcher must not treat a retained child as external");
}

#[test]
fn live_failure_routes_and_node_settings_are_wired_at_app_boundaries() {
    let lib = read("src/lib.rs");
    for (name, expected) in [("handle_start", 1), ("restart_own_server", 1)] {
        let body = fn_body(&lib, name);
        assert_eq!(body.matches("report_server_failure(").count(), expected, "{name}: failures must use the tested live-child route");
        for (at, _) in body.match_indices("report_server_failure(") {
            assert_eq!(call_args(&body[at..]).last().map(String::as_str), Some("live"), "{name}: route must use observed child liveness");
        }
    }
    let startup = fn_body(&lib, "monitor_startup_with");
    assert_eq!(startup.matches("SupervisionEvent::Failure(").count(), 2, "startup error and timeout use the tested failure sink");
    for (at, _) in startup.match_indices("SupervisionEvent::Failure(") {
        assert_eq!(call_args(&startup[at..]).last().map(String::as_str), Some("live"));
    }
    let adapter = app_monitor(&lib);
    assert!(adapter.contains("SupervisionEvent::Failure(title, message, live) => report_server_failure(app, title, &message, live)"), "lifetime failures must forward observed liveness through the tested route");
    let supervisor = fn_body(&lib, "monitor_owned_lifetime_with");
    let failure_liveness: Vec<String> = supervisor.match_indices("SupervisionEvent::Failure(")
        .map(|(at, _)| call_args(&supervisor[at..]).pop().expect("failure liveness argument"))
        .collect();
    assert_eq!(failure_liveness, ["live", "false", "live", "false"], "exhaustion and refused restart must forward observed liveness; service refusal and dead-child exit are the two dead routes");
    assert!(supervisor.contains("let live = mgr.has_live_child();"), "lifetime failure routing must observe actual child liveness");
    let restart = fn_body(&lib, "restart_own_server");
    let deps = fn_body(&lib, "check_dependencies_blocking");
    for body in [&restart, &deps] {
        assert!(body.contains("with_node_path(node_path.as_deref(),"), "settings must reach the tested Node selection path");
    }
    let server = read("src/server.rs");
    let start = method_body(&server, "start_server_process_with");
    assert!(!start.contains("resolve_cli_js"), "selection failures must not start a fresh CLI lookup");
    let resolve = method_body(&server, "resolve_cli_js_until");
    assert!(resolve.contains("runtime_probe::run_lookup(Command::new(which_cmd).arg(\"chroxy\"), until)"), "CLI lookup must use the tested shared deadline");
}

#[test]
fn only_explicit_start_and_restart_monitors_hand_off_not_running_observations() {
    let lib = read("src/lib.rs");
    let start = fn_body(&lib, "handle_start");
    let restart = fn_body(&lib, "restart_own_server");
    for (body, context) in [(&start, "Start"), (&restart, "Restart")] {
        assert_eq!(body.matches("supervise_owned_server(").count(), 1, "each explicit spawn must launch one lifetime monitor");
        assert!(body.contains(&format!("supervise_owned_server(&app_handle, StartupContext::{context}, epoch)")), "explicit spawn must pass its startup context and epoch");
        assert!(!body.contains("monitor_startup("), "entry points must not launch a startup-only monitor");
    }
    let supervisor = fn_body(&lib, "monitor_owned_lifetime_with");
    assert!(fn_body(&lib, "supervise_owned_server").contains("supervise_owned_server_with(&AppServerMonitor { app, manager: app.state() }, context, epoch)"), "the app must use the tested lifetime loop");
    assert!(app_monitor(&lib).contains("{ monitor_startup(self.app, context, epoch) }"), "the real adapter must run the startup monitor");
    let initial = fn_body(&lib, "supervise_owned_server_with");
    assert_eq!(initial.matches("host.startup(").count(), 1, "an explicit start owns one startup handoff");
    assert!(initial.contains("let failure_reported = host.startup(context, epoch) == StartupOutcome::ReportedDead; monitor_owned_lifetime_with(host, failure_reported, epoch);"), "only a reported dead-child failure must suppress the lifetime report");
    assert_eq!(supervisor.matches("host.startup(").count(), 1, "only a spawned auto-restart owns another startup handoff");
    let spawned = pos(&supervisor, "Ok(StartOutcome::Spawned) => {");
    let automatic = pos(&supervisor, "host.startup(StartupContext::Restart, epoch)");
    assert!(spawned < automatic && automatic < pos(&supervisor[spawned..], "Err(error) => {") + spawned, "only a spawned auto-restart owns another startup handoff");
    let running = pos(&supervisor, "(ServerStatus::Running, _) =>");
    let end = running + pos(&supervisor[running..], "_ => {}");
    assert!(!supervisor[running..end].contains("host.startup(") && !supervisor[running..end].contains("handoff"), "health recovery must never reload an existing dashboard");
    assert!(!supervisor.contains("let mut ready"), "readiness must not be tracked independently of the waiting page");
    assert!(!supervisor.contains("reset_restart_count("), "a first healthy answer is not a stable recovery");
    let watcher = fn_body(&lib, "observe_owned_recovery");
    assert!(watcher.contains("watch_owned_recovery("), "late recovery must use the waiting-page watcher");
}

#[test]
fn watcher_reconciles_child_exit_before_treating_status_as_active() {
    let lib = read("src/lib.rs");
    let active = fn_body(&lib, "app_server_active");
    assert!(pos(&active, "mgr.has_live_child()") < pos(&active, "status_is_active("), "a late healthy response must not short-circuit the dead-child release");
    let observer = fn_body(&lib, "observe_owned_recovery");
    assert!(observer.contains("window::awaiting_daemon()") && observer.contains("main_window_on_app_page(app)"), "late handoff requires a waiting app page");
}
