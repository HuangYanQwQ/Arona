//! Core execution engine: fork → isolated child (rlimits, cleared env, uid drop, cwd,
//! setsid, execve) → concurrent pipe draining → wall timeout with SIGTERM→SIGKILL process
//! group escalation → structured result.

use crate::capture::{self, ArtifactFile, DrainOutcome, StreamCapture};
use crate::protocol::{
    error_result, verify_fd_within_root, ArtifactEntry, ExecResult, IdentityMode, ValidatedRequest,
};
use crate::sys;
use std::ffi::CString;
use std::io;
use std::os::unix::io::RawFd;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

/// Child → parent setup-error stages. On a pre-exec failure the child writes a 5-byte
/// record `[stage: u8][errno: i32 native endian]` to the setup pipe and `_exit(127)`.
/// The setup pipe write end is O_CLOEXEC, so a successful exec yields a clean EOF.
const STAGE_SETUP: u8 = 1;
const STAGE_RLIMIT: u8 = 2;
const STAGE_DROP: u8 = 3;
const STAGE_CHDIR: u8 = 4;
const STAGE_SETSID: u8 = 5;
const STAGE_EXEC: u8 = 6;

/// After the child is reaped, how long we keep draining pipes that may still be held open
/// by escaped grandchildren (the process group is SIGKILLed first).
const POST_REAP_DRAIN_MS: u64 = 1_000;
/// After SIGKILL to the group, how long we keep polling for the child to become reapable.
const KILL_WAIT_MS: u64 = 30_000;
/// Fallback max fd to scan when close_range(2) is unavailable.
const FALLBACK_CLOSE_MAX_FD: RawFd = 65_536;

static CAUGHT_SIGNAL: AtomicI32 = AtomicI32::new(0);

fn signal_name(sig: i32) -> &'static str {
    match sig {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGTRAP => "SIGTRAP",
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGUSR2 => "SIGUSR2",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        libc::SIGCHLD => "SIGCHLD",
        libc::SIGCONT => "SIGCONT",
        libc::SIGSTOP => "SIGSTOP",
        libc::SIGTSTP => "SIGTSTP",
        libc::SIGTTIN => "SIGTTIN",
        libc::SIGTTOU => "SIGTTOU",
        libc::SIGURG => "SIGURG",
        libc::SIGXCPU => "SIGXCPU",
        libc::SIGXFSZ => "SIGXFSZ",
        libc::SIGVTALRM => "SIGVTALRM",
        libc::SIGPROF => "SIGPROF",
        libc::SIGWINCH => "SIGWINCH",
        libc::SIGIO => "SIGIO",
        libc::SIGSYS => "SIGSYS",
        _ => "UNKNOWN",
    }
}

extern "C" fn handle_parent_signal(sig: libc::c_int) {
    // Async-signal-safe: single atomic fetch_or.
    let bit = 1i32 << (sig & 31);
    let _ = CAUGHT_SIGNAL.fetch_or(bit, Ordering::SeqCst);
}

fn install_parent_signal_handlers() -> Result<(), io::Error> {
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for s in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGCHLD] {
            libc::sigaddset(&mut set, s);
        }
        let mut old_mask: libc::sigset_t = std::mem::zeroed();
        if libc::sigprocmask(libc::SIG_BLOCK, &set, &mut old_mask) != 0 {
            return Err(io::Error::last_os_error());
        }
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = handle_parent_signal as *const () as usize;
        sa.sa_flags = 0; // no SA_RESTART: poll() must return EINTR promptly on signals
        libc::sigemptyset(&mut sa.sa_mask);
        for s in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGCHLD] {
            if libc::sigaction(s, &sa, std::ptr::null_mut()) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        if libc::sigprocmask(libc::SIG_SETMASK, &old_mask, std::ptr::null_mut()) != 0 {
            return Err(io::Error::last_os_error());
        }
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    Ok(())
}

fn caught_signals() -> i32 {
    CAUGHT_SIGNAL.load(Ordering::SeqCst)
}

fn first_term_signal(bits: i32) -> Option<i32> {
    [libc::SIGTERM, libc::SIGINT, libc::SIGHUP]
        .into_iter()
        .find(|&s| bits & (1 << (s & 31)) != 0)
}

// ---------------------------------------------------------------------------
// Child-side (async-signal-safe; single-threaded process after fork)
// ---------------------------------------------------------------------------

fn child_fail(err_fd: RawFd, stage: u8, errno: i32) -> ! {
    let mut buf = [0u8; 5];
    buf[0] = stage;
    buf[1..5].copy_from_slice(&errno.to_ne_bytes());
    unsafe {
        let _ = libc::write(err_fd, buf.as_ptr() as *const libc::c_void, buf.len());
        libc::_exit(127)
    }
}

