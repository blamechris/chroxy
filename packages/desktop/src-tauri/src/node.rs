use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::runtime_probe::{run_lookup, RuntimeProbe};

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

pub fn install_step() -> &'static str {
    if cfg!(target_os = "macos") {
        "brew upgrade node@22 (or nvm install 22)"
    } else if cfg!(windows) {
        "winget upgrade OpenJS.NodeJS.LTS"
    } else {
        "nvm install 22"
    }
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

pub fn candidates() -> Vec<PathBuf> {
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
    if let Ok(output) = run_lookup(Command::new(lookup).arg("node")) {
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
    let mut failures = Vec::new();
    for path in candidates {
        match probe.check(&path, keeper) {
            Ok(_) => return Ok(path),
            Err(e) => failures.push(format!("{}: {}", path.display(), e)),
        }
    }
    Err(format!("Could not find {} with the built-in node:sqlite module working. To fix: {}, then choose a Node.js under Settings → Node.js path, or clear that setting.{}",
        NODE_RANGE_TEXT, install_step(),
        if failures.is_empty() { " No Node.js candidates were found.".into() } else { format!("\nCandidates checked:\n{}", failures.join("\n")) }))
}

pub fn resolve_node22(keeper: Option<&Path>, probe: &dyn RuntimeProbe) -> Result<PathBuf, String> {
    resolve_with(candidates(), keeper, probe)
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
}
