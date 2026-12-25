//! Per-stream output capture: bounded inline buffer for the JSON result and an optional
//! root-owned artifact file (0600) holding the full output up to `maxFileBytes`.

use std::ffi::CString;
use std::fs::File;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::path::{Path, PathBuf};

/// Cap on bytes we write to a single artifact file (from maxFileBytes, clamped to u64).
#[derive(Debug)]
pub struct ArtifactFile {
    file: Option<File>,
    pub path: PathBuf,
    pub id: String,
    pub limit: u64,
    pub written: u64,
    pub truncated: bool,
    pub write_error: Option<io::Error>,
}

impl ArtifactFile {
    /// Open `<output_dir>/<name>` relative to an already-validated output directory fd,
    /// refusing symlinks and forcing mode 0600.
    pub fn create(dir_fd: RawFd, dir_path: &Path, name: &str, id: String, limit: u64, euid: u32) -> io::Result<Self> {
        let cname = CString::new(name).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "artifact name contains NUL"))?;
        let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let fd = unsafe { libc::openat(dir_fd, cname.as_ptr(), flags, 0o600 as libc::c_uint) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let file = unsafe { File::from_raw_fd(fd) };
        // Re-check what we opened: regular file, owned by executor euid, mode 0600.
        let meta = file.metadata()?;
        let ftype = meta.file_type();
        if !ftype.is_file() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "artifact path is not a regular file"));
        }
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != euid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "artifact file is not owned by the executor euid",
            ));
        }
        let rc = unsafe { libc::fchmod(fd, 0o600) };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            file: Some(file),
            path: dir_path.join(name),
            id,
            limit,
            written: 0,
            truncated: false,
            write_error: None,
        })
    }

    pub fn write_chunk(&mut self, chunk: &[u8]) {
        if self.write_error.is_some() {
            if !chunk.is_empty() {
                self.truncated = true;
            }
            return;
        }
        if self.written >= self.limit {
            if !chunk.is_empty() {
                self.truncated = true;
            }
            return;
        }
        let room = (self.limit - self.written) as usize;
        let take = if chunk.len() > room {
            self.truncated = true;
            room
        } else {
            chunk.len()
        };
        if take == 0 {
            return;
        }
        let Some(file) = self.file.as_mut() else {
            return;
        };
        let mut off = 0usize;
        while off < take {
            match io::Write::write(file, &chunk[off..take]) {
                Ok(0) => {
                    self.truncated = true;
                    self.write_error = Some(io::Error::new(io::ErrorKind::WriteZero, "short write to artifact"));
                    break;
                }
                Ok(n) => {
                    off += n;
                    self.written += n as u64;
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    self.truncated = true;
                    self.write_error = Some(e);
                    break;
                }
            }
        }
    }

    pub fn sync_and_close(&mut self) {
        if let Some(file) = self.file.take() {
            // Best-effort durability; ignore fsync errors (file content already written).
            let _ = file.sync_data();
            drop(file);
        }
    }
}

/// One output stream (stdout or stderr).
#[derive(Debug)]
pub struct StreamCapture {
    pub inline_cap: usize,
    pub inline: Vec<u8>,
    pub inline_truncated: bool,
    pub total_bytes: u64,
    pub artifact: Option<ArtifactFile>,
}

impl StreamCapture {
    pub fn new(inline_cap: u64, artifact: Option<ArtifactFile>) -> Self {
        Self {
            inline_cap: inline_cap as usize,
            inline: Vec::new(),
            inline_truncated: false,
            total_bytes: 0,
            artifact,
        }
    }

    pub fn ingest(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(chunk.len() as u64);
        let room = self.inline_cap.saturating_sub(self.inline.len());
        if chunk.len() > room {
            self.inline.extend_from_slice(&chunk[..room]);
            self.inline_truncated = true;
        } else {
            self.inline.extend_from_slice(chunk);
        }
        if let Some(art) = self.artifact.as_mut() {
            art.write_chunk(chunk);
        }
    }

    /// Decoded inline text for JSON output. Valid UTF-8 is preserved; invalid sequences are
    /// replaced with U+FFFD. If truncated at the byte cap and the cut lands inside a UTF-8
    /// sequence, the incomplete trailing bytes are dropped instead of emitting U+FFFD.
    pub fn text(&self) -> String {
        decode_utf8(&self.inline, self.inline_truncated)
    }
}

