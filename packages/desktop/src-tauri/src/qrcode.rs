use crate::config;
use qrcode::QrCode;

/// Build the chroxy:// connection URL from config.
pub fn build_connection_url(hostname: &str, token: &str) -> String {
    format!("chroxy://{}?token={}", hostname, token)
}

/// What the tray needs to build a QR: where the daemon is, its legacy token, and
/// (for a current daemon) the complete pairing URL it published. The pairing URL
/// carries `pair=` and possibly `idk=`; rebuilding from host + token loses both
/// (#9941). Every field is credential material, so `Debug` redacts them.
#[derive(Clone, PartialEq, Eq)]
pub struct ConnectionInfo {
    pub host: String,
    pub token: String,
    pub pairing_url: Option<String>,
}

impl ConnectionInfo {
    pub fn legacy(host: impl Into<String>, token: impl Into<String>) -> Self {
        Self { host: host.into(), token: token.into(), pairing_url: None }
    }

    /// The URL the QR encodes: the daemon's pairing URL verbatim when it gave
    /// one, else the legacy token URL.
    pub fn url(&self) -> String {
        match &self.pairing_url {
            Some(u) => u.clone(),
            None => build_connection_url(&self.host, &self.token),
        }
    }
}

impl std::fmt::Debug for ConnectionInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ConnectionInfo {{ host: {:?}, <credentials redacted> }}", self.host)
    }
}

/// True for a `chroxy://` URL whose query carries a non-empty `pair=`.
fn is_pairing_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("chroxy://") else { return false };
    let Some((_, query)) = rest.split_once('?') else { return false };
    query.split('&').any(|kv| kv.strip_prefix("pair=").is_some_and(|v| !v.is_empty()))
}

/// Generate a QR code as an SVG string.
pub fn generate_qr_svg(data: &str) -> Result<String, String> {
    let code = QrCode::new(data.as_bytes()).map_err(|e| format!("QR encode error: {}", e))?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(200, 200)
        .dark_color(qrcode::render::svg::Color("#ffffff"))
        .light_color(qrcode::render::svg::Color("#1a1a2e"))
        .quiet_zone(true)
        .build();
    Ok(svg)
}

/// HTML-escape a string for safe interpolation into HTML content.
fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

/// Build the HTML page for the QR code popup.
pub fn build_qr_popup_html(svg: &str, connection_url: &str) -> String {
    let escaped_url = html_escape(connection_url);
    format!(
        r#"<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  body {{
    margin: 0;
    padding: 20px;
    background: #1a1a2e;
    color: #e0e0e0;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-height: calc(100vh - 40px);
    user-select: none;
    -webkit-user-select: none;
  }}
  h2 {{
    margin: 0 0 12px;
    font-size: 16px;
    font-weight: 600;
    color: #b0b0d0;
  }}
  .qr-container {{
    background: #1a1a2e;
    border-radius: 12px;
    padding: 8px;
  }}
  .qr-container svg {{
    display: block;
    width: 220px;
    height: 220px;
  }}
  .url {{
    margin-top: 12px;
    font-size: 11px;
    color: #666;
    word-break: break-all;
    text-align: center;
    max-width: 260px;
  }}
  .hint {{
    margin-top: 8px;
    font-size: 12px;
    color: #888;
  }}
</style>
</head>
<body>
  <h2>Scan to Connect</h2>
  <div class="qr-container">{}</div>
  <div class="url">{}</div>
  <div class="hint">Open the Chroxy app on your phone and scan this code</div>
<script>document.addEventListener('keydown', function(e) {{ if (e.key === 'Escape') window.close(); }});</script>
</body>
</html>"#,
        svg, escaped_url
    )
}

/// Path to `connection.json` inside the daemon's config root.
///
/// Split from [`read_connection_info`] so the path resolution is assertable
/// without touching the filesystem — the regression this guards against is one
/// site drifting back to a hardcoded `~/.chroxy` while the others follow the
/// override, which is invisible unless the paths themselves are compared.
pub fn connection_info_path() -> Option<std::path::PathBuf> {
    crate::config::config_dir().map(|d| d.join("connection.json"))
}

