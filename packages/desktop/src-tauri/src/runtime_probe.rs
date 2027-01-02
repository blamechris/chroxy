use std::io::{self, Read};
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

pub const VERSION_DEADLINE: Duration = Duration::from_secs(5);
pub const SELECTION_BUDGET: Duration = Duration::from_secs(30);
const PROBE_DEADLINE: Duration = Duration::from_secs(15);
const OUTPUT_LIMIT: usize = 64 * 1024;

/// Read only what is available; descendants may keep the pipes open.
#[cfg(unix)]
fn prepare_pipe(pipe: &impl std::os::fd::AsRawFd) -> io::Result<()> {
    let fd = pipe.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
fn prepare_pipe(_: &impl std::os::windows::io::AsRawHandle) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn read_available(pipe: &mut impl Read, buf: &mut [u8]) -> io::Result<usize> {
    pipe.read(buf)
}

#[cfg(windows)]
fn read_available(
    pipe: &mut (impl Read + std::os::windows::io::AsRawHandle),
    buf: &mut [u8],
) -> io::Result<usize> {
    #[link(name = "kernel32")]
    extern "system" {
        fn PeekNamedPipe(
            handle: *mut std::ffi::c_void,
            buffer: *mut std::ffi::c_void,
            size: u32,
            read: *mut u32,
            available: *mut u32,
            left: *mut u32,
        ) -> i32;
    }
    let mut available = 0;
    let ok = unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut available,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        let err = io::Error::last_os_error();
        return if err.raw_os_error() == Some(109) {
            Ok(0)
        } else {
            Err(err)
        };
    }
    if available == 0 {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    let count = buf.len().min(available as usize);
    pipe.read(&mut buf[..count])
}

/// Match the server's inherited environment, enriched PATH and HOME.
pub fn apply_runtime_environment(cmd: &mut Command, node: &Path) {
    let node_bin = node.parent().map(|p| p.display().to_string()).unwrap_or_default();
    let home = dirs::home_dir();
    let separator = if cfg!(windows) { ";" } else { ":" };
    cmd.env("PATH", crate::server::build_enriched_path(
        &std::env::var("PATH").unwrap_or_default(), &node_bin, home.as_deref(), separator,
    ));
    if let Some(home) = home { cmd.env("HOME", home); }
}

pub fn remaining(until: Instant) -> Result<Duration, String> {
    until.checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| "The Node.js check ran out of time. Try again.".into())
}

/// Read pipes without waiting for descendants to close them; preserve the caller's environment.
pub fn run_command(cmd: &mut Command, deadline: Duration) -> Result<Output, String> {
    run_with_spawn(cmd, deadline, Command::spawn)
}

pub(crate) fn run_lookup(cmd: &mut Command, until: Instant) -> Result<Output, String> {
    run_command(cmd, VERSION_DEADLINE.min(remaining(until)?))
}

fn run_with_spawn(
    cmd: &mut Command,
    deadline: Duration,
    spawn: impl FnOnce(&mut Command) -> io::Result<std::process::Child>,
) -> Result<Output, String> {
    let start = Instant::now();
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = spawn(cmd)
        .map_err(|e| format!("That file does not exist / cannot be run ({e})."))?;
    let result = (|| {
        let mut stdout = child
            .stdout
            .take()
            .ok_or("The check could not capture stdout.")?;
        let mut stderr = child
            .stderr
            .take()
            .ok_or("The check could not capture stderr.")?;
        prepare_pipe(&stdout).map_err(|e| e.to_string())?;
        prepare_pipe(&stderr).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let mut err = Vec::new();
        let mut status = None;
        let mut output_size = 0;
        loop {
            if start.elapsed() >= deadline {
                return Err("The Node.js check ran out of time. Try again.".into());
            }
            macro_rules! drain {
                ($pipe:expr, $dest:expr) => {
                    loop {
                        let mut buf = [0; 4096];
                        match read_available($pipe, &mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                if output_size + n > OUTPUT_LIMIT {
                                    return Err("The check printed more than 64 KB.".into());
                                }
                                output_size += n;
                                $dest.extend_from_slice(&buf[..n]);
                            }
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                            Err(e) => return Err(e.to_string()),
                        }
                    }
                };
            }
            drain!(&mut stdout, out);
            drain!(&mut stderr, err);
            if let Some(status) = status {
                return Ok(Output {
                    status,
                    stdout: out,
                    stderr: err,
                });
            }
            status = child.try_wait().map_err(|e| e.to_string())?;
            if status.is_some() {
                continue;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    })();
    // Also reap after output overflow or a pipe error, not just a timeout.
    #[cfg(unix)]
    unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); }
    let _ = child.kill();
    let _ = child.wait();
    result
}