pub fn decode_utf8(bytes: &[u8], truncated: bool) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(e) => {
            if truncated && e.error_len().is_none() {
                // Incomplete multi-byte sequence at the truncation point: drop the partial tail.
                String::from_utf8_lossy(&bytes[..e.valid_up_to()]).into_owned()
            } else {
                String::from_utf8_lossy(bytes).into_owned()
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrainOutcome {
    /// Read some bytes (more may be available).
    Data,
    /// No more bytes currently available (would block).
    WouldBlock,
    /// Writer end closed (EOF).
    Eof,
    /// Read failed with an errno.
    Error(i32),
}

/// Non-blocking read of everything currently available from `fd`, feeding `cap`.
pub fn drain_fd(fd: RawFd, cap: &mut StreamCapture) -> DrainOutcome {
    let mut buf = [0u8; 65536];
    let mut saw_data = false;
    loop {
        let n = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
        if n > 0 {
            cap.ingest(&buf[..n as usize]);
            saw_data = true;
            continue;
        }
        if n == 0 {
            // EOF: all buffered data was already consumed by the loop above.
            return DrainOutcome::Eof;
        }
        let errno = io::Error::last_os_error().raw_os_error().unwrap_or(0);
        if errno == libc::EINTR {
            continue;
        }
        if errno == libc::EAGAIN || errno == libc::EWOULDBLOCK {
            return if saw_data { DrainOutcome::Data } else { DrainOutcome::WouldBlock };
        }
        return DrainOutcome::Error(errno);
    }
}

/// Mark an fd non-blocking (and optionally CLOEXEC).
pub fn set_nonblocking(fd: RawFd) -> io::Result<()> {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// Open an output directory for artifact creation: must be a real directory (no symlink),
/// owned by `euid`, not group/world writable.
pub fn open_output_dir(path: &Path, euid: u32) -> io::Result<(File, PathBuf)> {
    let cpath = CString::new(path.as_os_str().as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "outputDir contains NUL"))?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let fd = unsafe { libc::open(cpath.as_ptr(), flags) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_fd(fd) };
    let meta = file.metadata()?;
    use std::os::unix::fs::MetadataExt;
    if !meta.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "outputDir is not a directory"));
    }
    if meta.uid() != euid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "outputDir is not owned by the executor euid",
        ));
    }
    if meta.mode() & 0o022 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "outputDir must not be group- or world-writable",
        ));
    }
    Ok((file, path.to_path_buf()))
}

/// Convenience wrapper so callers can open artifacts via the directory file.
pub fn create_artifact(dir: &File, name: &str, id: String, limit: u64, euid: u32) -> io::Result<ArtifactFile> {
    ArtifactFile::create(dir.as_raw_fd(), Path::new(""), name, id, limit, euid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_cap_and_truncation_flag() {
        let mut c = StreamCapture::new(4, None);
        c.ingest(b"ab");
        assert!(!c.inline_truncated);
        assert_eq!(c.total_bytes, 2);
        c.ingest(b"cde");
        assert_eq!(c.inline, b"abcd");
        assert!(c.inline_truncated);
        assert_eq!(c.total_bytes, 5);
        c.ingest(b"more");
        assert_eq!(c.inline, b"abcd");
        assert_eq!(c.total_bytes, 9);
        assert_eq!(c.text(), "abcd");
    }

    #[test]
    fn exact_cap_not_truncated() {
        let mut c = StreamCapture::new(4, None);
        c.ingest(b"abcd");
        assert!(!c.inline_truncated);
        assert_eq!(c.text(), "abcd");
    }

    #[test]
    fn utf8_partial_tail_dropped_when_truncated() {
        // "é" = C3 A9; cap 1 cuts in the middle.
        let mut c = StreamCapture::new(1, None);
        c.ingest("é".as_bytes());
        assert!(c.inline_truncated);
        assert_eq!(c.inline, &[0xC3]);
        assert_eq!(c.text(), "");
        // Non-truncated invalid UTF-8 becomes U+FFFD.
        assert_eq!(decode_utf8(&[0xC3], false), "\u{FFFD}");
        // Truncated invalid but complete sequence: lossy.
        assert_eq!(decode_utf8(&[0xFF, 0xFE], true), "\u{FFFD}\u{FFFD}");
    }

    #[test]
    fn artifact_limit_and_bytes() {
        let dir = std::env::temp_dir().join(format!("arona-exec-cap-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let euid = unsafe { libc::geteuid() };
        let (dirf, _p) = open_output_dir(&dir, euid).unwrap();
        let art = create_artifact(&dirf, "req-1.stdout", "req-1-stdout".to_string(), 5, euid).unwrap();
        let mut cap = StreamCapture::new(3, Some(art));
        cap.ingest(b"abcdefgh");
        assert_eq!(cap.total_bytes, 8);
        assert_eq!(cap.inline, b"abc");
        assert!(cap.inline_truncated);
        let art = cap.artifact.as_ref().unwrap();
        assert_eq!(art.written, 5);
        assert!(art.truncated);
        assert_eq!(art.id, "req-1-stdout");
        cap.artifact.as_mut().unwrap().sync_and_close();
        // Check mode 0600 and content.
        let meta = std::fs::metadata(dir.join("req-1.stdout")).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read(dir.join("req-1.stdout")).unwrap(), b"abcde");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn artifact_refuses_symlink_target() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("arona-exec-cap-sym-{}", std::process::id()));
        let victim = std::env::temp_dir().join(format!("arona-exec-victim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&victim);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(&victim, b"keep").unwrap();
        std::os::unix::fs::symlink(&victim, dir.join("req-2.stdout")).unwrap();
        let euid = unsafe { libc::geteuid() };
        let (dirf, _p) = open_output_dir(&dir, euid).unwrap();
        let res = create_artifact(&dirf, "req-2.stdout", "req-2-stdout".to_string(), 100, euid);
        assert!(res.is_err());
        assert_eq!(std::fs::read(&victim).unwrap(), b"keep");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&victim);
    }
}