/// Mark every fd >= 3 as close-on-exec. Uses close_range(2) when available, falling back
/// to a bounded fcntl scan.
fn cloexec_all_high_fds() {
    if sys::close_range_cloexec(3) {
        return;
    }
    for fd in 3..FALLBACK_CLOSE_MAX_FD {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if flags >= 0 {
            unsafe {
                libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
        }
    }
}

fn apply_rlimits(req: &ValidatedRequest, err_fd: RawFd) {
    let set_one = |resource: libc::__rlimit_resource_t, value: Option<u64>| -> Result<(), i32> {
        let Some(v) = value else { return Ok(()) };
        let mut cur = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        if unsafe { libc::getrlimit(resource, &mut cur) } != 0 {
            return Err(io::Error::last_os_error().raw_os_error().unwrap_or(0));
        }
        if cur.rlim_max != libc::RLIM_INFINITY && (v as libc::rlim_t) > cur.rlim_max {
            return Err(libc::EPERM);
        }
        let rl = libc::rlimit {
            rlim_cur: v as libc::rlim_t,
            rlim_max: v as libc::rlim_t,
        };
        if unsafe { libc::setrlimit(resource, &rl) } != 0 {
            return Err(io::Error::last_os_error().raw_os_error().unwrap_or(0));
        }
        Ok(())
    };
    if let Err(e) = set_one(libc::RLIMIT_FSIZE, Some(req.rlimits.fsize)) {
        child_fail(err_fd, STAGE_RLIMIT, e);
    }
    if let Err(e) = set_one(libc::RLIMIT_NOFILE, req.rlimits.nofile) {
        child_fail(err_fd, STAGE_RLIMIT, e);
    }
    // RLIMIT_NPROC is accounted per real UID, not per process: in dev mode (running as the
    // interpreter/owner UID that already has many processes) a small requested value would
    // prevent fork() at all, so apply the request only when dropping privileges to a dedicated
    // tool UID in root mode. In dev mode leave the inherited limit unchanged.
    if matches!(req.identity, crate::protocol::IdentityMode::Drop { .. }) {
        if let Err(e) = set_one(libc::RLIMIT_NPROC, req.rlimits.nproc) {
            child_fail(err_fd, STAGE_RLIMIT, e);
        }
    }
}

/// Apply RLIMIT_AS immediately before exec (after env/argv allocations) so a tight address-space
/// limit cannot abort the Rust child during setup; failures still report RLIMIT_FAILED.
fn apply_address_space_limit(req: &ValidatedRequest, err_fd: RawFd) {
    let Some(v) = req.rlimits.as_limit else { return };
    let mut cur = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    if unsafe { libc::getrlimit(libc::RLIMIT_AS, &mut cur) } != 0 {
        child_fail(err_fd, STAGE_RLIMIT, io::Error::last_os_error().raw_os_error().unwrap_or(0));
    }
    if cur.rlim_max != libc::RLIM_INFINITY && (v as libc::rlim_t) > cur.rlim_max {
        child_fail(err_fd, STAGE_RLIMIT, libc::EPERM);
    }
    let rl = libc::rlimit { rlim_cur: v as libc::rlim_t, rlim_max: v as libc::rlim_t };
    if unsafe { libc::setrlimit(libc::RLIMIT_AS, &rl) } != 0 {
        child_fail(err_fd, STAGE_RLIMIT, io::Error::last_os_error().raw_os_error().unwrap_or(0));
    }
}

/// Resolve a bare command name against the request env PATH (execvp semantics without
/// relying on the parent's environment) and execve it. Returns errno on failure.
fn exec_target(
    argv0: &str,
    env_path: Option<&str>,
    arg_ptrs: &[*const libc::c_char],
    env_ptrs: &[*const libc::c_char],
) -> i32 {
    if argv0.contains('/') {
        let c = match CString::new(argv0.as_bytes()) {
            Ok(c) => c,
            Err(_) => return libc::EINVAL,
        };
        unsafe {
            libc::execve(c.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
        }
        return io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
    }
    let default_path = "/bin:/usr/bin";
    let path = env_path.unwrap_or(default_path);
    let mut saw_eacces = false;
    let mut last_errno = libc::ENOENT;
    for dir in path.split(':') {
        let dir = if dir.is_empty() { "." } else { dir };
        let candidate = if dir.ends_with('/') {
            format!("{dir}{argv0}")
        } else {
            format!("{dir}/{argv0}")
        };
        let Ok(c) = CString::new(candidate.as_bytes()) else { continue };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::stat(c.as_ptr(), &mut st) } != 0 {
            last_errno = io::Error::last_os_error().raw_os_error().unwrap_or(last_errno);
            if last_errno == libc::ENOENT || last_errno == libc::ENOTDIR || last_errno == libc::ELOOP {
                last_errno = libc::ENOENT;
            }
            continue;
        }
        let mode = st.st_mode;
        if (mode & libc::S_IFMT) != libc::S_IFREG {
            continue;
        }
        if (mode & 0o111) == 0 {
            saw_eacces = true;
            continue;
        }
        unsafe {
            libc::execve(c.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
        }
        let e = io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
        match e {
            libc::ENOENT | libc::ENOTDIR => {
                last_errno = libc::ENOENT;
                continue;
            }
            libc::EACCES => {
                saw_eacces = true;
                continue;
            }
            libc::ENOEXEC => {
                // POSIX execvp semantics: a file that is executable but not a recognized
                // binary is run with /bin/sh.
                if let Err(shell_errno) = exec_sh_fallback(c.as_ptr(), arg_ptrs, env_ptrs) {
                    return shell_errno;
                }
                last_errno = libc::ENOEXEC;
                continue;
            }
            other => return other,
        }
    }
    if saw_eacces {
        libc::EACCES
    } else {
        last_errno
    }
}

/// POSIX execvp fallback for ENOEXEC: exec /bin/sh with the script path prefixed to argv.
fn exec_sh_fallback(
    script: *const libc::c_char,
    arg_ptrs: &[*const libc::c_char],
    env_ptrs: &[*const libc::c_char],
) -> Result<(), i32> {
    let sh = c"/bin/sh";
    // New argv = ["/bin/sh", script, original argv[1..], NULL]
    let mut sh_argv: Vec<*const libc::c_char> = Vec::with_capacity(arg_ptrs.len() + 1);
    sh_argv.push(sh.as_ptr());
    sh_argv.push(script);
    for p in arg_ptrs.iter().skip(1) {
        // arg_ptrs includes a trailing NULL; skip it and append NULL at the end.
        if p.is_null() {
            break;
        }
        sh_argv.push(*p);
    }
    sh_argv.push(std::ptr::null());
    unsafe {
        libc::execve(sh.as_ptr(), sh_argv.as_ptr(), env_ptrs.as_ptr());
    }
    Err(io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO))
}

/// Execute in the forked child. Never returns.
fn child_main(req: &ValidatedRequest, cwd_fd: RawFd, out_w: RawFd, err_w: RawFd, setup_w: RawFd) -> ! {
    // Reset signal dispositions/mask to defaults for the child.
    unsafe {
        let mut empty: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut empty);
        libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut());
        for s in [
            libc::SIGTERM,
            libc::SIGINT,
            libc::SIGHUP,
            libc::SIGCHLD,
            libc::SIGPIPE,
            libc::SIGQUIT,
            libc::SIGTTIN,
            libc::SIGTTOU,
        ] {
            libc::signal(s, libc::SIG_DFL);
        }
    }
    // Keep a dedicated CLOEXEC setup-error fd at >= 10 so later fd operations never collide.
    let setup_fd = unsafe { libc::fcntl(setup_w, libc::F_DUPFD_CLOEXEC, 10) };
    let setup_fd = if setup_fd >= 0 { setup_fd } else { setup_w };

    // Wire stdin=/dev/null, stdout=pipe write, stderr=pipe write.
    unsafe {
        let null_fd = libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC);
        if null_fd < 0 {
            child_fail(setup_fd, STAGE_SETUP, io::Error::last_os_error().raw_os_error().unwrap_or(0));
        }
        if libc::dup2(null_fd, 0) < 0 || libc::dup2(out_w, 1) < 0 || libc::dup2(err_w, 2) < 0 {
            child_fail(setup_fd, STAGE_SETUP, io::Error::last_os_error().raw_os_error().unwrap_or(0));
        }
        // std fds must not be CLOEXEC; setup pipe stays CLOEXEC.
        let _ = libc::fcntl(0, libc::F_SETFD, 0);
        let _ = libc::fcntl(1, libc::F_SETFD, 0);
        let _ = libc::fcntl(2, libc::F_SETFD, 0);
        let _ = libc::fcntl(setup_fd, libc::F_SETFD, libc::FD_CLOEXEC);
    }

    // 1) rlimits (before privilege drop; RLIMIT_NPROC is checked against the new UID on
    //    setuid, so lowering it before setresuid is required for NPROC enforcement).
    apply_rlimits(req, setup_fd);

    // 2) Build the minimal environment from the validated request map only (BTreeMap: sorted,
    //    deterministic). No inherited environment reaches the child: we never read it and we
    //    replace libc's `environ` pointer before exec.
    let mut env_strings: Vec<CString> = Vec::with_capacity(req.env.len());
    for (k, v) in &req.env {
        match CString::new(format!("{k}={v}")) {
            Ok(c) => env_strings.push(c),
            Err(_) => child_fail(setup_fd, STAGE_SETUP, libc::EINVAL),
        }
    }
    let mut env_ptrs: Vec<*const libc::c_char> = env_strings.iter().map(|s| s.as_ptr()).collect();
    env_ptrs.push(std::ptr::null());
    unsafe {
        libc::environ = env_ptrs.as_ptr() as *mut *mut libc::c_char;
    }

    // 3) Drop privileges (root mode only): setgroups(0) → setresgid → setresuid, then verify.
    match req.identity {
        IdentityMode::Drop { uid, gid } => unsafe {
            if libc::setgroups(0, std::ptr::null()) != 0 {
                child_fail(setup_fd, STAGE_DROP, io::Error::last_os_error().raw_os_error().unwrap_or(0));
            }
            if libc::setresgid(gid, gid, gid) != 0 {
                child_fail(setup_fd, STAGE_DROP, io::Error::last_os_error().raw_os_error().unwrap_or(0));
            }
            if libc::setresuid(uid, uid, uid) != 0 {
                child_fail(setup_fd, STAGE_DROP, io::Error::last_os_error().raw_os_error().unwrap_or(0));
            }
            if libc::getuid() != uid || libc::geteuid() != uid || libc::getgid() != gid || libc::getegid() != gid {
                child_fail(setup_fd, STAGE_DROP, libc::EPERM);
            }
            let (mut r, mut e, mut s) = (0 as libc::uid_t, 0 as libc::uid_t, 0 as libc::uid_t);
            if libc::getresuid(&mut r, &mut e, &mut s) == 0 && (r != uid || e != uid || s != uid) {
                child_fail(setup_fd, STAGE_DROP, libc::EPERM);
            }
            let (mut gr, mut ge, mut gs) = (0 as libc::gid_t, 0 as libc::gid_t, 0 as libc::gid_t);
            if libc::getresgid(&mut gr, &mut ge, &mut gs) == 0 && (gr != gid || ge != gid || gs != gid) {
                child_fail(setup_fd, STAGE_DROP, libc::EPERM);
            }
            // Must be impossible to regain root or add supplementary groups.
            if libc::setuid(0) == 0 || libc::geteuid() == 0 || libc::setgroups(0, std::ptr::null()) == 0 {
                child_fail(setup_fd, STAGE_DROP, libc::EPERM);
            }
        },
        IdentityMode::Dev => {
            if unsafe { libc::geteuid() } != req.uid || unsafe { libc::getegid() } != req.gid {
                child_fail(setup_fd, STAGE_DROP, libc::EPERM);
            }
        }
    }

    // 4) chdir to the pinned canonical cwd via fchdir, then verify getcwd matches the
    //    validated realpath (defends against a rename race between validation and fork).
    unsafe {
        if libc::fchdir(cwd_fd) != 0 {
            child_fail(setup_fd, STAGE_CHDIR, io::Error::last_os_error().raw_os_error().unwrap_or(0));
        }
        // Verify the directory we landed in is the validated realpath. If getcwd() cannot
        // return a path (e.g. an ancestor is not traversable by the dropped UID and the
        // kernel offers no /proc fallback), rely on the parent's /proc/self/fd check of the
        // pinned dir fd; a *mismatch* (rename race) is always fatal.
        let mut got = [0u8; 4096];
        let p = libc::getcwd(got.as_mut_ptr() as *mut libc::c_char, got.len());
        if !p.is_null() {
            let got_len = libc::strlen(p);
            let expected = req.cwd_real.as_os_str().as_encoded_bytes();
            if got_len != expected.len() || &got[..got_len] != expected {
                child_fail(setup_fd, STAGE_CHDIR, libc::EAGAIN);
            }
        }
    }

    // 5) New session + process group: pgid == pid, no controlling tty.
    unsafe {
        if libc::setsid() < 0 {
            child_fail(setup_fd, STAGE_SETSID, io::Error::last_os_error().raw_os_error().unwrap_or(0));
        }
    }

    // Close-on-exec all inherited fds >= 3 (pipe read ends, artifact files, cwd fd, dir fd,
    // extra setup pipe ends). setup_fd is CLOEXEC and closes automatically on a successful exec.
    cloexec_all_high_fds();
    unsafe {
        let _ = libc::fcntl(setup_fd, libc::F_SETFD, libc::FD_CLOEXEC);
    }

    // 6) exec. argv[0] with '/' is an absolute path (validated); bare names resolve via the
    //    request env's PATH. argv[0] passed to the program stays exactly as requested.
    let mut arg_strings: Vec<CString> = Vec::with_capacity(req.argv.len());
    for a in &req.argv {
        match CString::new(a.as_bytes()) {
            Ok(c) => arg_strings.push(c),
            Err(_) => child_fail(setup_fd, STAGE_EXEC, libc::EINVAL),
        }
    }
    let mut arg_ptrs: Vec<*const libc::c_char> = arg_strings.iter().map(|s| s.as_ptr()).collect();
    arg_ptrs.push(std::ptr::null());

    // Prevent setuid/file-capability elevation on the exec'd program. Fail closed: if the
    // kernel refuses PR_SET_NO_NEW_PRIVS, do not exec a potentially leaking process.
    if let Err(e) = sys::prctl_set(sys::PR_SET_NO_NEW_PRIVS, 1) {
        child_fail(setup_fd, STAGE_EXEC, e);
    }

    // Apply RLIMIT_AS only after all Rust-side setup allocations, immediately before execve.
    apply_address_space_limit(req, setup_fd);

    let errno = exec_target(&req.argv[0], req.env.get("PATH").map(|s| s.as_str()), &arg_ptrs, &env_ptrs);
    child_fail(setup_fd, STAGE_EXEC, errno);
}

