use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

const MAX_PREF_BYTES: u64 = 1024;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PermissionMode {
    #[default]
    Approve,
    AcceptEdits,
    Auto,
    Plan,
}

impl PermissionMode {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Approve => "Approve",
            Self::AcceptEdits => "Accept Edits",
            Self::Auto => "Auto",
            Self::Plan => "Plan",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionDefaults {
    default_permission_mode: PermissionMode,
}

pub(crate) fn is_local_dashboard(url: &tauri::Url, port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port_or_known_default() == Some(port)
        && matches!(url.path(), "/dashboard" | "/dashboard/")
        && url.username().is_empty()
        && url.password().is_none()
}

pub(crate) fn read(path: &Path) -> Result<PermissionMode, String> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(PermissionMode::Approve),
        Err(err) => return Err(format!("Could not inspect default permissions: {err}")),
        Ok(metadata) if !metadata.is_file() || metadata.len() > MAX_PREF_BYTES => {
            return Err("Invalid default permissions file".into())
        }
        Ok(_) => {}
    }
    let mut contents = Vec::new();
    File::open(path)
        .and_then(|file| file.take(MAX_PREF_BYTES + 1).read_to_end(&mut contents))
        .map_err(|err| format!("Could not read default permissions: {err}"))?;
    if contents.len() > MAX_PREF_BYTES as usize {
        return Err("Invalid default permissions file".into());
    }
    serde_json::from_slice::<SessionDefaults>(&contents)
        .map(|settings| settings.default_permission_mode)
        .map_err(|_| "Invalid default permissions file".into())
}

/// The native prompt is the write authority. A closed or cancelled prompt
/// leaves the existing file byte for byte intact.
pub(crate) fn save_after_confirmation(
    path: &Path,
    mode: PermissionMode,
    confirmed: bool,
) -> Result<bool, String> {
    if !confirmed {
        return Ok(false);
    }
    let directory = path.parent().ok_or("Could not find settings directory")?;
    fs::create_dir_all(directory)
        .map_err(|err| format!("Could not create settings directory: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = fs::metadata(directory)
            .map_err(|err| format!("Could not inspect settings directory: {err}"))?;
        // SAFETY: geteuid is a read-only syscall with no arguments.
        let uid = unsafe { libc::geteuid() };
        if metadata.uid() != uid || metadata.mode() & 0o022 != 0 {
            return Err("The settings directory must be owned by you and protected from other writers".into());
        }
    }
    let mut temp = tempfile::NamedTempFile::new_in(directory)
        .map_err(|err| format!("Could not create default permissions file: {err}"))?;
    serde_json::to_writer(
        &mut temp,
        &SessionDefaults {
            default_permission_mode: mode,
        },
    )
    .map_err(|err| format!("Could not write default permissions: {err}"))?;
    temp.flush()
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|err| format!("Could not write default permissions: {err}"))?;
    temp.persist(path)
        .map_err(|err| format!("Could not save default permissions: {err}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_exact_host_preference_and_replaces_it() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("session-defaults.json");
        assert_eq!(read(&path).unwrap(), PermissionMode::Approve);
        for (mode, id) in [
            (PermissionMode::Auto, "auto"),
            (PermissionMode::AcceptEdits, "acceptEdits"),
            (PermissionMode::Plan, "plan"),
            (PermissionMode::Approve, "approve"),
        ] {
            assert!(save_after_confirmation(&path, mode, true).unwrap());
            let content = fs::read_to_string(&path).unwrap();
            assert_eq!(content, format!(r#"{{"defaultPermissionMode":"{id}"}}"#));
            assert_eq!(read(&path).unwrap(), mode);
        }
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn cancellation_leaves_preferences_untouched() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("session-defaults.json");
        assert!(!save_after_confirmation(&path, PermissionMode::Auto, false).unwrap());
        assert!(!path.exists());
        let original = b" {\"defaultPermissionMode\":\"plan\"}\n";
        fs::write(&path, original).unwrap();
        assert!(!save_after_confirmation(&path, PermissionMode::Auto, false).unwrap());
        assert_eq!(fs::read(&path).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_write_in_a_directory_other_local_users_can_modify() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        fs::set_permissions(directory.path(), fs::Permissions::from_mode(0o770)).unwrap();
        let path = directory.path().join("session-defaults.json");
        assert!(save_after_confirmation(&path, PermissionMode::Auto, true).is_err());
        assert!(!path.exists());
    }

    #[test]
    fn invalid_preferences_never_read_as_a_mode() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("session-defaults.json");
        for invalid in ["{}", "[]", r#"{"defaultPermissionMode":"unknown"}"#] {
            fs::write(&path, invalid).unwrap();
            assert!(read(&path).is_err());
        }
        fs::write(&path, vec![b' '; (MAX_PREF_BYTES + 1) as usize]).unwrap();
        assert!(read(&path).is_err());
    }

    #[test]
    fn only_the_configured_loopback_dashboard_is_admitted() {
        let allowed = "http://127.0.0.1:8765/dashboard".parse().unwrap();
        assert!(is_local_dashboard(&allowed, 8765));
        for rejected in [
            "http://127.0.0.1:8765/another-page",
            "http://127.0.0.1:8766/dashboard",
            "http://localhost:8765/dashboard",
            "http://192.168.1.1:8765/dashboard",
            "https://127.0.0.1:8765/dashboard",
            "http://someone@127.0.0.1:8765/dashboard",
            "tauri://localhost/",
        ] {
            assert!(!is_local_dashboard(&rejected.parse().unwrap(), 8765));
        }
        let acl: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/session-defaults.json")).unwrap();
        assert_eq!(acl["windows"], serde_json::json!(["main"]));
        assert_eq!(
            acl["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:*"])
        );
        let general: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let general = general["permissions"].as_array().unwrap();
        for permission in acl["permissions"].as_array().unwrap() {
            assert!(!general.contains(permission));
        }
    }
}