pub trait RuntimeProbe {
    /// Without a keeper, validate the version and execute an empty script.
    fn check(&self, node: &Path, keeper: Option<&Path>) -> Result<String, String>;
    fn check_until(&self, node: &Path, keeper: Option<&Path>, until: Instant) -> Result<String, String> {
        remaining(until)?;
        let result = self.check(node, keeper);
        remaining(until)?;
        result
    }
    fn check_in_environment(&self, node: &Path, keeper: Option<&Path>, until: Instant, _: &Command) -> Result<String, String> {
        self.check_until(node, keeper, until)
    }

}

pub struct RealRuntimeProbe;

pub const TEMP_FOLDER_ERROR: &str = "The runtime check could not create a temporary folder";

pub fn is_setup_failure(error: &str) -> bool { error.starts_with(TEMP_FOLDER_ERROR) }

pub fn refusal(node: &Path, version: Option<&str>, reason: &str) -> String {
    format!("{} ({}): {}", node.display(), version.unwrap_or("version unknown"), reason)
}

fn exit_reason(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let first = stderr.lines().find(|s| !s.trim().is_empty()).unwrap_or("no stderr");
    format!("The check exited {}: {}", output.status, first.chars().take(300).collect::<String>())
}

fn classify(output: &Output) -> Result<(), String> {
    let values: Vec<serde_json::Value> = String::from_utf8_lossy(&output.stdout).lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|v| v["probe"] == 1).collect();
    if values.len() != 1 {
        return Err(if output.status.success() { "The check printed something unexpected.".into() } else { exit_reason(output) });
    }
    let value = &values[0];
    if output.status.success() && value["ok"] == true { return Ok(()); }
    let reason = match output.status.code() {
        Some(3) => "Its node:sqlite module could not be loaded.",
        Some(4) => "It could not take an exclusive SQLite lock in a temporary folder.",
        Some(5) => "It could not write a test file in a temporary folder.",
        _ => "The check printed something unexpected.",
    };
    let detail = value["detail"].as_str().filter(|s| !s.is_empty());
    let reason = match detail { Some(d) => format!("{reason} ({d})"), None => reason.into() };
    Err(if output.status.success() { reason } else { format!("{reason} {}", exit_reason(output)) })
}

impl RuntimeProbe for RealRuntimeProbe {
    fn check(&self, node: &Path, keeper: Option<&Path>) -> Result<String, String> {
        self.check_until(node, keeper, Instant::now() + SELECTION_BUDGET)
    }

    fn check_until(&self, node: &Path, keeper: Option<&Path>, until: Instant) -> Result<String, String> {
        let mut environment = Command::new(node);
        apply_runtime_environment(&mut environment, node);
        self.check_in_environment(node, keeper, until, &environment)
    }
    fn check_in_environment(&self, node: &Path, keeper: Option<&Path>, until: Instant, environment: &Command) -> Result<String, String> {
        check_until_with(node, keeper, until, |cmd, deadline| {
            for (key, value) in environment.get_envs() {
                match value { Some(v) => { cmd.env(key, v); }, None => { cmd.env_remove(key); } }
            }
            // Candidate version checks need startup options and PATH, never credentials.
            if cmd.get_args().any(|arg| arg == "--version") { cmd.env_remove("API_TOKEN"); }
            run_command(cmd, deadline)
        })
    }

}