// ---------------------------------------------------------------------------
// Parent-side helpers
// ---------------------------------------------------------------------------

fn make_pipe() -> io::Result<(RawFd, RawFd)> {
    let mut fds = [0 as libc::c_int; 2];
    let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((fds[0], fds[1]))
}

fn close_fd(fd: RawFd) {
    if fd >= 0 {
        unsafe {
            libc::close(fd);
        }
    }
}

fn open_cwd_fd(cwd_real: &std::path::Path, workspace_real: &std::path::Path) -> Result<RawFd, (&'static str, String)> {
    let c = CString::new(cwd_real.as_os_str().as_encoded_bytes())
        .map_err(|_| ("INVALID_CWD", "cwd contains NUL".to_string()))?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let fd = unsafe { libc::open(c.as_ptr(), flags) };
    if fd < 0 {
        let e = io::Error::last_os_error();
        return Err(("INVALID_CWD", format!("cannot open validated cwd: {e}")));
    }
    // Re-verify via /proc/self/fd that the opened directory is still within workspaceRoot.
    if !verify_fd_within_root(fd, workspace_real) {
        close_fd(fd);
        return Err((
            "CWD_OUTSIDE_WORKSPACE",
            "opened cwd directory resolved outside workspaceRoot (TOCTOU escape rejected)".to_string(),
        ));
    }
    Ok(fd)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    Running,
    /// SIGTERM sent to the process group; SIGKILL at `deadline`.
    Terminating { deadline: Instant },
    /// SIGKILL sent; waiting for the child to die/reap until `deadline`.
    KillWait { deadline: Instant },
}

