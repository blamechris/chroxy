use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

use crate::runtime_probe::{remaining, run_lookup, RuntimeProbe, SELECTION_BUDGET};

pub const NODE_RANGE_TEXT: &str = "Node.js 22.13 or later in the 22 line, or 23.4 or later";

pub fn parse_version(version: &str) -> Option<(u64, u64, u64)> {
    let version = version.trim();
    let mut parts = version.strip_prefix('v').unwrap_or(version).split('.');
    let mut next = || {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        part.parse::<u64>().ok()
    };
    let parsed = (next()?, next()?, next()?);
    if parts.next().is_some() {
        None
    } else {
        Some(parsed)
    }
}

pub fn satisfies_range(version: &str) -> bool {
    matches!(parse_version(version), Some((22, minor, _)) if minor >= 13)
        || matches!(parse_version(version), Some((major, minor, _)) if major > 23 || (major == 23 && minor >= 4))
}

pub fn install_step(found: bool) -> &'static str {
    if cfg!(target_os = "macos") {
        if found { "brew upgrade node@22 (or nvm install 22)" } else { "brew install node@22 (or nvm install 22)" }
    } else if cfg!(windows) {
        if found { "winget upgrade OpenJS.NodeJS.LTS" } else { "winget install OpenJS.NodeJS.LTS" }
    } else {
        "nvm install 22"
    }
}

pub fn recovery(custom: bool, found: bool) -> String {
    if custom {
        let path = crate::settings::DesktopSettings::path()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "~/.chroxy/desktop-settings.json".into());
        format!("Change or remove nodePath in {path}. Then reopen Chroxy.")
    } else {
        format!("{} Node.js with {}. Then try again.", if found { "Install or upgrade" } else { "Install" }, install_step(found))
    }
}

pub fn requirement(keeper: Option<&Path>) -> String {
    let capability = if keeper.is_some_and(|p| p.is_file()) { ", with the built-in node:sqlite module working" } else { " and working startup options" };
    format!("Chroxy needs {NODE_RANGE_TEXT}{capability}.")
}

fn sort_versions(paths: &mut [PathBuf]) {
    paths.sort_by_key(|path| {
        let version = path
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(parse_version);
        let group = match version {
            Some((22, _, _)) => 0,
            Some((m, _, _)) if m > 22 => 1,
            _ => 2,
        };
        (group, std::cmp::Reverse(version))
    });
}

fn version_dirs(root: &Path) -> Vec<PathBuf> {
    let mut paths: Vec<_> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    sort_versions(&mut paths);
    paths
}

fn lookup_paths(stdout: &[u8]) -> Vec<PathBuf> {
    String::from_utf8_lossy(stdout)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .collect()
}

pub fn candidates_until(until: Instant) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(unix)]
    {
        candidates.push(PathBuf::from("/opt/homebrew/opt/node@22/bin/node"));
        candidates.push(PathBuf::from("/usr/local/opt/node@22/bin/node"));
        if let Some(home) = dirs::home_dir() {
            candidates.extend(
                version_dirs(&home.join(".nvm/versions/node"))
                    .into_iter()
                    .map(|p| p.join("bin/node")),
            );
        }
        candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
        candidates.push(PathBuf::from("/usr/local/bin/node"));
    }
    #[cfg(windows)]
    {
        if let Some(home) = dirs::home_dir() {
            candidates.extend(
                version_dirs(&home.join("AppData/Roaming/nvm"))
                    .into_iter()
                    .map(|p| p.join("node.exe")),
            );
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("nodejs/node.exe"));
        }
    }
    #[cfg(unix)]
    let lookup = "which";
    #[cfg(windows)]
    let lookup = "where";
    if let Ok(output) = run_lookup(Command::new(lookup).arg("node"), until) {
        candidates.extend(lookup_paths(&output.stdout));
    }
    let mut seen = std::collections::HashSet::new();
    candidates.retain(|p| p.exists() && seen.insert(p.clone()));
    candidates
}

pub fn resolve_with(
    candidates: impl IntoIterator<Item = PathBuf>,
    keeper: Option<&Path>,
    probe: &dyn RuntimeProbe,
) -> Result<PathBuf, String> {
    resolve_with_until(candidates, keeper, probe, Instant::now() + SELECTION_BUDGET)
}

pub fn resolve_with_until(
    candidates: impl IntoIterator<Item = PathBuf>,
    keeper: Option<&Path>,
    probe: &dyn RuntimeProbe,
    until: Instant,
) -> Result<PathBuf, String> {
    remaining(until)?;
    let mut failures = Vec::new();
    for path in candidates {
        remaining(until)?;
        let result = probe.check_until(&path, keeper, until);
        remaining(until)?;
        match result {
            Ok(_) => return Ok(path),
            Err(e) if crate::runtime_probe::is_setup_failure(&e) => return Err(e),
            Err(e) => failures.push(e),
        }
    }
    Err(format!("{} {}{}",
        requirement(keeper), recovery(false, !failures.is_empty()),
        if failures.is_empty() { " No Node.js candidates were found.".into() } else { format!("\nCandidates checked:\n{}", failures.join("\n")) }))
}

