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

/// Keep Node startup options identical in probes and server commands.
pub fn apply_node_options(cmd: &mut Command) {
    match std::env::var_os("NODE_OPTIONS") {
        Some(value) => { cmd.env("NODE_OPTIONS", value); }
        None => { cmd.env_remove("NODE_OPTIONS"); }
    }
}

pub fn remaining(until: Instant) -> Result<Duration, String> {
    until.checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| "The Node.js check ran out of time. Try again.".into())
}

/// No blocking readers; only Node startup options survive the cleared environment.
pub fn run_command(cmd: &mut Command, deadline: Duration) -> Result<Output, String> {
    run_with_path(cmd, deadline, None)
}

pub(crate) fn run_lookup(cmd: &mut Command, until: Instant) -> Result<Output, String> {
    run_with_path(cmd, VERSION_DEADLINE.min(remaining(until)?), std::env::var_os("PATH").as_deref())
}

fn run_with_path(
    cmd: &mut Command,
    deadline: Duration,
    path: Option<&std::ffi::OsStr>,
) -> Result<Output, String> {
    run_with_spawn(cmd, deadline, path, Command::spawn)
}

fn run_with_spawn(
    cmd: &mut Command,
    deadline: Duration,
    path: Option<&std::ffi::OsStr>,
    spawn: impl FnOnce(&mut Command) -> io::Result<std::process::Child>,
) -> Result<Output, String> {
    let start = Instant::now();
    cmd.env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        for key in ["SystemRoot", "windir"] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
    }
    if let Some(path) = path {
        cmd.env("PATH", path);
    }
    apply_node_options(cmd);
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
    let _ = child.kill();
    let _ = child.wait();
    result
}

pub trait RuntimeProbe {
    /// Missing keeper means a pre-A1 installation: check only the version.
    fn check(&self, node: &Path, keeper: Option<&Path>) -> Result<String, String>;
    fn check_until(&self, node: &Path, keeper: Option<&Path>, until: Instant) -> Result<String, String> {
        remaining(until)?;
        let result = self.check(node, keeper);
        remaining(until)?;
        result
    }
}

pub struct RealRuntimeProbe;

pub fn refusal(node: &Path, version: Option<&str>, reason: &str) -> String {
    format!(
        "Chroxy cannot use the Node.js at `{}` (`{}`). It needs {}, with the built-in node:sqlite module working. {}",
        node.display(), version.unwrap_or("version unknown"), crate::node::NODE_RANGE_TEXT,
        reason
    )
}

fn classify(output: &Output) -> Result<(), String> {
    let text = std::str::from_utf8(&output.stdout)
        .map_err(|_| "The check printed something unexpected.".to_string())?;
    if text.trim().lines().count() != 1 {
        return Err("The check printed something unexpected.".into());
    }
    let value: serde_json::Value = serde_json::from_str(text.trim())
        .map_err(|_| "The check printed something unexpected.".to_string())?;
    if output.status.success() && value["ok"] == true && value["probe"] == 1 {
        return Ok(());
    }
    let reason = match output.status.code() {
        Some(3) => "Its node:sqlite module could not be loaded.",
        Some(4) => "It could not take an exclusive SQLite lock in a temporary folder.",
        Some(5) => "It could not write a test file in a temporary folder.",
        _ => "The check printed something unexpected.",
    };
    let detail = value["detail"].as_str().filter(|s| !s.is_empty());
    Err(match detail {
        Some(d) => format!("{reason} ({d})"),
        None => reason.into(),
    })
}

impl RuntimeProbe for RealRuntimeProbe {
    fn check(&self, node: &Path, keeper: Option<&Path>) -> Result<String, String> {
        self.check_until(node, keeper, Instant::now() + SELECTION_BUDGET)
    }

    fn check_until(&self, node: &Path, keeper: Option<&Path>, until: Instant) -> Result<String, String> {
        check_until_with(node, keeper, until, run_command)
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
    if !output.status.success() || !crate::node::satisfies_range(&version) {
        return Err(refusal(
            node,
            Some(&version),
            "This version is older than that or is not a stable Node.js version.",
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
        let dir = tempfile::tempdir().map_err(|e| {
            refusal(
                node,
                Some(&version),
                &format!("It could not create a temporary folder ({e})."),
            )
        })?;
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
            (0, "{\"ok\":true,\"probe\":1}\n{}"),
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
    fn missing_probe_is_range_only_but_old_nodes_never_run_probe() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("state-keeper.js");
        let node = script(
            dir.path(),
            "if [ \"$1\" = '--version' ]; then echo v22.13.0; else exit 99; fi",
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
    fn bounded_command_clears_env_and_closes_stdin() {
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
        let options = std::env::var("NODE_OPTIONS").unwrap_or_else(|_| "unset".into());
        assert_eq!(output.stdout, format!("{options}:unset").as_bytes());
    }

    #[cfg(unix)]
    #[test]
    fn command_budget_includes_spawn_time_even_if_child_already_exited() {
        let error = run_with_spawn(
            &mut Command::new("/usr/bin/true"),
            Duration::from_millis(20),
            None,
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
            let error = run_command(Command::new("/bin/sh").args(["-c", &format!("while :; do printf '0123456789012345678901234567890123456789012345678901234567890123456789' >&{fd}; done")]), VERSION_DEADLINE).unwrap_err();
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
                &format!("echo $$ > '{}'; exec /bin/sleep 1", pid_file.display()),
            ]),
            Duration::from_millis(150),
        )
        .unwrap_err();
        assert!(err.contains("ran out of time"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(2));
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