fn errno_desc(errno: i32) -> String {
    let msg = io::Error::from_raw_os_error(errno);
    format!("{msg} (errno {errno})")
}

fn stage_error(stage: u8, errno: i32) -> (&'static str, String) {
    let ename = errno_desc(errno);
    match stage {
        STAGE_SETUP => ("EXEC_FAILED", format!("child setup failed: {ename}")),
        STAGE_RLIMIT => ("RLIMIT_FAILED", format!("failed to apply resource limits: {ename}")),
        STAGE_DROP => ("PRIVILEGE_DROP_FAILED", format!("failed to drop privileges: {ename}")),
        STAGE_CHDIR => ("CHDIR_FAILED", format!("failed to chdir to validated cwd: {ename}")),
        STAGE_SETSID => ("EXEC_FAILED", format!("setsid failed: {ename}")),
        STAGE_EXEC => ("EXEC_FAILED", format!("exec failed: {ename}")),
        _ => ("EXEC_FAILED", format!("unknown child failure stage {stage}: {ename}")),
    }
}

/// Send a signal to the child's process group (pgid == child pid once setsid succeeded),
/// falling back to the child pid if the group does not exist (e.g. pre-setsid failure or
/// the child already reaped).
fn send_group_signal(pid: libc::pid_t, sig: i32, child_reaped: bool) {
    unsafe {
        let rc = libc::kill(-pid, sig);
        if rc != 0 && !child_reaped {
            libc::kill(pid, sig);
        }
    }
}

enum SetupOutcome {
    /// EOF: exec succeeded.
    Eof,
    /// Child reported a pre-exec failure (stage, errno).
    Failed(u8, i32),
    /// Parent termination signal arrived while waiting for setup.
    Cancelled(i32),
    /// Request timeout elapsed while the child was still in setup (pre-exec hang).
    TimedOut,
}

/// Read the setup-error pipe. Bounded by `timeout_deadline` and polled so parent
/// termination signals cancel promptly even while the child is still in setup.
fn read_setup_error(fd: RawFd, timeout_deadline: Instant) -> SetupOutcome {
    let mut buf = [0u8; 5];
    let mut have = 0usize;
    loop {
        if let Some(sig) = first_term_signal(caught_signals()) {
            return SetupOutcome::Cancelled(sig);
        }
        let now = Instant::now();
        if now >= timeout_deadline {
            return SetupOutcome::TimedOut;
        }
        let wait_ms = timeout_deadline.saturating_duration_since(now).as_millis().min(100) as i32;
        let mut pfd = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        let pr = unsafe { libc::poll(&mut pfd, 1, wait_ms.max(1)) };
        if pr < 0 {
            let e = io::Error::last_os_error();
            if e.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return SetupOutcome::Eof;
        }
        if pr == 0 {
            continue; // timeout slice: re-check signals and deadline
        }
        let n = unsafe { libc::read(fd, buf[have..].as_mut_ptr() as *mut libc::c_void, buf.len() - have) };
        if n > 0 {
            have += n as usize;
            if have == buf.len() {
                let stage = buf[0];
                let errno = i32::from_ne_bytes([buf[1], buf[2], buf[3], buf[4]]);
                return SetupOutcome::Failed(stage, errno);
            }
            continue;
        }
        if n == 0 {
            return SetupOutcome::Eof; // write end closed on successful exec
        }
        let e = io::Error::last_os_error();
        if e.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        return SetupOutcome::Eof;
    }
}