/// Read the connection info from `connection.json` in the daemon's config root
/// (`~/.chroxy/connection.json` with no override).
/// The server writes fields: connectionUrl, wsUrl, httpUrl, apiToken, tunnelMode.
/// Returns the parsed [`ConnectionInfo`] or an error.
///
/// Resolved through `config::config_dir()` so it follows `CHROXY_CONFIG_DIR`
/// (#7241). This is the site with the sharpest failure: the *server* writes
/// `connection.json` into its own (possibly relocated) root, so reading it from a
/// hardcoded `~/.chroxy` hands the user a QR code encoding a stale URL and token
/// — silently, because a stale file still parses.
pub fn read_connection_info() -> Result<ConnectionInfo, String> {
    let path = connection_info_path().ok_or("Cannot determine the chroxy config directory")?;

    let contents = std::fs::read_to_string(&path)
        .map_err(|e| format!("Cannot read {}: {}", path.display(), e))?;

    let json: serde_json::Value =
        serde_json::from_str(&contents).map_err(|e| format!("Invalid JSON: {}", e))?;
    parse_connection_info(&json)
}

/// Extract `(hostname, token)` from a connection-info document: either
/// `connection.json` on disk or the body of the daemon's `GET /connect`, which
/// carries the same fields.
fn parse_connection_info(json: &serde_json::Value) -> Result<ConnectionInfo, String> {
    // The server writes connectionUrl as "chroxy://hostname?token=TOKEN".
    // Parse hostname and token from it if available.
    if let Some(conn_url) = json.get("connectionUrl").and_then(|v| v.as_str()) {
        let without_scheme = conn_url.strip_prefix("chroxy://").unwrap_or(conn_url);
        let mut parts = without_scheme.splitn(2, '?');
        let hostname = parts.next().unwrap_or("").to_string();
        let mut token = String::new();
        if let Some(query) = parts.next() {
            for pair in query.split('&') {
                if let Some(value) = pair.strip_prefix("token=") {
                    token = value.to_string();
                    break;
                }
            }
        }
        if !hostname.is_empty() {
            let pairing_url = is_pairing_url(conn_url).then(|| conn_url.to_string());
            return Ok(ConnectionInfo { host: hostname, token, pairing_url });
        }
    }

    // Fall back to wsUrl + apiToken fields
    if let Some(ws_url) = json.get("wsUrl").and_then(|v| v.as_str()) {
        // wsUrl is like "wss://hostname" or "ws://host:port"
        let host = ws_url
            .strip_prefix("wss://")
            .or_else(|| ws_url.strip_prefix("ws://"))
            .unwrap_or(ws_url);
        let token = json
            .get("apiToken")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !host.is_empty() {
            return Ok(ConnectionInfo::legacy(host, token));
        }
    }

    Err("Missing 'connectionUrl' or 'wsUrl' in connection.json".to_string())
}

/// Fetch `(hostname, token)` from a running daemon's `GET /connect` (#8267).
///
/// For a daemon this app did not start there is no app-side state to read, and
/// `connection.json` may live under a config root the app does not see. `/connect`
/// is the live source: it requires the PRIMARY token, which is the one the
/// desktop already holds (config.json, or the OS keychain). The token goes in the
/// `Authorization` header only: never in the URL and never logged.
pub fn fetch_daemon_connection_info(port: u16) -> Result<ConnectionInfo, String> {
    fetch_with(port, &|p| crate::tray_state::prove_daemon(p, std::time::Duration::from_secs(2)))
}

/// Prove, then ask: the `/connect` request is made only with the token `prove`
/// returns for a daemon that has just answered a fresh challenge with a proof
/// bound to this port.
fn fetch_with(port: u16, prove: &dyn Fn(u16) -> Option<String>) -> Result<ConnectionInfo, String> {
    let Some(token) = prove(port) else {
        return Err(DAEMON_NOT_PROVEN.to_string());
    };
    request_connection_info(port, &token)
}

/// What a refused handoff reports: the daemon on the port did not answer the
/// health challenge with a valid proof.
pub const DAEMON_NOT_PROVEN: &str = "the daemon on this port did not prove its identity";

