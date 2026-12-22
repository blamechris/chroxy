//! Drift detector: keep the three Tauri-command lists in lockstep.
//!
//! Adding a `#[tauri::command]` requires touching three sites in lockstep:
//!
//!   1. `src/lib.rs` — `tauri::generate_handler![...]` (runtime registration)
//!   2. `build.rs` — `APP_COMMANDS` slice (drives `tauri-build`'s autogen
//!      of `allow-<cmd>` / `deny-<cmd>` permission TOMLs)
//!   3. `capabilities/*.json` — `allow-<cmd>` entries in `permissions`
//!      (grants the webview the right to invoke the command)
//!
//! Missing an entry in (1) makes the command undefined; missing (2) skips
//! the permission TOML; missing (3) causes Tauri 2.11+ to reject the call
//! at runtime with `"Command <name> not allowed by ACL"` — silent until
//! someone tries to invoke it (issue #3741).
//!
//! This test parses all three sources and asserts the command sets match.
//! It is intentionally lo-fi (text scraping, not a Rust parser) so it has
//! zero runtime deps beyond what the crate already pulls in.
//!
//! See issue #3742 for context.

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// Extract the bracketed body of `const APP_COMMANDS: &[&str] = &[ ... ];`
/// from `build.rs` and return the string literals inside as a sorted set.
///
/// We locate the slice body by anchoring on the `= &[` that starts the
/// initializer — not the first `[`, which would land on the `&[&str]` type
/// annotation and produce an empty body.
fn parse_app_commands(build_rs: &str) -> BTreeSet<String> {
    let marker = "const APP_COMMANDS";
    let decl_start = build_rs
        .find(marker)
        .expect("APP_COMMANDS constant not found in build.rs");
    let init = build_rs[decl_start..]
        .find("= &[")
        .expect("`= &[` initializer not found after APP_COMMANDS declaration");
    let body_start = decl_start + init + "= &[".len();
    let close = build_rs[body_start..]
        .find(']')
        .expect("closing `]` not found for APP_COMMANDS slice");
    let body = &build_rs[body_start..body_start + close];
    extract_string_literals(body)
}