/// Finish artifact capture for a pre-exec failure (child never exec'd).
fn finish_pre_exec_error(
    req: &ValidatedRequest,
    started: Instant,
    out_cap: &mut StreamCapture,
    err_cap: &mut StreamCapture,
    stage: u8,
    errno: i32,
) -> (ExecResult, i32) {
    for a in [out_cap.artifact.as_mut(), err_cap.artifact.as_mut()].into_iter().flatten() {
        a.sync_and_close();
    }
    let (code, msg) = stage_error(stage, errno);
    let mut res = ExecResult::new(req.request_id.clone());
    res.duration_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    res.ok = false;
    res.error = Some(msg);
    res.error_code = Some(code.to_string());
    res.stdout_artifact = out_cap.artifact.as_ref().map(|a| a.path.to_string_lossy().into_owned());
    res.stderr_artifact = err_cap.artifact.as_ref().map(|a| a.path.to_string_lossy().into_owned());
    if req.output_dir_real.is_some() {
        let mut v = Vec::new();
        for (stream, cap) in [("stdout", out_cap.artifact.as_ref()), ("stderr", err_cap.artifact.as_ref())] {
            if let Some(a) = cap {
                v.push(ArtifactEntry {
                    stream,
                    id: a.id.clone(),
                    path: a.path.to_string_lossy().into_owned(),
                    bytes: a.written,
                    truncated: a.truncated,
                });
            }
        }
        res.artifacts = Some(v);
    }
    (res, 3)
}

fn poll_fds(fds: &mut [libc::pollfd], timeout_ms: i32) -> i32 {
    unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) }
}