fn check_until_with(
    node: &Path,
    keeper: Option<&Path>,
    until: Instant,
    mut run: impl FnMut(&mut Command, Duration) -> Result<Output, String>,
) -> Result<String, String> {
    let output = run(Command::new(node).arg("--version"), VERSION_DEADLINE.min(remaining(until)?))
        .map_err(|e| refusal(node, None, &e))?;
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() { return Err(refusal(node, None, &exit_reason(&output))); }
    if !crate::node::satisfies_range(&version) {
        return Err(refusal(
            node,
            Some(&version),
            if crate::node::parse_version(&version).is_some() { "This version is older than the required range." } else { "This is not a stable Node.js version." },
        ));
    }
    let keeper = match keeper {
        Some(path) => match path.try_exists() {
            Ok(true) => Some(path),
            Ok(false) => None,
            Err(e) => {
                return Err(refusal(
                    node,
                    Some(&version),
                    &format!("The check script could not be inspected ({e})."),
                ))
            }
        },
        None => None,
    };
    if let Some(keeper) = keeper {
        let dir = tempfile::tempdir().map_err(|e| format!("{TEMP_FOLDER_ERROR} ({e}). Check the temporary-folder permissions and try again."))?;
        let output = run(
            Command::new(node)
                .arg("--disable-warning=ExperimentalWarning")
                .arg(keeper)
                .arg("--probe")
                .arg("--dir")
                .arg(dir.path()),
            PROBE_DEADLINE.min(remaining(until)?),
        )
        .map_err(|e| refusal(node, Some(&version), &e))?;
        classify(&output).map_err(|e| refusal(node, Some(&version), &e))?;
    } else {
        let output = run(Command::new(node).args(["-e", ""]), PROBE_DEADLINE.min(remaining(until)?))
            .map_err(|e| refusal(node, Some(&version), &e))?;
        if !output.status.success() { return Err(refusal(node, Some(&version), &exit_reason(&output))); }
    }
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output(code: i32, text: &str) -> Output {
        #[cfg(unix)]
        let status = {
            use std::os::unix::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(code << 8)
        };
        #[cfg(windows)]
        let status = {
            use std::os::windows::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(code as u32)
        };
        Output {
            status,
            stdout: text.as_bytes().to_vec(),
            stderr: Vec::new(),
        }
    }

    #[test]
    fn probe_contract_requires_exit_zero_ok_and_probe_one() {
        assert!(classify(&output(0, "{\"ok\":true,\"probe\":1}\n")).is_ok());
        for (code, text) in [
            (1, "{\"ok\":true,\"probe\":1}"),
            (0, "{\"ok\":false,\"probe\":1}"),
            (0, "{\"ok\":true,\"probe\":2}"),
            (0, "{}"),
            (0, "garbage"),
            (0, "{\"ok\":true,\"probe\":1}\n{\"ok\":true,\"probe\":1}"),
        ] {
            assert!(classify(&output(code, text)).is_err(), "{code}: {text}");
        }
        for (code, reason) in [
            (1, "unexpected"),
            (2, "unexpected"),
            (3, "could not be loaded"),
            (4, "exclusive SQLite lock"),
            (5, "write a test file"),
        ] {
            let err = classify(&output(
                code,
                "{\"ok\":false,\"probe\":1,\"detail\":\"test detail\"}",
            ))
            .unwrap_err();
            assert!(err.contains(reason) && err.contains("test detail"), "{err}");
        }
    }

    #[test]
    fn noisy_probe_stdout_requires_exactly_one_framed_record() {
        assert!(classify(&output(0, "preload\n{}\n{\"probe\":1,\"ok\":true}\nmore output")).is_ok());
        assert!(classify(&output(0, "preload\n{\"probe\":1,\"ok\":true}\n{\"probe\":1,\"ok\":true}")).is_err());
    }

    #[test]
    fn nonzero_version_reports_exit_and_first_stderr_line() {
        let error = check_until_with(Path::new("node"), None, Instant::now() + SELECTION_BUDGET, |_, _| {
            let mut o = output(9, "");
            o.stderr = b"bad startup option\nsecond line".to_vec();
            Ok(o)
        }).unwrap_err();
        assert!(error.contains("9") && error.contains("bad startup option"), "{error}");
        assert!(!error.contains("older") && !error.contains("second line"), "{error}");
    }

    #[test]
    fn no_keeper_requires_successful_empty_script_and_does_not_claim_sqlite() {
        for code in [0, 9] {
            let mut calls = 0;
            let result = check_until_with(Path::new("node"), None, Instant::now() + SELECTION_BUDGET, |cmd, _| {
                calls += 1;
                if calls == 1 { return Ok(output(0, "v22.13.0")); }
                assert_eq!(cmd.get_args().collect::<Vec<_>>(), ["-e", ""]);
                let mut o = output(code, "");
                o.stderr = b"missing preload".to_vec();
                Ok(o)
            });
            assert_eq!(calls, 2);
            if code == 0 { assert!(result.is_ok()); } else {
                let error = result.unwrap_err();
                assert!(error.contains("missing preload") && error.contains("9"), "{error}");
                assert!(!error.contains("sqlite"), "{error}");
            }
        }
    }

    /// A busy CI machine can need far longer than the app's own limits just to start a program.
    /// These tests are about what the program finds and prints; the time limits have their own tests.
    #[cfg(windows)]
    const WINDOWS_START_TIME: Duration = Duration::from_secs(60);

    #[cfg(windows)]
    #[test]
    fn windows_lookup_keeps_pathext_and_finds_cmd() {
        let output = run_command(Command::new("where.exe").arg("cmd"), WINDOWS_START_TIME).unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(String::from_utf8_lossy(&output.stdout).to_ascii_lowercase().contains("cmd.exe"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_pipes_keep_systemroot_capture_both_streams_and_enforce_limits() {
        let out = run_command(Command::new("cmd.exe").args(["/D", "/C", "echo %SystemRoot% & echo stderr-line 1>&2"]), WINDOWS_START_TIME).unwrap();
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains(&std::env::var("SystemRoot").unwrap()));
        assert!(String::from_utf8_lossy(&out.stderr).contains("stderr-line"));
        for stream in ["1", "2"] {
            let error = run_command(Command::new("cmd.exe").args(["/D", "/C", &format!("for /L %i in (1,1,10000) do @echo 0123456789012345678901234567890123456789 1>&{stream}")]), WINDOWS_START_TIME).unwrap_err();
            assert!(error.contains("64 KB"), "{error}");
        }
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("wait.cmd");
        std::fs::write(&script, "@echo off\r\necho ready\r\n:wait\r\ngoto wait\r\n").unwrap();
        let error = run_command(Command::new("cmd.exe").args(["/D", "/C"]).arg(&script), Duration::from_secs(1)).unwrap_err();
        assert!(error.contains("ran out of time"), "{error}");
    }

    #[test]
    fn expired_lookup_never_spawns() {
        let error = run_lookup(Command::new("nonexistent-lookup-fixture").arg("chroxy"), Instant::now() - Duration::from_secs(1)).unwrap_err();
        assert!(error.contains("ran out of time"), "{error}");
    }

    #[cfg(unix)]
    fn script(dir: &Path, text: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-node");
        std::fs::write(&path, format!("#!/bin/sh\n{text}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn real_probe_runs_exact_command_in_clean_temp_and_removes_it_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let keeper = dir.path().join("state-keeper.js");
        std::fs::write(&keeper, "fixture").unwrap();
        let capture = dir.path().join("args");
        let node = script(
            dir.path(),
            &format!(
                r#"
if [ "$1" = '--version' ]; then printf 'v22.13.0\n'; exit 0; fi
printf '%s\n' "$@" > '{}'
printf '{{"ok":false,"probe":1,"detail":"fixture"}}\n'
exit 3
"#,
                capture.display()
            ),
        );
        let err = RealRuntimeProbe.check(&node, Some(&keeper)).unwrap_err();
        assert!(
            err.contains("node:sqlite module could not be loaded"),
            "{err}"
        );
        let args = std::fs::read_to_string(capture).unwrap();
        let args: Vec<_> = args.lines().collect();
        assert_eq!(
            &args[..4],
            [
                "--disable-warning=ExperimentalWarning",
                keeper.to_str().unwrap(),
                "--probe",
                "--dir"
            ]
        );
        assert!(Path::new(args[4]).is_absolute());
        assert!(
            !Path::new(args[4]).exists(),
            "temporary probe folder must be removed on refusal"
        );
    }

    #[cfg(unix)]
    #[test]
    fn missing_probe_executes_empty_script_but_old_nodes_never_run_it() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("state-keeper.js");
        let node = script(
            dir.path(),
            "if [ \"$1\" = '--version' ]; then echo v22.13.0; elif [ \"$1\" = '-e' ] && [ \"$2\" = '' ]; then exit 0; else exit 99; fi",
        );
        assert_eq!(
            RealRuntimeProbe.check(&node, Some(&missing)),
            Ok("v22.13.0".into())
        );
        let marker = dir.path().join("ran-probe");
        script(
            dir.path(),
            &format!(
                "if [ \"$1\" = '--version' ]; then echo v22.12.9; else /usr/bin/touch '{}'; fi",
                marker.display()
            ),
        );
        std::fs::write(&missing, "fixture").unwrap();
        assert!(RealRuntimeProbe
            .check(&node, Some(&missing))
            .unwrap_err()
            .contains("older than"));
        assert!(!marker.exists());
    }

    #[cfg(unix)]
    #[test]
    fn rejected_version_candidate_never_receives_api_token() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("credential-present");
        let node = script(dir.path(), &format!("if [ \"${{API_TOKEN+x}}\" = x ]; then /usr/bin/touch '{}'; fi\necho v22.12.0", marker.display()));
        let mut environment = Command::new(&node);
        environment.env("API_TOKEN", "fixture-only");
        let error = RealRuntimeProbe.check_in_environment(&node, None, Instant::now() + SELECTION_BUDGET, &environment).unwrap_err();
        assert!(error.contains("older than"));
        assert!(!marker.exists(), "rejected binaries must not see the server credential");
    }

    #[cfg(unix)]
    #[test]
    fn bounded_command_preserves_environment_and_closes_stdin() {
        let output = run_command(
            Command::new("/bin/sh")
                .args([
                    "-c",
                    "read line; printf '%s' \"${NODE_OPTIONS-unset}:${HOME-unset}\"",
                ])
                .env("NODE_OPTIONS", "--bad")
                .env("HOME", "/bad"),
            VERSION_DEADLINE,
        )
        .unwrap();
        assert_eq!(output.stdout, b"--bad:/bad");
    }

    #[cfg(unix)]
    #[test]
    fn command_budget_includes_spawn_time_even_if_child_already_exited() {
        let error = run_with_spawn(
            &mut Command::new("/usr/bin/true"),
            Duration::from_millis(20),
            |cmd| {
                let mut child = cmd.spawn()?;
                child.wait()?;
                std::thread::sleep(Duration::from_millis(40));
                Ok(child)
            },
        ).unwrap_err();
        assert!(error.contains("ran out of time"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn real_probe_limits_version_and_sqlite_to_remaining_selection_time() {
        let dir = tempfile::tempdir().unwrap();
        let keeper = dir.path().join("state-keeper.js");
        std::fs::write(&keeper, "fixture").unwrap();
        let node = script(dir.path(), "/bin/sleep 0.05\nif [ \"$1\" = --version ]; then echo v22.13.0; else echo '{\"ok\":true,\"probe\":1}'; fi");
        for budget in [20, 80] {
            let error = RealRuntimeProbe.check_until(&node, Some(&keeper), Instant::now() + Duration::from_millis(budget)).unwrap_err();
            assert!(error.contains("ran out of time"), "{budget}: {error}");
        }
    }

    #[test]
    fn version_and_sqlite_commands_receive_only_the_time_left() {
        let dir = tempfile::tempdir().unwrap();
        let keeper = dir.path().join("state-keeper.js");
        std::fs::write(&keeper, "fixture").unwrap();
        let until = Instant::now() + Duration::from_secs(1);
        let mut calls = 0;
        let result = check_until_with(Path::new("node"), Some(&keeper), until, |cmd, budget| {
            calls += 1;
            assert!(budget <= Duration::from_secs(1), "command got a fresh budget: {budget:?}");
            if cmd.get_args().any(|arg| arg == "--version") {
                std::thread::sleep(Duration::from_millis(20));
                Ok(output(0, "v22.13.0"))
            } else {
                assert!(budget < Duration::from_millis(990), "probe must use time left after version");
                Ok(output(0, "{\"ok\":true,\"probe\":1}"))
            }
        });
        assert_eq!(result, Ok("v22.13.0".into()));
        assert_eq!(calls, 2);
    }

    #[cfg(unix)]
    #[test]
    fn bounded_command_caps_both_pipes_and_never_waits_for_grandchild_eof() {
        for fd in ["1", "2"] {
            let error = run_command(Command::new("/bin/sh").args(["-c", &format!("i=0; while [ \"$i\" -lt 1100 ]; do i=$((i+1)); printf '0123456789012345678901234567890123456789012345678901234567890123456789' >&{fd}; done")]), VERSION_DEADLINE).unwrap_err();
            assert!(error.contains("64 KB"), "{error}");
        }
        let start = Instant::now();
        let output = run_command(
            Command::new("/bin/sh").args(["-c", "(/bin/sleep 2) & printf done"]),
            VERSION_DEADLINE,
        )
        .unwrap();
        assert_eq!(output.stdout, b"done");
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[cfg(unix)]
    #[test]
    fn bounded_command_timeout_kills_and_reaps_its_child() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let start = Instant::now();
        let err = run_command(
            Command::new("/bin/sh").args([
                "-c",
                &format!("echo $$ > '{}'; exec /bin/sleep 30", pid_file.display()),
            ]),
            Duration::from_secs(1),
        )
        .unwrap_err();
        assert!(err.contains("ran out of time"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(10));
        let pid: i32 = std::fs::read_to_string(pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_eq!(
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
}