/// Extract the body of `tauri::generate_handler![ ... ]` in `src/lib.rs`
/// and return the command identifiers, stripped of `#[cfg(...)]` attributes
/// and whitespace.
fn parse_generate_handler(lib_rs: &str) -> BTreeSet<String> {
    let marker = "generate_handler![";
    let start = lib_rs
        .find(marker)
        .expect("generate_handler! macro not found in src/lib.rs");
    let body_start = start + marker.len();

    // Find the macro's closing `]` by depth-counting — naive find of the
    // first `]` would land inside a nested attribute like
    // `#[cfg(target_os = "macos")]` and silently truncate the list.
    let close = find_matching_close_bracket(&lib_rs[body_start..])
        .expect("closing `]` not found for generate_handler! macro");
    let body = &lib_rs[body_start..body_start + close];

    // Strip `#[cfg(...)]` attributes — they wrap conditional commands like
    // the macOS-only voice handlers but aren't part of the command name.
    let stripped = strip_cfg_attrs(body);

    stripped
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

/// Return the byte offset of the `]` that closes the bracket group `s`
/// starts at depth 1 in (i.e. callers have already consumed the opening
/// `[`). Tracks nested `[`/`]` pairs so nested attributes don't terminate
/// the scan prematurely.
fn find_matching_close_bracket(s: &str) -> Option<usize> {
    let mut depth: i32 = 1;
    for (i, c) in s.char_indices() {
        match c {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}

/// Strip every `#[cfg(...)]` attribute from a snippet, balancing brackets
/// so nested parens inside `cfg(...)` don't confuse the parser.
///
/// Iterates by `char` (not byte) so multi-byte UTF-8 in the input — e.g. an
/// em-dash inside a comment, or a unicode string literal inside a `cfg(...)`
/// attribute — is preserved as-is rather than split into Latin-1 garbage
/// (issue #3992). The `#`/`[`/`]` markers we scan for are all ASCII, so they
/// always sit on char boundaries and never collide with UTF-8 continuation
/// bytes.
fn strip_cfg_attrs(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '#' && i + 1 < chars.len() && chars[i + 1] == '[' {
            // Skip `#[ ... ]`, accounting for nested `[`/`]` pairs.
            let mut depth = 0;
            let mut j = i + 1;
            while j < chars.len() {
                if chars[j] == '[' {
                    depth += 1;
                } else if chars[j] == ']' {
                    depth -= 1;
                    if depth == 0 {
                        j += 1;
                        break;
                    }
                }
                j += 1;
            }
            i = j;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// Pull the `allow-<cmd>` entries from a capability's
/// `permissions` array, dropping the `allow-` prefix and converting kebab
/// to snake case so they line up with command identifiers. Plugin
/// permissions (anything with a `:` like `shell:allow-open` or `core:default`)
/// are filtered out — only bare `allow-*` strings reference our custom
/// commands.
fn parse_capabilities_allow(parsed: &serde_json::Value) -> BTreeSet<String> {
    let perms = parsed
        .get("permissions")
        .and_then(|v| v.as_array())
        .expect("`permissions` array missing from capability");

    perms
        .iter()
        .filter_map(|v| v.as_str().or_else(|| v.get("identifier").and_then(|i| i.as_str())))
        .filter(|s| !s.contains(':')) // skip plugin perms (e.g. `shell:allow-open`)
        .filter_map(|s| s.strip_prefix("allow-"))
        .map(|kebab| kebab.replace('-', "_"))
        .collect()
}

/// Extract every `"..."` literal inside `body`, skipping `//` line comments
/// and `/* ... */` block comments so a quoted string inside a comment is not
/// misread as a real entry. Doesn't handle escape sequences — the snippets
/// we feed it (slice initialisers like `&["foo", "bar"]`) never contain `\"`.
fn extract_string_literals(body: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        // Skip `// ...` line comments.
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Skip `/* ... */` block comments, tracking nesting depth so a
        // valid Rust nested comment like `/* outer /* inner */ "fake" */`
        // doesn't exit at the first `*/` and re-expose `"fake"` as a
        // captured literal — Rust's lexer treats block comments as
        // nestable, so this parser must too.
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth: u32 = 1;
            while i + 1 < bytes.len() && depth > 0 {
                if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            // Unterminated comment: scan to EOF.
            if depth > 0 {
                i = bytes.len();
            }
            continue;
        }
        if bytes[i] == b'"' {
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            // Safe slice: we only matched on the ASCII `"` byte, which never
            // appears inside a UTF-8 multi-byte continuation, so `start..i`
            // always lies on char boundaries.
            let lit = std::str::from_utf8(&bytes[start..i])
                .expect("non-UTF-8 between ASCII quotes — body is not valid UTF-8");
            out.insert(lit.to_string());
            if i < bytes.len() {
                i += 1; // consume closing quote
            }
            continue;
        }
        i += 1;
    }
    out
}

fn read(rel: &str) -> String {
    let path: PathBuf = manifest_dir().join(rel);
    fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {}", path.display(), e))
}

fn diff(label_a: &str, a: &BTreeSet<String>, label_b: &str, b: &BTreeSet<String>) -> String {
    let only_a: Vec<&String> = a.difference(b).collect();
    let only_b: Vec<&String> = b.difference(a).collect();
    if only_a.is_empty() && only_b.is_empty() {
        return String::new();
    }
    let mut msg = String::new();
    if !only_a.is_empty() {
        msg.push_str(&format!(
            "\n  in {label_a} but missing from {label_b}: {only_a:?}"
        ));
    }
    if !only_b.is_empty() {
        msg.push_str(&format!(
            "\n  in {label_b} but missing from {label_a}: {only_b:?}"
        ));
    }
    msg
}

#[test]
fn command_lists_are_in_sync() {
    let build_rs = read("build.rs");
    let lib_rs = read("src/lib.rs");
    let app_commands = parse_app_commands(&build_rs);
    let handler = parse_generate_handler(&lib_rs);
    let mut allow = BTreeSet::new();
    for_each_capability(|_, capability| allow.extend(parse_capabilities_allow(capability)));

    // Sanity: we should find a non-trivial number of commands. If any of
    // the parsers silently returned an empty set (because the source format
    // changed) the equality checks below would falsely pass.
    assert!(
        app_commands.len() >= 5,
        "APP_COMMANDS parser returned suspiciously few entries ({}); parser likely broken",
        app_commands.len()
    );
    assert!(
        handler.len() >= 5,
        "generate_handler! parser returned suspiciously few entries ({}); parser likely broken",
        handler.len()
    );
    assert!(
        allow.len() >= 5,
        "capabilities allow-* parser returned suspiciously few entries ({}); parser likely broken",
        allow.len()
    );

    let mut errors = String::new();
    errors.push_str(&diff(
        "build.rs APP_COMMANDS",
        &app_commands,
        "lib.rs generate_handler!",
        &handler,
    ));
    errors.push_str(&diff(
        "build.rs APP_COMMANDS",
        &app_commands,
        "capabilities/*.json allow-*",
        &allow,
    ));
    errors.push_str(&diff(
        "lib.rs generate_handler!",
        &handler,
        "capabilities/*.json allow-*",
        &allow,
    ));

    if !errors.is_empty() {
        panic!(
            "\nTauri command lists are out of sync (see issue #3742).\n\
             When adding or removing a `#[tauri::command]`, update all three:\n\
               - src/lib.rs       (generate_handler! list)\n\
               - build.rs         (APP_COMMANDS slice)\n\
               - capabilities/*.json (`allow-<cmd>` permission entry)\n\
             Differences detected:{errors}\n"
        );
    }
}

#[test]
fn parsers_self_check() {
    // Guardrails that the helpers behave as expected. These run independent
    // of the source files so the test catches parser regressions even when
    // the real lists happen to be in sync.

    let sample_build = r#"
        const APP_COMMANDS: &[&str] = &[
            "foo",
            "bar_baz",
            // a comment with a "string" must NOT be captured by extract_string_literals
            /* and a /* block comment with "another" */ also must not leak */
            "qux",
        ];
    "#;
    let cmds = parse_app_commands(sample_build);
    // Exact match — `assert!(contains)` previously masked the parser
    // capturing comment-embedded `"string"` and `"another"` as phantom
    // entries (issue #3993).
    let expected_cmds: BTreeSet<String> = ["foo", "bar_baz", "qux"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(
        cmds, expected_cmds,
        "parse_app_commands leaked comment-embedded literals or dropped real ones"
    );

    let sample_lib = r#"
        .invoke_handler(tauri::generate_handler![
            alpha,
            beta,
            #[cfg(target_os = "macos")]
            gamma,
            delta,
        ])
    "#;
    let handlers = parse_generate_handler(sample_lib);
    let expected: BTreeSet<String> = ["alpha", "beta", "gamma", "delta"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(handlers, expected);

    let sample_caps = r#"{
        "permissions": [
            "core:default",
            "shell:allow-open",
            "allow-alpha",
            "allow-beta-thing",
            "allow-gamma"
        ]
    }"#;
    let allow = parse_capabilities_allow(&serde_json::from_str(sample_caps).unwrap());
    let expected: BTreeSet<String> = ["alpha", "beta_thing", "gamma"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(allow, expected);
}

#[test]
fn extract_string_literals_skips_comment_embedded_quotes() {
    // Regression for #3993: a string literal that appears inside a `//` line
    // comment or a `/* ... */` block comment must not be captured. Before
    // the fix, `extract_string_literals` was a naive `"`-toggle that
    // happily slurped any quoted text — including the contents of comments
    // that mentioned a fake command like `// allowed_commands = "fake_cmd"`.
    let body = r#"
        "real_one",
        // allowed_commands = "fake_from_line_comment"
        "real_two",
        /* and "fake_from_block_comment" should also be ignored */
        "real_three",
    "#;
    let lits = extract_string_literals(body);
    let expected: BTreeSet<String> = ["real_one", "real_two", "real_three"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(
        lits, expected,
        "extract_string_literals must skip quoted text inside `//` and `/* */` comments"
    );
}

#[test]
fn extract_string_literals_handles_nested_block_comments() {
    // Regression for the Copilot-flagged hazard on PR #4000: Rust block
    // comments are nestable, so a fixture like `/* outer /* inner */ "fake" */`
    // would, with depth-1 scanning, exit at the first `*/` and capture
    // `"fake"` as a phantom command. The parser must track nesting depth.
    let body = r#"
        "real_a",
        /* outer /* inner with "should_not_leak" */ "fake_in_outer_tail" */
        "real_b",
        /* triply /* nested /* "deep_fake" */ "mid_fake" */ "outer_fake" */
        "real_c",
    "#;
    let lits = extract_string_literals(body);
    let expected: BTreeSet<String> = ["real_a", "real_b", "real_c"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(
        lits, expected,
        "nested block comments leaked literals — parser is not depth-tracking"
    );
}

#[test]
fn extract_string_literals_handles_unterminated_block_comment() {
    // An unterminated `/* ...` should consume to EOF rather than leaking
    // any quoted text inside. Defensive — real source files won't have
    // this, but we don't want a malformed fixture to silently inject
    // phantom entries on a future regression.
    let body = r#"
        "real_one",
        /* unterminated comment with "should_not_leak" and no closer
    "#;
    let lits = extract_string_literals(body);
    let expected: BTreeSet<String> = ["real_one"].iter().map(|s| s.to_string()).collect();
    assert_eq!(
        lits, expected,
        "unterminated block comment leaked literals — should consume to EOF"
    );
}

#[test]
fn strip_cfg_attrs_preserves_multibyte_em_dash() {
    // Em-dash (U+2014) is 3 bytes in UTF-8. The original byte-indexed
    // implementation produced Latin-1 garbage chars; chars()-based
    // iteration must preserve the codepoint intact (issue #3992).
    let input = "alpha,\n// tile across displays \u{2014} including externals\nbeta,";
    let out = strip_cfg_attrs(input);
    assert!(
        out.contains('\u{2014}'),
        "em-dash lost or corrupted by strip_cfg_attrs; got: {out:?}"
    );
    // Surrounding ASCII identifiers must still be intact.
    assert!(out.contains("alpha"), "alpha lost: {out:?}");
    assert!(out.contains("beta"), "beta lost: {out:?}");
    // No replacement chars from accidental Latin-1 conversion.
    assert!(
        !out.contains('\u{FFFD}'),
        "replacement char in output indicates UTF-8 corruption; got: {out:?}"
    );
}

#[test]
fn strip_cfg_attrs_preserves_multibyte_emoji() {
    // Card index dividers (U+1F5C2) is 4 bytes in UTF-8. Same hazard as
    // the em-dash but exercises the 4-byte branch (issue #3992).
    let input = "alpha,\n// window tiling \u{1F5C2}\nbeta,";
    let out = strip_cfg_attrs(input);
    assert!(
        out.contains('\u{1F5C2}'),
        "emoji lost or corrupted by strip_cfg_attrs; got: {out:?}"
    );
    assert!(out.contains("alpha"), "alpha lost: {out:?}");
    assert!(out.contains("beta"), "beta lost: {out:?}");
    assert!(
        !out.contains('\u{FFFD}'),
        "replacement char in output indicates UTF-8 corruption; got: {out:?}"
    );
}

#[test]
fn parse_generate_handler_extracts_identifiers_with_multibyte_in_cfg_string() {
    // Realistic regression fixture for #3992: a multi-byte char appears
    // inside a `#[cfg(...)]` attribute string in the macro body. The
    // original byte-indexed `strip_cfg_attrs` would corrupt downstream
    // char output and could leak garbage bytes that the trim/split/filter
    // pipeline turned into either a missing real command or a phantom
    // identifier — both fail the drift test in misleading ways.
    let sample = "\
        .invoke_handler(tauri::generate_handler![\n\
            alpha,\n\
            #[cfg(feature = \"display \u{2014} tiling \u{1F5C2}\")]\n\
            beta,\n\
            gamma,\n\
        ])\n\
    ";
    let handlers = parse_generate_handler(sample);
    let expected: BTreeSet<String> = ["alpha", "beta", "gamma"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(
        handlers, expected,
        "multi-byte char inside cfg attribute leaked phantom identifiers or dropped real ones"
    );
}

/// Collect every file under `dir`, recursively, the way tauri-build loads
/// `capabilities/**/*`.
fn collect_files(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap_or_else(|e| panic!("cannot read {}: {}", dir.display(), e)) {
        let path = entry.expect("capabilities dir entry").path();
        if path.is_dir() {
            collect_files(&path, out);
        } else {
            out.push(path);
        }
    }
}

/// Check one capability object; returns 1 if it admits remote URLs.
fn check_capability_no_autostart(cap: &serde_json::Value, path: &std::path::Path) -> usize {
    let admits_remote = cap
        .get("remote")
        .and_then(|r| r.get("urls"))
        .and_then(|u| u.as_array())
        .map_or(false, |u| !u.is_empty());
    if !admits_remote {
        return 0;
    }
    let perms = cap
        .get("permissions")
        .and_then(|p| p.as_array())
        .unwrap_or_else(|| panic!("`permissions` array missing from {}", path.display()));
    for p in perms {
        // A permission is either a bare string or `{ "identifier": ... }`.
        let id = p
            .as_str()
            .or_else(|| p.get("identifier").and_then(|i| i.as_str()))
            .unwrap_or_else(|| {
                panic!("unreadable permission entry in {}: {}", path.display(), p)
            });
        assert!(
            id != "autostart" && !id.starts_with("autostart:"),
            "remote-admitting capability in {} grants `{}`; the login item is Rust-only",
            path.display(),
            id
        );
    }
    1
}

fn for_each_capability(mut visit: impl FnMut(&std::path::Path, &serde_json::Value)) {
    let dir = manifest_dir().join("capabilities");
    let mut files = Vec::new();
    collect_files(&dir, &mut files);
    for path in files {
        // A format this test cannot read must fail, never be skipped.
        assert!(
            path.extension().and_then(|e| e.to_str()) == Some("json"),
            "{} is not .json; this test does not parse that format yet, so extend it",
            path.display()
        );
        let text = fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("failed to read {}: {}", path.display(), e));
        let parsed: serde_json::Value = serde_json::from_str(&text)
            .unwrap_or_else(|e| panic!("{} is not valid JSON: {}", path.display(), e));
        // One capability, a list of them, or `{ "capabilities": [...] }`.
        let caps: Vec<&serde_json::Value> = if let Some(arr) = parsed.as_array() {
            arr.iter().collect()
        } else if let Some(arr) = parsed.get("capabilities").and_then(|c| c.as_array()) {
            arr.iter().collect()
        } else {
            vec![&parsed]
        };
        for cap in caps {
            visit(&path, cap);
        }
    }
}

/// The login item is toggled only from Rust (`app.autolaunch()`), so no page
/// should ever be able to reach the autostart plugin over IPC.
#[test]
fn remote_capabilities_do_not_grant_autostart() {
    let mut remote_caps = 0;
    for_each_capability(|path, capability| remote_caps += check_capability_no_autostart(capability, path));
    assert!(
        remote_caps > 0,
        "found no remote-admitting capability; the scan is likely broken"
    );
}