/// Result of an execution attempt together with the process exit status the binary should
/// use: 0 when a result was produced for a command that was actually spawned (including
/// timeouts and non-zero exits), 3 when pre-exec/exec/setup infrastructure failed.
pub fn run_request(req: &ValidatedRequest) -> (ExecResult, i32) {
    let started = Instant::now();
    let elapsed_ms = |t: &Instant| t.elapsed().as_millis().min(u64::MAX as u128) as u64;

    // Open cwd dir fd (TOCTOU-safe pinned reference) before forking.
    let cwd_fd = match open_cwd_fd(&req.cwd_real, &req.workspace_real) {
        Ok(fd) => fd,
        Err((code, msg)) => return (error_result(&req.request_id, code, &msg, elapsed_ms(&started)), 3),
    };

    // Create artifacts up front (parent-owned, 0600, capped at maxFileBytes).
    let mut stdout_art: Option<ArtifactFile> = None;
    let mut stderr_art: Option<ArtifactFile> = None;
    if let Some(out_dir) = &req.output_dir_real {
        match capture::open_output_dir(out_dir, req.euid) {
            Ok((dir_file, dir_path)) => {
                let stdout_name = format!("{}.stdout", req.request_id);
                let stderr_name = format!("{}.stderr", req.request_id);
                let stdout_id = format!("{}-stdout", req.request_id);
                let stderr_id = format!("{}-stderr", req.request_id);
                let limit = req.max_file_bytes;
                match capture::create_artifact(&dir_file, &stdout_name, stdout_id, limit, req.euid) {
                    Ok(mut a) => {
                        a.path = dir_path.join(&stdout_name);
                        stdout_art = Some(a);
                    }
                    Err(e) => {
                        close_fd(cwd_fd);
                        let msg = format!("failed to create stdout artifact: {}", errno_desc(e.raw_os_error().unwrap_or(0)));
                        return (error_result(&req.request_id, "ARTIFACT_FAILED", &msg, elapsed_ms(&started)), 3);
                    }
                }
                match capture::create_artifact(&dir_file, &stderr_name, stderr_id, limit, req.euid) {
                    Ok(mut a) => {
                        a.path = dir_path.join(&stderr_name);
                        stderr_art = Some(a);
                    }
                    Err(e) => {
                        close_fd(cwd_fd);
                        let msg = format!("failed to create stderr artifact: {}", errno_desc(e.raw_os_error().unwrap_or(0)));
                        return (error_result(&req.request_id, "ARTIFACT_FAILED", &msg, elapsed_ms(&started)), 3);
                    }
                }
            }
            Err(e) => {
                close_fd(cwd_fd);
                let msg = format!("failed to open outputDir: {}", errno_desc(e.raw_os_error().unwrap_or(0)));
                return (error_result(&req.request_id, "ARTIFACT_FAILED", &msg, elapsed_ms(&started)), 3);
            }
        }
    }

    if let Err(e) = install_parent_signal_handlers() {
        if let Some(a) = stdout_art.as_mut() {
            a.sync_and_close();
        }
        if let Some(a) = stderr_art.as_mut() {
            a.sync_and_close();
        }
        close_fd(cwd_fd);
        return (error_result(&req.request_id, "INTERNAL_ERROR", &format!("signal setup failed: {e}"), elapsed_ms(&started)), 3);
    }
    CAUGHT_SIGNAL.store(0, Ordering::SeqCst);

    // Pipes: stdout, stderr, setup-error (all O_CLOEXEC).
    let (out_r, out_w) = match make_pipe() {
        Ok(p) => p,
        Err(e) => {
            close_fd(cwd_fd);
            let mut res = error_result(&req.request_id, "INTERNAL_ERROR", &format!("pipe2 failed: {e}"), elapsed_ms(&started));
            res = finalize_unspawned(res, &mut stdout_art, &mut stderr_art, req);
            return (res, 3);
        }
    };
    let (err_r, err_w) = match make_pipe() {
        Ok(p) => p,
        Err(e) => {
            close_fd(cwd_fd);
            close_fd(out_r);
            close_fd(out_w);
            let mut res = error_result(&req.request_id, "INTERNAL_ERROR", &format!("pipe2 failed: {e}"), elapsed_ms(&started));
            res = finalize_unspawned(res, &mut stdout_art, &mut stderr_art, req);
            return (res, 3);
        }
    };
    let (setup_r, setup_w) = match make_pipe() {
        Ok(p) => p,
        Err(e) => {
            close_fd(cwd_fd);
            for fd in [out_r, out_w, err_r, err_w] {
                close_fd(fd);
            }
            let mut res = error_result(&req.request_id, "INTERNAL_ERROR", &format!("pipe2 failed: {e}"), elapsed_ms(&started));
            res = finalize_unspawned(res, &mut stdout_art, &mut stderr_art, req);
            return (res, 3);
        }
    };

    // Flush stdio before fork so buffered output is not duplicated in the child.
    // (stderr is unbuffered by default; stdout is line-buffered/unused until the end, but be safe.)
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        let e = io::Error::last_os_error();
        for fd in [cwd_fd, out_r, out_w, err_r, err_w, setup_r, setup_w] {
            close_fd(fd);
        }
        let mut res = error_result(&req.request_id, "FORK_FAILED", &format!("fork failed: {e}"), elapsed_ms(&started));
        res = finalize_unspawned(res, &mut stdout_art, &mut stderr_art, req);
        return (res, 3);
    }
    if pid == 0 {
        // Child: close parent-side read ends, run setup+exec, never returns.
        close_fd(out_r);
        close_fd(err_r);
        close_fd(setup_r);
        child_main(req, cwd_fd, out_w, err_w, setup_w);
    }

    // ---- Parent ----
    close_fd(out_w);
    close_fd(err_w);
    close_fd(setup_w);
    close_fd(cwd_fd);

    // Wait for child setup to finish (EOF on the CLOEXEC setup pipe) or report failure.
    // Bounded by the wall timeout so a pre-exec hang cannot block forever.
    let setup_outcome = read_setup_error(setup_r, started + Duration::from_millis(req.timeout_ms));
    close_fd(setup_r);
    let mut cancel_sig: Option<i32> = None;
    let mut pre_terminated: Option<Instant> = None; // SIGTERM already sent during setup wait
    let mut pre_killed = false;
    let setup_err: Option<(u8, i32)> = match setup_outcome {
        SetupOutcome::Eof => None,
        SetupOutcome::Failed(stage, errno) => Some((stage, errno)),
        SetupOutcome::Cancelled(sig) => {
            cancel_sig = Some(sig);
            send_group_signal(pid, libc::SIGTERM, false);
            pre_terminated = Some(Instant::now());
            None
        }
        SetupOutcome::TimedOut => {
            // Child hung before exec: SIGKILL it and report timeout. Bound the wait for it to
            // become reapable via kill_wait_until/Phase::KillWait so the main loop cannot spin.
            send_group_signal(pid, libc::SIGKILL, false);
            pre_terminated = Some(Instant::now());
            pre_killed = true;
            None
        }
    };

    // Non-blocking read ends for poll-driven draining.
    if let Err(e) = capture::set_nonblocking(out_r).and_then(|_| capture::set_nonblocking(err_r)) {
        send_group_signal(pid, libc::SIGKILL, false);
        let mut st = 0;
        unsafe {
            libc::waitpid(pid, &mut st, 0);
        }
        close_fd(out_r);
        close_fd(err_r);
        for a in [stdout_art.as_mut(), stderr_art.as_mut()].into_iter().flatten() {
            a.sync_and_close();
        }
        return (error_result(&req.request_id, "INTERNAL_ERROR", &format!("set_nonblocking failed: {e}"), elapsed_ms(&started)), 3);
    }

    let mut out_cap = StreamCapture::new(req.max_output_bytes, stdout_art.take());
    let mut err_cap = StreamCapture::new(req.max_output_bytes, stderr_art.take());
    let mut out_open = true;
    let mut err_open = true;

    if let Some((stage, errno)) = setup_err {
        // The child never exec'd: reap it synchronously and return the structured error.
        let mut st = 0;
        loop {
            let r = unsafe { libc::waitpid(pid, &mut st, 0) };
            if r == pid || r < 0 {
                break;
            }
        }
        close_fd(out_r);
        close_fd(err_r);
        return finish_pre_exec_error(req, started, &mut out_cap, &mut err_cap, stage, errno);
    }

    let timeout_deadline = started + Duration::from_millis(req.timeout_ms);
    let grace = Duration::from_millis(req.grace_ms);
    let mut phase = if let Some(t) = pre_terminated {
        if pre_killed {
            Phase::KillWait { deadline: t + Duration::from_millis(KILL_WAIT_MS) }
        } else {
            Phase::Terminating { deadline: t + grace }
        }
    } else {
        Phase::Running
    };
    let mut timed_out = matches!(setup_outcome, SetupOutcome::TimedOut);
    let mut child_reaped = false;
    let mut wait_status: i32 = 0;
    let mut drain_deadline: Option<Instant> = None;
    let mut kill_wait_until: Option<Instant> = if pre_killed {
        pre_terminated.map(|t| t + Duration::from_millis(KILL_WAIT_MS))
    } else {
        None
    };
    let mut terminate_sent = pre_terminated.is_some(); // SIGTERM sent to group by timeout/cancel
    let mut kill_sent = pre_killed; // SIGKILL sent to group

    loop {
        let now = Instant::now();

        // 1) Parent termination signals (SIGTERM/SIGINT/SIGHUP) → forward to child group.
        if cancel_sig.is_none() {
            if let Some(sig) = first_term_signal(caught_signals()) {
                cancel_sig = Some(sig);
                if !child_reaped && !terminate_sent {
                    send_group_signal(pid, libc::SIGTERM, child_reaped);
                    terminate_sent = true;
                    phase = Phase::Terminating { deadline: now + grace };
                }
            }
        }

        // 2) Wall timeout → SIGTERM group, then after grace SIGKILL group. Checked before the
        //    reap poll so a child observed at/after the deadline is reported as timed out.
        if !child_reaped && !terminate_sent && now >= timeout_deadline {
            timed_out = true;
            send_group_signal(pid, libc::SIGTERM, child_reaped);
            terminate_sent = true;
            phase = Phase::Terminating { deadline: now + grace };
        }
        if let Phase::Terminating { deadline } = phase {
            if now >= deadline && !child_reaped && !kill_sent {
                send_group_signal(pid, libc::SIGKILL, child_reaped);
                kill_sent = true;
                kill_wait_until = Some(now + Duration::from_millis(KILL_WAIT_MS));
                phase = Phase::KillWait { deadline: now + Duration::from_millis(KILL_WAIT_MS) };
            }
        }

        // 3) Check whether the child exited without reaping it yet (WNOWAIT keeps it a zombie,
        //    so its PID cannot be reused while we signal the process group).
        if !child_reaped {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let r = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if r != 0 {
                let e = io::Error::last_os_error().raw_os_error().unwrap_or(0);
                if e == libc::ECHILD {
                    // Cannot be our child anymore (already reaped); continue without blocking.
                    child_reaped = true;
                    wait_status = 0;
                    drain_deadline = Some(now + Duration::from_millis(POST_REAP_DRAIN_MS));
                } else if e != libc::EINTR {
                    // waitid unsupported/failed unexpectedly: fall back to waitpid(WNOHANG)
                    // so the loop can never spin forever.
                    let mut st = 0;
                    let rr = unsafe { libc::waitpid(pid, &mut st, libc::WNOHANG) };
                    if rr == pid {
                        wait_status = st;
                        child_reaped = true;
                        send_group_signal(pid, libc::SIGKILL, true);
                        kill_sent = true;
                        drain_deadline = Some(now + Duration::from_millis(POST_REAP_DRAIN_MS));
                    } else if rr < 0 {
                        let ee = io::Error::last_os_error().raw_os_error().unwrap_or(0);
                        if ee != libc::EINTR {
                            child_reaped = true;
                            wait_status = 0;
                            drain_deadline = Some(now + Duration::from_millis(POST_REAP_DRAIN_MS));
                        }
                    }
                }
            } else if unsafe { info.si_pid() } == pid {
                // Cleanup: SIGKILL the child's process group (pgid == child pid from setsid;
                // we are not in that group). Done while the leader is still a zombie, and on
                // normal exit too, so background grandchildren cannot hold pipes open or leak.
                send_group_signal(pid, libc::SIGKILL, false);
                kill_sent = true;
                let mut st = 0;
                loop {
                    let rr = unsafe { libc::waitpid(pid, &mut st, 0) };
                    if rr == pid {
                        wait_status = st;
                        break;
                    }
                    if rr < 0 {
                        let e = io::Error::last_os_error().raw_os_error().unwrap_or(0);
                        if e == libc::EINTR {
                            continue;
                        }
                        break;
                    }
                }
                child_reaped = true;
                drain_deadline = Some(now + Duration::from_millis(POST_REAP_DRAIN_MS));
            }
        }

        // 4) Exit condition: child reaped and pipes closed (or drain grace elapsed).
        if child_reaped {
            let dl = drain_deadline.unwrap_or(now);
            if (!out_open && !err_open) || now >= dl {
                break;
            }
        } else if let Some(until) = kill_wait_until {
            if now >= until {
                // SIGKILLed child still not reapable (e.g. D-state): bound the wait.
                break;
            }
        }

        // 5) Poll for pipe activity and signals, bounded by the nearest deadline.
        let mut fds: Vec<libc::pollfd> = Vec::with_capacity(2);
        if out_open {
            fds.push(libc::pollfd { fd: out_r, events: libc::POLLIN, revents: 0 });
        }
        if err_open {
            fds.push(libc::pollfd { fd: err_r, events: libc::POLLIN, revents: 0 });
        }
        let next_deadline: Instant = if child_reaped {
            drain_deadline.unwrap_or(now + Duration::from_millis(POST_REAP_DRAIN_MS))
        } else {
            match phase {
                Phase::Running => timeout_deadline,
                Phase::Terminating { deadline } => deadline,
                Phase::KillWait { deadline } => deadline,
            }
        };
        let wait_ms = next_deadline.saturating_duration_since(now).as_millis();
        let poll_timeout = wait_ms.min(1_000) as i32;

        let pr = poll_fds(&mut fds, poll_timeout);
        if pr > 0 {
            for pfd in &fds {
                if pfd.revents == 0 {
                    continue;
                }
                if pfd.fd == out_r && out_open {
                    let outcome = capture::drain_fd(out_r, &mut out_cap);
                    if matches!(outcome, DrainOutcome::Eof | DrainOutcome::Error(_))
                        || (pfd.revents & (libc::POLLHUP | libc::POLLERR) != 0)
                    {
                        out_open = false;
                        close_fd(out_r);
                    }
                } else if pfd.fd == err_r && err_open {
                    let outcome = capture::drain_fd(err_r, &mut err_cap);
                    if matches!(outcome, DrainOutcome::Eof | DrainOutcome::Error(_))
                        || (pfd.revents & (libc::POLLHUP | libc::POLLERR) != 0)
                    {
                        err_open = false;
                        close_fd(err_r);
                    }
                }
            }
        }
    }

    if out_open {
        // Final non-blocking drain before closing.
        let _ = capture::drain_fd(out_r, &mut out_cap);
        close_fd(out_r);
    }
    if err_open {
        let _ = capture::drain_fd(err_r, &mut err_cap);
        close_fd(err_r);
    }

    // Finalize artifacts.
    let mut art_note: Option<String> = None;
    for (label, cap) in [("stdout", &mut out_cap), ("stderr", &mut err_cap)] {
        if let Some(a) = cap.artifact.as_mut() {
            a.sync_and_close();
            if let Some(e) = &a.write_error {
                let msg = format!("{label} artifact write error: {e}");
                art_note = Some(match art_note {
                    Some(prev) => format!("{prev}; {msg}"),
                    None => msg,
                });
            }
        }
    }
    if let Some(note) = &art_note {
        eprintln!("arona-exec: {note}");
    }

    let artifacts = if req.output_dir_real.is_some() {
        let mut v = Vec::with_capacity(2);
        if let Some(a) = out_cap.artifact.as_ref() {
            v.push(ArtifactEntry {
                stream: "stdout",
                id: a.id.clone(),
                path: a.path.to_string_lossy().into_owned(),
                bytes: a.written,
                truncated: a.truncated,
            });
        }
        if let Some(a) = err_cap.artifact.as_ref() {
            v.push(ArtifactEntry {
                stream: "stderr",
                id: a.id.clone(),
                path: a.path.to_string_lossy().into_owned(),
                bytes: a.written,
                truncated: a.truncated,
            });
        }
        Some(v)
    } else {
        None
    };

    let duration_ms = elapsed_ms(&started);
    let mut res = ExecResult::new(req.request_id.clone());
    res.duration_ms = duration_ms;
    res.stdout = out_cap.text();
    res.stderr = err_cap.text();
    res.stdout_truncated = out_cap.inline_truncated;
    res.stderr_truncated = err_cap.inline_truncated;
    res.stdout_bytes = out_cap.total_bytes;
    res.stderr_bytes = err_cap.total_bytes;
    res.stdout_artifact = out_cap.artifact.as_ref().map(|a| a.path.to_string_lossy().into_owned());
    res.stderr_artifact = err_cap.artifact.as_ref().map(|a| a.path.to_string_lossy().into_owned());
    res.artifacts = artifacts;

    if child_reaped && libc::WIFEXITED(wait_status) {
        res.exit_code = Some(libc::WEXITSTATUS(wait_status));
    }
    if child_reaped && libc::WIFSIGNALED(wait_status) {
        res.signal = Some(signal_name(libc::WTERMSIG(wait_status)).to_string());
    } else if !child_reaped {
        // SIGKILLed but not reaped within KILL_WAIT_MS (e.g. D-state); report honestly.
        res.signal = Some("SIGKILL".to_string());
    }

    if let Some(sig) = cancel_sig {
        res.ok = false;
        res.timed_out = false;
        res.error = Some(format!("terminated child process group after parent received {}", signal_name(sig)));
        res.error_code = Some("PARENT_SIGNAL".to_string());
        return (res, 0);
    }

    if timed_out {
        res.ok = false;
        res.timed_out = true;
        res.error = Some(format!("command timed out after {}ms", req.timeout_ms));
        res.error_code = Some("EXEC_TIMEOUT".to_string());
        return (res, 0);
    }

    res.ok = res.exit_code == Some(0) && res.signal.is_none();
    (res, 0)
}