fn request_connection_info(port: u16, token: &str) -> Result<ConnectionInfo, String> {
    let url = format!("http://127.0.0.1:{}/connect", port);
    let resp = ureq::AgentBuilder::new()
        .redirects(0)
        .build()
        .get(&url)
        .set("Authorization", &format!("Bearer {}", token))
        .timeout(std::time::Duration::from_secs(3))
        .call()
        .map_err(|e| match e {
            // Status only: ureq's Display for a status error carries no headers.
            ureq::Error::Status(code, _) => format!("daemon refused /connect (HTTP {})", code),
            ureq::Error::Transport(_) => "daemon did not answer /connect".to_string(),
        })?;
    let mut body = String::new();
    std::io::Read::read_to_string(&mut std::io::Read::take(resp.into_reader(), 64 * 1024), &mut body)
        .map_err(|_| "daemon returned an unreadable /connect body".to_string())?;
    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|_| "daemon returned an unreadable /connect body".to_string())?;
    let info = parse_connection_info(&json)?;
    // An auth-less daemon redacts the token rather than omitting it; a QR built
    // from the placeholder would pair nothing.
    if info.token == "[REDACTED]" {
        return Err("daemon did not disclose a token".to_string());
    }
    Ok(info)
}

/// Connection info for a daemon the app did not start: ask it directly. A daemon
/// that does not prove its identity is refused outright (no token to prove it
/// with included); only a failure of `/connect` on a proven daemon falls back to
/// the on-disk files the same way [`get_connection_info`] does.
pub fn get_external_connection_info(port: u16) -> Result<ConnectionInfo, String> {
    match fetch_daemon_connection_info(port) {
        Ok(info) => Ok(info),
        Err(e) if e == DAEMON_NOT_PROVEN => Err(e),
        Err(_) => get_connection_info(),
    }
}

/// [`ConnectionInfo`] for the daemon the tray is acting on, or why not. The daemon
/// on `port` must prove itself first, whichever kind it is:
/// - an external daemon is asked directly (`fetch_external` does its own proof);
/// - the app's own server is proved here, then `local` reads the on-disk files.
///
/// `on_unproven(port)` is told whenever the daemon did not prove itself.
pub fn connection_info_for(
    external: bool,
    port: u16,
    prove: &dyn Fn(u16) -> Option<String>,
    fetch_external: &dyn Fn(u16) -> Result<ConnectionInfo, String>,
    local: &dyn Fn() -> Result<ConnectionInfo, String>,
    on_unproven: &dyn Fn(u16),
) -> Result<ConnectionInfo, String> {
    if external {
        return fetch_external(port).map_err(|e| {
            if e == DAEMON_NOT_PROVEN {
                on_unproven(port);
            }
            e
        });
    }
    if prove(port).is_none() {
        on_unproven(port);
        return Err(DAEMON_NOT_PROVEN.to_string());
    }
    local()
}

