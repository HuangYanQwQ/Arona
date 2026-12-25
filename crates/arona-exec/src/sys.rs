//! Thin, audited wrappers around Linux syscalls that are missing or awkward in the libc
//! crate for the linux-gnu target (x86_64/aarch64): prctl(2), close_range(2) fallback, and
//! small helpers used by the executor.

use std::io;

pub const PR_SET_NO_NEW_PRIVS: i32 = 38;

/// prctl(2). Returns errno on failure.
pub fn prctl_set(option: i32, arg2: u64) -> Result<(), i32> {
    // Variadic prctl: declare locally (the libc crate does not expose it for linux-gnu in
    // the version pinned here).
    extern "C" {
        fn prctl(option: i32, ...) -> i32;
    }
    let rc = unsafe { prctl(option, arg2 as std::os::raw::c_ulong, 0u64, 0u64, 0u64) };
    if rc != 0 {
        Err(io::Error::last_os_error().raw_os_error().unwrap_or(0))
    } else {
        Ok(())
    }
}

/// Mark all fds in [first, u32::MAX] close-on-exec. Uses close_range(2) if available
/// (syscall 436 on x86_64/aarch64), returning true on success; otherwise returns false
/// and the caller should fall back to fcntl scanning.
pub fn close_range_cloexec(first: u32) -> bool {
    // Linux syscall number for close_range(2) is 436 on both x86_64 and aarch64.
    let syscall_no: i64 = 436;
    let rc = unsafe { libc::syscall(syscall_no, first as u64, u32::MAX as u64, libc::CLOSE_RANGE_CLOEXEC as u64) };
    rc == 0
}
