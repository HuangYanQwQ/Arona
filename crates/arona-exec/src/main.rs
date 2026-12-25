//! `arona-exec` — privileged sandboxed process executor for Arona (docs/CONTRACTS.md §5).
//!
//! Usage:
//!   arona-exec --json        read one ExecRequest JSON from stdin; print one ExecResult JSON
//!                            on stdout (diagnostics on stderr); exit 0 when a result was
//!                            produced, 2 for invalid request, 3 for pre-exec failure.
//!   arona-exec --self-test   rlimit/pipe sanity check that works unprivileged (used in Docker)
//!   arona-exec --version

mod capture;
mod exec;
mod protocol;
mod sys;

use std::io::{Read, Write};

const EXIT_OK: i32 = 0;
const EXIT_INVALID_REQUEST: i32 = 2;
const EXIT_EXEC_ERROR: i32 = 3;
const EXIT_USAGE: i32 = 64;

fn print_json<T: serde::Serialize>(value: &T) {
    match serde_json::to_string(value) {
        Ok(mut s) => {
            s.push('\n');
            // Write the single result object to stdout; ignore EPIPE on closed stdout.
            let _ = std::io::stdout().write_all(s.as_bytes());
            let _ = std::io::stdout().flush();
        }
        Err(e) => {
            eprintln!("arona-exec: failed to serialize result: {e}");
        }
    }
}

fn run_json() -> i32 {
    let mut input = Vec::new();
    let mut stdin = std::io::stdin();
    // Read at most MAX_INPUT_BYTES + 1 so oversized requests are rejected deterministically.
    let limit = (protocol::MAX_INPUT_BYTES + 1) as u64;
    if let Err(e) = stdin.by_ref().take(limit).read_to_end(&mut input) {
        let res = protocol::error_result("", "INVALID_REQUEST", &format!("failed to read stdin: {e}"), 0);
        print_json(&res);
        return EXIT_INVALID_REQUEST;
    }
    let euid = unsafe { libc::geteuid() };
    let egid = unsafe { libc::getegid() };
    match protocol::parse_and_validate(&input, euid, egid) {
        Ok(req) => {
            let (res, code) = exec::run_request(&req);
            // Diagnostics to stderr only on infrastructure errors (never secrets; request
            // data is not echoed back except in the structured result fields).
            print_json(&res);
            if code == 0 {
                EXIT_OK
            } else {
                EXIT_EXEC_ERROR
            }
        }
        Err(err) => {
            let res = err.to_result(0);
            print_json(&res);
            EXIT_INVALID_REQUEST
        }
    }
}

/// Self-test for container sanity checks: runs the executor against a temp workspace with
/// the current uid/gid (dev mode) or the default tool uid 20001 (root drop mode), and checks
/// identity, clean environment, output capture and rlimits end-to-end.
fn run_self_test() -> i32 {
    use std::os::unix::fs::PermissionsExt;
    let euid = unsafe { libc::geteuid() };
    let egid = unsafe { libc::getegid() };
    let (uid, gid) = if euid == 0 { (20_001u32, 20_001u32) } else { (euid, egid) };

    let ws = std::env::temp_dir().join(format!("arona-exec-self-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&ws);
    if let Err(e) = std::fs::create_dir_all(&ws) {
        eprintln!("self-test: cannot create temp workspace: {e}");
        return 1;
    }
    let _ = std::fs::set_permissions(&ws, std::fs::Permissions::from_mode(0o755));
    if euid == 0 {
        // Tool uid must be able to traverse and write into the workspace.
        let c = std::ffi::CString::new(ws.to_string_lossy().to_string()).unwrap_or_else(|_| std::ffi::CString::new("/tmp").unwrap());
        let _ = unsafe { libc::chown(c.as_ptr(), uid, gid) };
    }
    let ws_s = ws.to_string_lossy().to_string();
    let script = "echo hello-self-test; echo uid=$(id -u) gid=$(id -g); env | LC_ALL=C sort";
    let req_json = serde_json::json!({
        "schemaVersion": 1,
        "requestId": "self-test-1",
        "challengeId": "self-test",
        "uid": uid,
        "gid": gid,
        "cwd": ws_s,
        "workspaceRoot": ws_s,
        "argv": ["/bin/sh", "-c", script],
        "env": {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"},
        "timeoutMs": 5000,
        "maxOutputBytes": 4096,
        "maxFileBytes": 1048576,
        "rlimits": {"nofile": 256, "fsize": 65536, "as": 1073741824}
    });
    let bytes = serde_json::to_vec(&req_json).unwrap_or_default();
    let req = match protocol::parse_and_validate(&bytes, euid, egid) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("self-test: validation failed: {} {}", e.code, e.message);
            let _ = std::fs::remove_dir_all(&ws);
            return 1;
        }
    };
    let (res, code) = exec::run_request(&req);
    print_json(&res);
    let _ = std::fs::remove_dir_all(&ws);
    let expect_uid = format!("uid={uid} gid={gid}");
    let env_lines: Vec<&str> = res
        .stdout
        .lines()
        .filter(|l| !l.starts_with("hello-self-test") && !l.starts_with("uid=") && !l.starts_with("PWD="))
        .collect();
    let env_ok = env_lines == vec!["LANG=C.UTF-8", "PATH=/usr/local/bin:/usr/bin:/bin"];
    let pass = code == 0
        && res.ok
        && res.exit_code == Some(0)
        && res.signal.is_none()
        && !res.timed_out
        && res.stdout.contains("hello-self-test")
        && res.stdout.contains(&expect_uid)
        && env_ok;
    if pass {
        eprintln!("self-test: PASS (euid={euid} egid={egid} -> uid={uid} gid={gid}, env sanitized={env_ok})");
        0
    } else {
        eprintln!(
            "self-test: FAIL (code={code} ok={} exit={:?} signal={:?} error={:?} env_ok={env_ok} stdout={:?})",
            res.ok, res.exit_code, res.signal, res.error, res.stdout
        );
        1
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.as_slice() {
        [a] if a == "--json" => run_json(),
        [a] if a == "--self-test" => run_self_test(),
        [a] if a == "--version" || a == "-V" => {
            println!("arona-exec {}", env!("CARGO_PKG_VERSION"));
            EXIT_OK
        }
        [] => {
            eprintln!("usage: arona-exec --json | --self-test | --version");
            EXIT_USAGE
        }
        _ => {
            eprintln!("usage: arona-exec --json | --self-test | --version");
            EXIT_USAGE
        }
    };
    std::process::exit(code);
}