/// Try to get connection info from connection.json, falling back to config.json.
pub fn get_connection_info() -> Result<ConnectionInfo, String> {
    // First try connection.json (written by running server with tunnel)
    if let Ok(info) = read_connection_info() {
        return Ok(info);
    }

    // Fall back to config.json for local-only mode
    let config = config::load_config();
    let token = config.api_token.unwrap_or_default();
    let hostname = format!("localhost:{}", config.port);
    Ok(ConnectionInfo::legacy(hostname, token))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_connection_url_formats_correctly() {
        let url = build_connection_url("example.com", "abc123");
        assert_eq!(url, "chroxy://example.com?token=abc123");
    }

    #[test]
    fn build_connection_url_handles_empty_token() {
        let url = build_connection_url("example.com", "");
        assert_eq!(url, "chroxy://example.com?token=");
    }

    #[test]
    fn generate_qr_svg_returns_valid_svg() {
        let svg = generate_qr_svg("chroxy://test?token=abc").unwrap();
        assert!(svg.contains("<svg"));
        assert!(svg.contains("</svg>"));
    }

    #[test]
    fn generate_qr_svg_uses_dark_theme_colors() {
        let svg = generate_qr_svg("test").unwrap();
        // White modules on dark background
        assert!(svg.contains("#ffffff"));
        assert!(svg.contains("#1a1a2e"));
    }

    #[test]
    fn build_qr_popup_html_contains_svg_and_url() {
        let svg = "<svg>mock</svg>";
        let url = "chroxy://test?token=abc";
        let html = build_qr_popup_html(svg, url);
        assert!(html.contains("<svg>mock</svg>"));
        assert!(html.contains("chroxy://test?token=abc"));
        assert!(html.contains("Scan to Connect"));
    }

    #[test]
    fn build_qr_popup_html_escapes_html_in_url() {
        let html = build_qr_popup_html("<svg></svg>", "chroxy://test?token=<script>alert(1)</script>");
        assert!(!html.contains("<script>alert"));
        assert!(html.contains("&lt;script&gt;"));
    }

    #[test]
    fn build_qr_popup_html_is_valid_html() {
        let html = build_qr_popup_html("<svg></svg>", "chroxy://test");
        assert!(html.contains("<!DOCTYPE html>"));
        assert!(html.contains("</html>"));
    }

    #[test]
    fn build_qr_popup_html_has_escape_handler() {
        let html = build_qr_popup_html("<svg></svg>", "chroxy://test");
        assert!(html.contains("Escape"));
        assert!(html.contains("window.close()"));
    }

    // --- externally managed daemon (#8267) ---------------------------------

    /// Serve one canned response and hand back the raw request it received.
    fn serve_once(reply: String) -> (u16, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = s.read(&mut buf).unwrap();
            let _ = s.write_all(reply.as_bytes());
            String::from_utf8_lossy(&buf[..n]).to_string()
        });
        (port, h)
    }

    fn json_reply(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
    }

    #[test]
    fn fetch_daemon_connection_info_sends_bearer_header_and_parses_connect_body() {
        let body = r#"{"connectionUrl":"chroxy://abc.example.com?token=tok123","apiToken":"tok123"}"#;
        let (port, req) = serve_once(json_reply(body));
        let info = request_connection_info(port, "tok123").unwrap();
        assert_eq!(info, ConnectionInfo::legacy("abc.example.com", "tok123"));
        let req = req.join().unwrap();
        assert!(req.starts_with("GET /connect HTTP/1.1"), "{}", req.lines().next().unwrap_or(""));
        assert!(
            req.to_lowercase().contains("authorization: bearer tok123"),
            "token must travel in the Authorization header"
        );
        assert!(!req.lines().next().unwrap().contains("tok123"), "token must not be in the URL");
    }

    #[test]
    fn fetch_daemon_connection_info_rejects_a_redacted_token() {
        // An auth-less daemon answers with a placeholder; a QR built from it pairs nothing.
        let body = r#"{"wsUrl":"ws://localhost:8765","apiToken":"[REDACTED]"}"#;
        let (port, _req) = serve_once(json_reply(body));
        assert!(request_connection_info(port, "x").is_err());
    }

    #[test]
    fn fetch_daemon_connection_info_surfaces_a_refusal_without_the_token() {
        let (port, _req) = serve_once(
            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
        );
        let err = request_connection_info(port, "s3cret-token").unwrap_err();
        assert!(err.contains("403"));
        assert!(!err.contains("s3cret-token"));
    }

    /// A daemon that answers any number of connections. `proves` decides whether
    /// it answers a health challenge with a valid proof for `token`; every request
    /// it receives is recorded (request line plus headers).
    fn serve_daemon(token: &'static str, proves: bool) -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = req.lines().next().unwrap_or("").to_string();
                sink.lock().unwrap().push(req.clone());
                let body = if line.starts_with("GET /connect") {
                    r#"{"connectionUrl":"chroxy://abc.example.com?token=tok123","apiToken":"tok123"}"#.to_string()
                } else {
                    let proof = line
                        .split("challenge=")
                        .nth(1)
                        .and_then(|r| r.split_whitespace().next())
                        .filter(|_| proves)
                        .map(|n| crate::health_proof::compute_proof_hex(token, port, n));
                    match proof {
                        Some(p) => format!(r#"{{"status":"ok","mode":"cli","version":"1","proof":"{}"}}"#, p),
                        None => r#"{"status":"ok","mode":"cli","version":"1"}"#.to_string(),
                    }
                };
                let _ = s.write_all(json_reply(&body).as_bytes());
            }
        });
        (port, seen)
    }

    /// A prover that holds `token`: it answers with the token only for a daemon
    /// that proves itself for it (a real probe against the test daemon).
    fn prover_with(token: &'static str) -> impl Fn(u16) -> Option<String> {
        move |port| {
            let state = crate::tray_state::probe_port_with_token(port, std::time::Duration::from_millis(500), Some(token));
            (state == crate::tray_state::PortState::Chroxy(port)).then(|| token.to_string())
        }
    }

    #[test]
    fn the_connect_request_goes_only_to_a_daemon_that_proves_itself() {
        let (port, seen) = serve_daemon("tok123", true);
        let info = fetch_with(port, &prover_with("tok123")).unwrap();
        assert_eq!(info.host, "abc.example.com");
        let seen = seen.lock().unwrap();
        assert!(seen.iter().any(|r| r.starts_with("GET /health?challenge=")), "challenged first");
        assert!(seen.iter().any(|r| r.starts_with("GET /connect")), "then asked for /connect");
    }

    #[test]
    fn a_daemon_without_a_valid_proof_never_receives_the_connect_request() {
        for (daemon_token, proves) in [("tok123", false), ("another-token", true)] {
            let (port, seen) = serve_daemon(daemon_token, proves);
            let err = fetch_with(port, &prover_with("tok123")).unwrap_err();
            assert_eq!(err, DAEMON_NOT_PROVEN);
            let seen = seen.lock().unwrap();
            assert!(
                seen.iter().all(|r| !r.starts_with("GET /connect") && !r.to_lowercase().contains("authorization")),
                "no /connect request and no credential sent"
            );
        }
    }

    #[test]
    fn the_connect_request_carries_the_token_that_proved_not_another() {
        let (port, seen) = serve_daemon("rotated", true);
        // A prover that learned the rotated token: that is the one sent.
        fetch_with(port, &prover_with("rotated")).unwrap();
        let seen = seen.lock().unwrap();
        let connect = seen.iter().find(|r| r.starts_with("GET /connect")).expect("a /connect request");
        assert!(connect.to_lowercase().contains("authorization: bearer rotated"));
    }

    #[test]
    fn the_own_servers_qr_is_read_only_after_it_proves_itself() {
        let local_calls = std::cell::Cell::new(0);
        let unproven = std::cell::RefCell::new(Vec::new());
        let local = || {
            local_calls.set(local_calls.get() + 1);
            Ok(ConnectionInfo::legacy("localhost:8765", "tok"))
        };
        let on_unproven = |p: u16| unproven.borrow_mut().push(p);
        let no_external = |_: u16| -> Result<ConnectionInfo, String> { panic!("not external") };
        let silent = |_: u16| None;
        let proves = |_: u16| Some("tok".to_string());

        let r = connection_info_for(false, 8765, &silent, &no_external, &local, &on_unproven);
        assert_eq!(r, Err(DAEMON_NOT_PROVEN.to_string()));
        assert_eq!(local_calls.get(), 0, "no local files read for an unproven server");
        assert_eq!(*unproven.borrow(), vec![8765]);

        let r = connection_info_for(false, 8765, &proves, &no_external, &local, &on_unproven);
        assert_eq!(r, Ok(ConnectionInfo::legacy("localhost:8765", "tok")));
        assert_eq!(local_calls.get(), 1);
        assert_eq!(*unproven.borrow(), vec![8765], "a proven server reports nothing");
    }

    #[test]
    fn the_prover_is_asked_for_the_own_servers_port() {
        let asked = std::cell::Cell::new(0u16);
        let spy = |p: u16| {
            asked.set(p);
            Some("t".to_string())
        };
        let local = || Ok(ConnectionInfo::legacy("h", "t"));
        let ext = |_: u16| -> Result<ConnectionInfo, String> { panic!("not external") };
        connection_info_for(false, 9321, &spy, &ext, &local, &|_| {}).unwrap();
        assert_eq!(asked.get(), 9321);
    }

    #[test]
    fn an_external_daemon_is_asked_directly_and_a_missed_proof_is_reported() {
        let prove = |_: u16| -> Option<String> { panic!("the external fetch proves for itself") };
        let local = || -> Result<ConnectionInfo, String> { panic!("no local files for an external daemon") };
        let reported = std::cell::RefCell::new(Vec::new());
        let on_unproven = |p: u16| reported.borrow_mut().push(p);

        let ok = |_: u16| Ok(ConnectionInfo::legacy("h", "t"));
        assert_eq!(
            connection_info_for(true, 8765, &prove, &ok, &local, &on_unproven),
            Ok(ConnectionInfo::legacy("h", "t"))
        );
        assert!(reported.borrow().is_empty());

        let refused = |_: u16| Err(DAEMON_NOT_PROVEN.to_string());
        assert_eq!(
            connection_info_for(true, 8765, &prove, &refused, &local, &on_unproven),
            Err(DAEMON_NOT_PROVEN.to_string())
        );
        assert_eq!(*reported.borrow(), vec![8765]);

        // Any other failure is not a missed proof.
        let other = |_: u16| Err("daemon refused /connect (HTTP 403)".to_string());
        assert!(connection_info_for(true, 8765, &prove, &other, &local, &on_unproven).is_err());
        assert_eq!(*reported.borrow(), vec![8765]);
    }

    #[test]
    fn parse_connection_info_reads_both_document_shapes() {
        let v: serde_json::Value =
            serde_json::from_str(r#"{"connectionUrl":"chroxy://h.example?token=t"}"#).unwrap();
        assert_eq!(parse_connection_info(&v).unwrap(), ConnectionInfo::legacy("h.example", "t"));
        let v: serde_json::Value =
            serde_json::from_str(r#"{"wsUrl":"wss://w.example","apiToken":"k"}"#).unwrap();
        assert_eq!(parse_connection_info(&v).unwrap(), ConnectionInfo::legacy("w.example", "k"));
        assert!(parse_connection_info(&serde_json::json!({})).is_err());
    }

    #[test]
    fn html_escape_handles_special_chars() {
        assert_eq!(html_escape("<b>\"hi\"</b>"), "&lt;b&gt;&quot;hi&quot;&lt;/b&gt;");
        assert_eq!(html_escape("a&b"), "a&amp;b");
        assert_eq!(html_escape("it's"), "it&#x27;s");
    }

    // --- #9941: the QR encodes the daemon's complete pairing URL ------------

    const PAIRING_URL: &str = "chroxy://abc.example.com?pair=PAIRID123&idk=KEY%2Bbase64%3D";

    #[test]
    fn a_pairing_url_is_kept_whole_with_pair_and_idk() {
        let v = serde_json::json!({ "connectionUrl": PAIRING_URL, "apiToken": "tok" });
        let info = parse_connection_info(&v).unwrap();
        assert_eq!(info.host, "abc.example.com");
        assert_eq!(info.url(), PAIRING_URL);
        assert!(info.url().contains("pair=PAIRID123") && info.url().contains("idk="));
        assert!(!info.url().contains("token="));
    }

    #[test]
    fn a_legacy_token_url_still_builds_a_working_url() {
        let v = serde_json::json!({ "connectionUrl": "chroxy://h.example?token=t0k" });
        let info = parse_connection_info(&v).unwrap();
        assert_eq!(info.pairing_url, None);
        assert_eq!(info.url(), "chroxy://h.example?token=t0k");
    }

    #[test]
    fn an_empty_pair_param_is_not_a_pairing_url() {
        assert!(!is_pairing_url("chroxy://h.example?pair="));
        assert!(!is_pairing_url("chroxy://h.example?token=t"));
        assert!(is_pairing_url("chroxy://h.example?pair=x"));
    }

    #[test]
    fn the_connect_body_with_a_pairing_url_reaches_the_qr_unchanged() {
        let body = format!(r#"{{"connectionUrl":"{}","apiToken":"tok123"}}"#, PAIRING_URL);
        let (port, _req) = serve_once(json_reply(&body));
        let info = request_connection_info(port, "tok123").unwrap();
        assert_eq!(info.url(), PAIRING_URL);
    }

    #[test]
    fn the_popup_html_embeds_the_pairing_url_and_the_qr_encodes_it() {
        let v = serde_json::json!({ "connectionUrl": PAIRING_URL, "apiToken": "tok" });
        let url = parse_connection_info(&v).unwrap().url();
        let svg = generate_qr_svg(&url).unwrap();
        let html = build_qr_popup_html(&svg, &url);
        assert!(html.contains("pair=PAIRID123"));
        // The QR encodes exactly the URL (same bytes the scanner would read).
        let expected = QrCode::new(PAIRING_URL.as_bytes()).unwrap();
        let rendered = expected
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(200, 200)
            .dark_color(qrcode::render::svg::Color("#ffffff"))
            .light_color(qrcode::render::svg::Color("#1a1a2e"))
            .quiet_zone(true)
            .build();
        assert_eq!(svg, rendered);
    }

    #[test]
    fn debug_never_prints_credentials() {
        let info = ConnectionInfo {
            host: "h".into(),
            token: "s3cret-token".into(),
            pairing_url: Some(PAIRING_URL.into()),
        };
        let shown = format!("{:?}", info);
        assert!(!shown.contains("s3cret-token") && !shown.contains("PAIRID123"));
    }
}