/// Fill artifact paths on an error result produced before any output could be captured.
fn finalize_unspawned(
    mut res: ExecResult,
    stdout_art: &mut Option<ArtifactFile>,
    stderr_art: &mut Option<ArtifactFile>,
    req: &ValidatedRequest,
) -> ExecResult {
    if req.output_dir_real.is_none() {
        return res;
    }
    let mut v = Vec::new();
    for (label, stream, slot) in [("stdout", "stdout", &mut *stdout_art), ("stderr", "stderr", &mut *stderr_art)] {
        if let Some(a) = slot.as_mut() {
            a.sync_and_close();
            let path = a.path.to_string_lossy().into_owned();
            v.push(ArtifactEntry { stream, id: a.id.clone(), path, bytes: a.written, truncated: a.truncated });
            if stream == "stdout" {
                res.stdout_artifact = Some(a.path.to_string_lossy().into_owned());
            } else {
                res.stderr_artifact = Some(a.path.to_string_lossy().into_owned());
            }
        }
        let _ = label;
    }
    if !v.is_empty() {
        res.artifacts = Some(v);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signal_names_cover_common_signals() {
        assert_eq!(signal_name(libc::SIGTERM), "SIGTERM");
        assert_eq!(signal_name(libc::SIGKILL), "SIGKILL");
        assert_eq!(signal_name(libc::SIGSEGV), "SIGSEGV");
        assert_eq!(signal_name(libc::SIGXFSZ), "SIGXFSZ");
        assert_eq!(signal_name(libc::SIGPIPE), "SIGPIPE");
        assert_eq!(signal_name(9999), "UNKNOWN");
    }

    #[test]
    fn first_term_signal_priority() {
        assert_eq!(first_term_signal(0), None);
        assert_eq!(first_term_signal(1 << (libc::SIGCHLD & 31)), None);
        assert_eq!(first_term_signal((1 << (libc::SIGTERM & 31)) | (1 << (libc::SIGINT & 31))), Some(libc::SIGTERM));
        assert_eq!(first_term_signal(1 << (libc::SIGINT & 31)), Some(libc::SIGINT));
        assert_eq!(first_term_signal(1 << (libc::SIGHUP & 31)), Some(libc::SIGHUP));
    }

    #[test]
    fn stage_errors_are_structured() {
        assert_eq!(stage_error(STAGE_RLIMIT, libc::EPERM).0, "RLIMIT_FAILED");
        assert_eq!(stage_error(STAGE_DROP, libc::EPERM).0, "PRIVILEGE_DROP_FAILED");
        assert_eq!(stage_error(STAGE_CHDIR, libc::ENOENT).0, "CHDIR_FAILED");
        assert_eq!(stage_error(STAGE_EXEC, libc::ENOENT).0, "EXEC_FAILED");
        assert_eq!(stage_error(STAGE_SETSID, libc::EPERM).0, "EXEC_FAILED");
        assert_eq!(stage_error(STAGE_SETUP, libc::EBADF).0, "EXEC_FAILED");
        assert!(stage_error(STAGE_EXEC, libc::ENOENT).1.contains("errno 2"));
    }
}