pub fn resolve_node22(keeper: Option<&Path>, probe: &dyn RuntimeProbe) -> Result<PathBuf, String> {
    let until = Instant::now() + SELECTION_BUDGET;
    resolve_with_until(candidates_until(until), keeper, probe, until)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_range_and_numeric_sort_cases() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../server/tests/fixtures/node-range-cases.json"
        ))
        .unwrap();
        for case in fixture["satisfies"].as_array().unwrap() {
            let version = case["version"].as_str().unwrap();
            assert_eq!(
                satisfies_range(version),
                case["ok"].as_bool().unwrap(),
                "{version}"
            );
        }
        for pair in fixture["ascending"].as_array().unwrap() {
            assert!(
                parse_version(pair[0].as_str().unwrap()).unwrap()
                    < parse_version(pair[1].as_str().unwrap()).unwrap()
            );
        }
        for invalid in ["+22.13.0", "v22.13.0+build", "v22.13.-1"] {
            assert!(!satisfies_range(invalid));
        }
        assert!(satisfies_range("  v22.13.0 \n"));
    }

    #[test]
    fn sqlite_requirement_is_only_shown_with_an_available_keeper() {
        assert!(!requirement(None).contains("sqlite"));
        let file = tempfile::NamedTempFile::new().unwrap();
        assert!(requirement(Some(file.path())).contains("sqlite"));
    }

    #[test]
    fn newest_22_then_newer_majors_then_others() {
        let mut paths: Vec<_> = [
            "v23.4.0",
            "v22.9.0",
            "v24.0.0",
            "v22.100.0",
            "v22.13.0",
            "v20.0.0",
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect();
        sort_versions(&mut paths);
        assert_eq!(
            paths,
            [
                "v22.100.0",
                "v22.13.0",
                "v22.9.0",
                "v24.0.0",
                "v23.4.0",
                "v20.0.0"
            ]
            .map(PathBuf::from)
        );
    }

    struct Probe(std::cell::RefCell<Vec<PathBuf>>);
    impl RuntimeProbe for Probe {
        fn check(&self, node: &Path, _: Option<&Path>) -> Result<String, String> {
            self.0.borrow_mut().push(node.into());
            if node == Path::new("good") {
                Ok("v22.13.0".into())
            } else {
                Err(format!("{} refused", node.display()))
            }
        }
    }

    #[test]
    fn discovery_tries_every_candidate_until_version_and_probe_pass() {
        let probe = Probe(Default::default());
        let paths = lookup_paths(b"old\r\nno-sqlite\r\ngood\r\nunused\r\n");
        assert_eq!(resolve_with(paths, None, &probe), Ok(PathBuf::from("good")));
        assert_eq!(
            *probe.0.borrow(),
            ["old", "no-sqlite", "good"].map(PathBuf::from)
        );
        let error =
            resolve_with(["old", "no-sqlite"].map(PathBuf::from), None, &probe).unwrap_err();
        assert!(error.contains("old refused") && error.contains("no-sqlite refused"));
    }

    #[test]
    fn recovery_names_real_settings_file_and_install_for_missing_node() {
        let _guard = crate::config::env_lock();
        let custom = recovery(true, true);
        assert!(custom.contains(&crate::settings::DesktopSettings::path().unwrap().display().to_string()));
        assert!(custom.contains("Change or remove nodePath") && custom.contains("reopen Chroxy"));
        assert!(!custom.contains("Settings →"));
        let missing = resolve_with([], None, &Probe(Default::default())).unwrap_err();
        assert!(missing.contains("Install Node.js") && !missing.contains("upgrade"), "{missing}");
        let found = recovery(false, true);
        assert!(found.contains("Install or upgrade") && found.contains("Then try again."));
    }

    #[test]
    fn every_candidate_receives_the_original_selection_deadline() {
        struct BudgetProbe(Instant, std::cell::RefCell<usize>);
        impl RuntimeProbe for BudgetProbe {
            fn check(&self, _: &Path, _: Option<&Path>) -> Result<String, String> {
                panic!("candidate needs the selection deadline")
            }
            fn check_until(&self, _: &Path, _: Option<&Path>, until: Instant) -> Result<String, String> {
                assert_eq!(until, self.0, "candidate must not get a fresh budget");
                *self.1.borrow_mut() += 1;
                Err("fixture refusal".into())
            }
        }
        let until = Instant::now() + SELECTION_BUDGET;
        let probe = BudgetProbe(until, Default::default());
        assert!(resolve_with_until(["first", "second", "third"].map(PathBuf::from), None, &probe, until).is_err());
        assert_eq!(*probe.1.borrow(), 3);
    }

    #[test]
    fn expired_empty_discovery_reports_time_instead_of_missing_node() {
        let until = Instant::now() - std::time::Duration::from_secs(1);
        let error = resolve_with_until([], None, &Probe(Default::default()), until).unwrap_err();
        assert!(error.contains("ran out of time"), "{error}");
    }
}
