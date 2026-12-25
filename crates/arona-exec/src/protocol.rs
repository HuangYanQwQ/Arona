//! Request/result JSON schema and validation for `arona-exec` (docs/CONTRACTS.md §5).
//!
//! Validation is split into two layers so it can be unit-tested without touching the
//! filesystem:
//!   * `parse_and_validate_static` — JSON shape, field syntax, bounds, uid/gid/privilege.
//!   * `resolve_fs` — canonicalization + cwd containment + outputDir ownership/perms.

use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize, Serializer};
use std::collections::BTreeMap;
use std::ffi::CString;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub const SCHEMA_VERSION: u32 = 1;

pub const MAX_INPUT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_OUTPUT_BYTES_LIMIT: u64 = 16 * 1024 * 1024;
pub const MAX_FILE_BYTES_LIMIT: u64 = 16 * 1024 * 1024 * 1024;
pub const MAX_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;
pub const MAX_GRACE_MS: u64 = 60_000;
pub const DEFAULT_GRACE_MS: u64 = 2_000;
pub const MAX_RLIMIT_VALUE: u64 = 1 << 40; // 1 TiB
pub const MIN_TOOL_ID: u32 = 2_000;
pub const MAX_TOOL_ID: u32 = 65_000;
pub const MAX_PATH_BYTES: usize = 4_096;
pub const MAX_ARGV_ARGS: usize = 4_096;
pub const MAX_ARG_BYTES: usize = 128 * 1024 - 1; // Linux MAX_ARG_STRLEN - NUL
pub const MAX_ARGV_TOTAL_BYTES: usize = 1024 * 1024; // stays under Linux ARG_MAX (2 MiB) with env
pub const MAX_ENV_VARS: usize = 1_024;
pub const MAX_ENV_NAME_BYTES: usize = 256;
pub const MAX_ENV_VALUE_BYTES: usize = 64 * 1024;
pub const MAX_ENV_TOTAL_BYTES: usize = 512 * 1024;

const ALLOWED_TOP_LEVEL: &[&str] = &[
    "schemaVersion",
    "requestId",
    "challengeId",
    "uid",
    "gid",
    "cwd",
    "workspaceRoot",
    "argv",
    "env",
    "timeoutMs",
    "maxOutputBytes",
    "maxFileBytes",
    "outputDir",
    "graceMs",
    "rlimits",
];

/// Strict request shape. Unknown fields are rejected (also checked manually before
/// deserialization so we can still echo the requestId in the error result).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawRequest {
    #[serde(rename = "schemaVersion")]
    pub _schema_version: u64,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "challengeId")]
    pub challenge_id: String,
    pub uid: u32,
    pub gid: u32,
    pub cwd: String,
    #[serde(rename = "workspaceRoot")]
    pub workspace_root: String,
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    #[serde(rename = "timeoutMs")]
    pub timeout_ms: u64,
    #[serde(rename = "maxOutputBytes")]
    pub max_output_bytes: u64,
    #[serde(rename = "maxFileBytes")]
    pub max_file_bytes: u64,
    #[serde(rename = "outputDir")]
    pub output_dir: Option<String>,
    #[serde(rename = "graceMs")]
    pub grace_ms: Option<u64>,
    pub rlimits: Option<RawRlimits>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawRlimits {
    pub nofile: Option<u64>,
    pub nproc: Option<u64>,
    pub fsize: Option<u64>,
    #[serde(rename = "as")]
    pub as_limit: Option<u64>,
}

/// How the child identity is established.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdentityMode {
    /// Running as root (euid == 0): drop to uid/gid via setgroups/setresgid/setresuid.
    Drop { uid: u32, gid: u32 },
    /// Running as an unprivileged developer (euid != 0, uid == euid, gid == egid):
    /// skip privilege changes, still clear env / set rlimits / confine cwd.
    Dev,
}

/// Resolved rlimits. `fsize` is always present (falls back to `maxFileBytes`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedRlimits {
    pub nofile: Option<u64>,
    pub nproc: Option<u64>,
    pub fsize: u64,
    pub as_limit: Option<u64>,
}

/// Fully validated request ready for execution.
#[derive(Debug, Clone)]
pub struct ValidatedRequest {
    pub request_id: String,
    #[allow(dead_code)]
    pub challenge_id: String,
    pub uid: u32,
    pub gid: u32,
    pub euid: u32,
    #[allow(dead_code)]
    pub egid: u32,
    pub identity: IdentityMode,
    pub cwd_real: PathBuf,
    pub workspace_real: PathBuf,
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub timeout_ms: u64,
    pub max_output_bytes: u64,
    pub max_file_bytes: u64,
    pub output_dir_real: Option<PathBuf>,
    pub grace_ms: u64,
    pub rlimits: ResolvedRlimits,
}

/// Structured validation failure. `request_id` is the best-effort echo of the request id
/// (empty when the input could not be parsed at all).
#[derive(Debug, Clone)]
pub struct RequestError {
    pub code: &'static str,
    pub message: String,
    pub request_id: String,
}

impl RequestError {
    pub fn new(code: &'static str, message: impl Into<String>, request_id: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            request_id: request_id.into(),
        }
    }

    pub fn to_result(&self, duration_ms: u64) -> ExecResult {
        error_result(&self.request_id, self.code, &self.message, duration_ms)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ArtifactEntry {
    pub stream: &'static str,
    pub id: String,
    pub path: String,
    pub bytes: u64,
    pub truncated: bool,
}

/// Result printed as the single JSON object on stdout (docs/CONTRACTS.md §5 / src/types.ts).
/// `signal` and `exitCode` are always serialized (null when not applicable).
#[derive(Debug, Clone)]
pub struct ExecResult {
    pub schema_version: u32,
    pub request_id: String,
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
    pub stdout_artifact: Option<String>,
    pub stderr_artifact: Option<String>,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub artifacts: Option<Vec<ArtifactEntry>>,
}

impl Serialize for ExecResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // Explicit field order mirrors src/types.ts ExecResult for readable wire output.
        let mut st = serializer.serialize_struct("ExecResult", 18)?;
        st.serialize_field("schemaVersion", &self.schema_version)?;
        st.serialize_field("requestId", &self.request_id)?;
        st.serialize_field("ok", &self.ok)?;
        st.serialize_field("exitCode", &self.exit_code)?;
        st.serialize_field("signal", &self.signal)?;
        st.serialize_field("timedOut", &self.timed_out)?;
        st.serialize_field("durationMs", &self.duration_ms)?;
        st.serialize_field("stdout", &self.stdout)?;
        st.serialize_field("stderr", &self.stderr)?;
        st.serialize_field("stdoutTruncated", &self.stdout_truncated)?;
        st.serialize_field("stderrTruncated", &self.stderr_truncated)?;
        st.serialize_field("stdoutBytes", &self.stdout_bytes)?;
        st.serialize_field("stderrBytes", &self.stderr_bytes)?;
        if let Some(v) = &self.stdout_artifact {
            st.serialize_field("stdoutArtifact", v)?;
        }
        if let Some(v) = &self.stderr_artifact {
            st.serialize_field("stderrArtifact", v)?;
        }
        if let Some(v) = &self.error {
            st.serialize_field("error", v)?;
        }
        if let Some(v) = &self.error_code {
            st.serialize_field("errorCode", v)?;
        }
        if let Some(v) = &self.artifacts {
            st.serialize_field("artifacts", v)?;
        }
        st.end()
    }
}

impl ExecResult {
    pub fn new(request_id: String) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            request_id,
            ok: false,
            exit_code: None,
            signal: None,
            timed_out: false,
            duration_ms: 0,
            stdout: String::new(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
            stdout_bytes: 0,
            stderr_bytes: 0,
            stdout_artifact: None,
            stderr_artifact: None,
            error: None,
            error_code: None,
            artifacts: None,
        }
    }
}

pub fn error_result(request_id: &str, code: &str, message: &str, duration_ms: u64) -> ExecResult {
    let mut r = ExecResult::new(request_id.to_string());
    r.error = Some(message.to_string());
    r.error_code = Some(code.to_string());
    r.duration_ms = duration_ms;
    r
}

// ---------------------------------------------------------------------------
// Identity / privilege policy
// ---------------------------------------------------------------------------

/// Decide whether we can honor the requested uid/gid (pure, testable).
///
/// Rules (prompt + CONTRACTS §5.3):
///  * uid == 0 is always rejected with INVALID_UID (never request root).
///  * uid/gid above MAX_TOOL_ID are rejected (INVALID_UID / INVALID_GID).
///  * root executor (euid == 0): uid/gid must be >= 2000 (MIN_TOOL_ID) and <= 65000.
///  * non-root executor (dev): only uid == euid && gid == egid is accepted (skip privilege
///    drop). The dev uid may be below 2000 (e.g. host uid 1000). Any other request fails with
///    PRIVILEGE_INSUFFICIENT — never silently run with an unsupported uid.
pub fn validate_identity(
    uid: u32,
    gid: u32,
    euid: u32,
    egid: u32,
) -> Result<IdentityMode, (&'static str, String)> {
    if uid == 0 {
        return Err(("INVALID_UID", "uid must not be 0".to_string()));
    }
    if uid > MAX_TOOL_ID {
        return Err(("INVALID_UID", format!("uid {uid} exceeds max {MAX_TOOL_ID}")));
    }
    if gid == 0 {
        return Err(("INVALID_GID", "gid must not be 0".to_string()));
    }
    if gid > MAX_TOOL_ID {
        return Err(("INVALID_GID", format!("gid {gid} exceeds max {MAX_TOOL_ID}")));
    }
    if euid == 0 {
        if uid < MIN_TOOL_ID {
            return Err(("INVALID_UID", format!("uid {uid} is below min {MIN_TOOL_ID}")));
        }
        if gid < MIN_TOOL_ID {
            return Err(("INVALID_GID", format!("gid {gid} is below min {MIN_TOOL_ID}")));
        }
        Ok(IdentityMode::Drop { uid, gid })
    } else if uid == euid && gid == egid {
        Ok(IdentityMode::Dev)
    } else {
        Err((
            "PRIVILEGE_INSUFFICIENT",
            format!(
                "executor euid {euid} cannot switch to uid {uid} gid {gid}; root is required to drop privileges"
            ),
        ))
    }
}

// ---------------------------------------------------------------------------
// Field syntax validation helpers
// ---------------------------------------------------------------------------

pub fn is_valid_request_id(s: &str) -> bool {
    if s.is_empty() || s.len() > 128 || s.starts_with('.') || s.contains("..") {
        return false;
    }
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
}

fn validate_opaque_id(name: &str, s: &str, max_len: usize, request_id: &str) -> Result<(), RequestError> {
    if s.is_empty() {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("{name} must be non-empty"),
            request_id,
        ));
    }
    if s.len() > max_len {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("{name} exceeds {max_len} bytes"),
            request_id,
        ));
    }
    if s.chars().any(|c| c.is_control()) {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("{name} must not contain control characters"),
            request_id,
        ));
    }
    Ok(())
}

fn validate_path_string(name: &str, s: &str, request_id: &str) -> Result<(), RequestError> {
    if s.is_empty() {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("{name} must be non-empty"),
            request_id,
        ));
    }
    if s.len() > MAX_PATH_BYTES {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("{name} exceeds {MAX_PATH_BYTES} bytes"),
            request_id,
        ));
    }
    if s.contains('\0') {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("{name} contains NUL byte"),
            request_id,
        ));
    }
    if !s.starts_with('/') {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("{name} must be an absolute path"),
            request_id,
        ));
    }
    Ok(())
}

fn valid_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn validate_argv(argv: &[String], request_id: &str) -> Result<(), RequestError> {
    if argv.is_empty() {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            "argv must be non-empty",
            request_id,
        ));
    }
    if argv.len() > MAX_ARGV_ARGS {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("argv has too many elements (max {MAX_ARGV_ARGS})"),
            request_id,
        ));
    }
    let mut total = 0usize;
    for (i, arg) in argv.iter().enumerate() {
        if arg.len() > MAX_ARG_BYTES {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("argv[{i}] exceeds {MAX_ARG_BYTES} bytes"),
                request_id,
            ));
        }
        if arg.contains('\0') {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("argv[{i}] contains NUL byte"),
                request_id,
            ));
        }
        total = total.saturating_add(arg.len());
        if total > MAX_ARGV_TOTAL_BYTES {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("argv total size exceeds {MAX_ARGV_TOTAL_BYTES} bytes"),
                request_id,
            ));
        }
    }
    let prog = &argv[0];
    if prog.is_empty() {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            "argv[0] must be non-empty",
            request_id,
        ));
    }
    // argv[0] must be an absolute path or a bare command name resolvable via PATH (execvp).
    // Relative paths containing '/' (e.g. ./script, sub/prog) are rejected.
    if prog.contains('/') && !prog.starts_with('/') {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            "argv[0] containing '/' must be an absolute path",
            request_id,
        ));
    }
    Ok(())
}

fn validate_env(env: &BTreeMap<String, String>, request_id: &str) -> Result<(), RequestError> {
    if env.len() > MAX_ENV_VARS {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("env has too many entries (max {MAX_ENV_VARS})"),
            request_id,
        ));
    }
    let mut total = 0usize;
    for (name, value) in env {
        if !valid_env_name(name) {
            let shown: String = name.chars().take(64).collect();
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("env variable name is invalid: {shown:?}"),
                request_id,
            ));
        }
        if name.len() > MAX_ENV_NAME_BYTES {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("env variable name exceeds {MAX_ENV_NAME_BYTES} bytes"),
                request_id,
            ));
        }
        if value.contains('\0') {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("env[{name}] contains NUL byte"),
                request_id,
            ));
        }
        if value.len() > MAX_ENV_VALUE_BYTES {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("env[{name}] exceeds {MAX_ENV_VALUE_BYTES} bytes"),
                request_id,
            ));
        }
        total = total.saturating_add(name.len() + value.len() + 2);
        if total > MAX_ENV_TOTAL_BYTES {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("env total size exceeds {MAX_ENV_TOTAL_BYTES} bytes"),
                request_id,
            ));
        }
    }
    Ok(())
}

fn validate_rlimit_value(name: &str, value: Option<u64>, request_id: &str) -> Result<(), RequestError> {
    if let Some(v) = value {
        if v == 0 || v > MAX_RLIMIT_VALUE {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("rlimits.{name} must be in 1..={MAX_RLIMIT_VALUE}"),
                request_id,
            ));
        }
    }
    Ok(())
}

/// Extract a best-effort requestId from a JSON value before strict validation.
fn request_id_hint(value: &serde_json::Value) -> String {
    value
        .get("requestId")
        .and_then(|v| v.as_str())
        .filter(|s| s.len() <= 256)
        .unwrap_or("")
        .to_string()
}

/// Parse + validate the static (non-filesystem) parts of a request.
pub fn parse_and_validate_static(
    input: &[u8],
    euid: u32,
    egid: u32,
) -> Result<(ValidatedRequest, PathBuf, Option<PathBuf>), RequestError> {
    // We return a "skeleton" ValidatedRequest where cwd_real/workspace_real/output_dir_real
    // hold the requested (not yet canonicalized) paths for resolve_fs.
    if input.len() > MAX_INPUT_BYTES {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("request exceeds {MAX_INPUT_BYTES} bytes"),
            "",
        ));
    }
    if input.is_empty() {
        return Err(RequestError::new("INVALID_JSON", "empty request", ""));
    }
    let value: serde_json::Value = match serde_json::from_slice(input) {
        Ok(v) => v,
        Err(e) => {
            // serde_json errors never include the input document body.
            return Err(RequestError::new(
                "INVALID_JSON",
                format!("request is not valid JSON: {e}"),
                "",
            ));
        }
    };
    let hint = request_id_hint(&value);
    let obj = match value.as_object() {
        Some(o) => o,
        None => {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                "request must be a JSON object",
                hint,
            ));
        }
    };
    // Reject unknown top-level fields explicitly so the error message names the field.
    for key in obj.keys() {
        if !ALLOWED_TOP_LEVEL.contains(&key.as_str()) {
            let shown: String = key.chars().take(64).collect();
            return Err(RequestError::new(
                "INVALID_REQUEST",
                format!("unknown field: {shown:?}"),
                hint,
            ));
        }
    }
    // schemaVersion checked separately for a stable error code.
    match obj.get("schemaVersion") {
        None => {
            return Err(RequestError::new(
                "INVALID_REQUEST",
                "missing field: schemaVersion",
                hint,
            ));
        }
        Some(serde_json::Value::Number(n)) => {
            if n.as_u64() != Some(SCHEMA_VERSION as u64) {
                return Err(RequestError::new(
                    "UNSUPPORTED_SCHEMA_VERSION",
                    format!("unsupported schemaVersion (expected {SCHEMA_VERSION})"),
                    hint,
                ));
            }
        }
        Some(_) => {
            return Err(RequestError::new(
                "UNSUPPORTED_SCHEMA_VERSION",
                format!("unsupported schemaVersion (expected {SCHEMA_VERSION})"),
                hint,
            ));
        }
    }

    // Strict deserialization (deny_unknown_fields also covers nested rlimits).
    let raw: RawRequest = match serde_json::from_value(value) {
        Ok(r) => r,
        Err(e) => {
            let msg: String = format!("invalid request: {e}").chars().take(512).collect();
            return Err(RequestError::new("INVALID_REQUEST", msg, hint));
        }
    };

    // Echo requestId on subsequent errors where it may be malformed but bounded.
    let echo_id = if raw.request_id.len() <= 256 {
        raw.request_id.clone()
    } else {
        String::new()
    };

    if !is_valid_request_id(&raw.request_id) {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            "requestId must be 1..=128 chars of [A-Za-z0-9._:-], not starting with '.' and without '..'",
            echo_id,
        ));
    }
    let request_id = raw.request_id.clone();

    validate_opaque_id("challengeId", &raw.challenge_id, 256, &request_id)?;
    validate_path_string("cwd", &raw.cwd, &request_id)?;
    validate_path_string("workspaceRoot", &raw.workspace_root, &request_id)?;
    if let Some(dir) = &raw.output_dir {
        validate_path_string("outputDir", dir, &request_id)?;
    }
    validate_argv(&raw.argv, &request_id)?;
    validate_env(&raw.env, &request_id)?;

    if raw.timeout_ms == 0 || raw.timeout_ms > MAX_TIMEOUT_MS {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("timeoutMs must be in 1..={MAX_TIMEOUT_MS}"),
            &request_id,
        ));
    }
    if raw.max_output_bytes == 0 || raw.max_output_bytes > MAX_OUTPUT_BYTES_LIMIT {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("maxOutputBytes must be in 1..={MAX_OUTPUT_BYTES_LIMIT}"),
            &request_id,
        ));
    }
    if raw.max_file_bytes == 0 || raw.max_file_bytes > MAX_FILE_BYTES_LIMIT {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("maxFileBytes must be in 1..={MAX_FILE_BYTES_LIMIT}"),
            &request_id,
        ));
    }
    let grace_ms = raw.grace_ms.unwrap_or(DEFAULT_GRACE_MS);
    if grace_ms > MAX_GRACE_MS {
        return Err(RequestError::new(
            "INVALID_REQUEST",
            format!("graceMs must be in 0..={MAX_GRACE_MS}"),
            &request_id,
        ));
    }
    let (nofile, nproc, fsize_opt, as_limit) = match &raw.rlimits {
        Some(r) => (r.nofile, r.nproc, r.fsize, r.as_limit),
        None => (None, None, None, None),
    };
    validate_rlimit_value("nofile", nofile, &request_id)?;
    validate_rlimit_value("nproc", nproc, &request_id)?;
    validate_rlimit_value("fsize", fsize_opt, &request_id)?;
    validate_rlimit_value("as", as_limit, &request_id)?;

    let identity = match validate_identity(raw.uid, raw.gid, euid, egid) {
        Ok(m) => m,
        Err((code, msg)) => return Err(RequestError::new(code, msg, &request_id)),
    };

    let resolved_limits = ResolvedRlimits {
        nofile,
        nproc,
        // RLIMIT_FSIZE comes from rlimits.fsize, or falls back to maxFileBytes.
        fsize: fsize_opt.unwrap_or(raw.max_file_bytes),
        as_limit,
    };

    let out_dir_path = raw.output_dir.as_ref().map(PathBuf::from);
    let validated = ValidatedRequest {
        request_id,
        challenge_id: raw.challenge_id,
        uid: raw.uid,
        gid: raw.gid,
        euid,
        egid,
        identity,
        // Placeholders: resolve_fs replaces these with canonical paths.
        cwd_real: PathBuf::from(&raw.cwd),
        workspace_real: PathBuf::from(&raw.workspace_root),
        argv: raw.argv,
        env: raw.env,
        timeout_ms: raw.timeout_ms,
        max_output_bytes: raw.max_output_bytes,
        max_file_bytes: raw.max_file_bytes,
        output_dir_real: out_dir_path.clone(),
        grace_ms,
        rlimits: resolved_limits,
    };
    Ok((validated, PathBuf::from(raw.cwd), out_dir_path))
}

// ---------------------------------------------------------------------------
// Filesystem validation
// ---------------------------------------------------------------------------

pub fn path_is_within(root: &Path, candidate: &Path) -> bool {
    candidate == root || candidate.starts_with(root)
}

fn canonical_dir(path: &Path, code: &'static str, label: &str, request_id: &str) -> Result<PathBuf, RequestError> {
    let real = fs::canonicalize(path).map_err(|e| {
        RequestError::new(
            code,
            format!("{label} cannot be resolved: {}", io_err_kind(&e)),
            request_id,
        )
    })?;
    let meta = fs::metadata(&real).map_err(|e| {
        RequestError::new(
            code,
            format!("{label} cannot be inspected: {}", io_err_kind(&e)),
            request_id,
        )
    })?;
    if !meta.is_dir() {
        return Err(RequestError::new(
            code,
            format!("{label} is not a directory"),
            request_id,
        ));
    }
    Ok(real)
}

fn io_err_kind(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::NotFound => "not found".to_string(),
        std::io::ErrorKind::PermissionDenied => "permission denied".to_string(),
        _ => format!("{:?}", e.kind()),
    }
}

/// Resolve and validate filesystem paths:
///  * realpath(workspaceRoot) exists and is a dir
///  * realpath(cwd) exists, is a dir, and is within realpath(workspaceRoot) (symlink-safe)
///  * optional outputDir: exists, is dir, owned by our euid, not group/other writable
pub fn resolve_fs(req: &mut ValidatedRequest, requested_cwd: &Path, requested_out: &Option<PathBuf>) -> Result<(), RequestError> {
    let rid = req.request_id.clone();
    let root_real = canonical_dir(&req.workspace_real, "INVALID_WORKSPACE_ROOT", "workspaceRoot", &rid)?;
    let cwd_real = canonical_dir(requested_cwd, "INVALID_CWD", "cwd", &rid)?;
    if !path_is_within(&root_real, &cwd_real) {
        return Err(RequestError::new(
            "CWD_OUTSIDE_WORKSPACE",
            "cwd realpath is outside workspaceRoot realpath (symlink escape rejected)",
            &rid,
        ));
    }
    req.workspace_real = root_real;
    req.cwd_real = cwd_real;

    if let Some(out_req) = requested_out {
        let out_real = canonical_dir(out_req, "INVALID_OUTPUT_DIR", "outputDir", &rid)?;
        let meta = fs::metadata(&out_real).map_err(|e| {
            RequestError::new(
                "INVALID_OUTPUT_DIR",
                format!("outputDir cannot be inspected: {}", io_err_kind(&e)),
                &rid,
            )
        })?;
        if meta.uid() != req.euid {
            return Err(RequestError::new(
                "INVALID_OUTPUT_DIR",
                "outputDir is not owned by the executor euid",
                &rid,
            ));
        }
        if meta.mode() & 0o022 != 0 {
            return Err(RequestError::new(
                "INVALID_OUTPUT_DIR",
                "outputDir must not be group- or world-writable",
                &rid,
            ));
        }
        req.output_dir_real = Some(out_real);
    } else {
        req.output_dir_real = None;
    }
    Ok(())
}

/// Full parse + validation used by the binary.
pub fn parse_and_validate(input: &[u8], euid: u32, egid: u32) -> Result<ValidatedRequest, RequestError> {
    let (mut req, req_cwd, req_out) = parse_and_validate_static(input, euid, egid)?;
    resolve_fs(&mut req, &req_cwd, &req_out)?;
    Ok(req)
}

/// Verify the pinned cwd directory fd via /proc/self/fd is still within workspaceRoot.
/// Returns false on mismatch; ignores /proc absence (non-Linux-proc environment).
pub fn verify_fd_within_root(fd: i32, root_real: &Path) -> bool {
    let link = format!("/proc/self/fd/{fd}");
    let mut buf = [0u8; 4096];
    let n = unsafe { libc::readlink(CString::new(link).unwrap().as_ptr(), buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if n < 0 {
        // /proc not mounted or fd invalid: cannot re-verify, fall back to earlier canonical check.
        return true;
    }
    let bytes = &buf[..n as usize];
    let root_bytes = root_real.as_os_str().as_bytes();
    // Path::starts_with over bytes: equal, or root_bytes + "/" prefix.
    bytes == root_bytes
        || (bytes.len() > root_bytes.len()
            && bytes.starts_with(root_bytes)
            && (root_bytes == b"/" || bytes[root_bytes.len()] == b'/'))
}

// ---------------------------------------------------------------------------
// Request helper builders for self-test
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn base_json() -> serde_json::Value {
        serde_json::json!({
            "schemaVersion": 1,
            "requestId": "req-1",
            "challengeId": "ch-1",
            "uid": 20001,
            "gid": 20001,
            "cwd": "/tmp/work/scratch",
            "workspaceRoot": "/tmp/work",
            "argv": ["/bin/echo", "hi"],
            "env": {"PATH": "/usr/bin:/bin"},
            "timeoutMs": 1000,
            "maxOutputBytes": 1024,
            "maxFileBytes": 1048576,
            "rlimits": {"nofile": 64, "nproc": 64, "fsize": 65536, "as": 1073741824}
        })
    }

    fn parse_val(v: &serde_json::Value, euid: u32, egid: u32) -> Result<(ValidatedRequest, PathBuf, Option<PathBuf>), RequestError> {
        let bytes = serde_json::to_vec(v).unwrap();
        parse_and_validate_static(&bytes, euid, egid)
    }

    #[test]
    fn valid_static_request_root() {
        let (req, cwd, out) = parse_val(&base_json(), 0, 0).unwrap();
        assert_eq!(req.identity, IdentityMode::Drop { uid: 20001, gid: 20001 });
        assert_eq!(req.grace_ms, DEFAULT_GRACE_MS);
        assert_eq!(req.rlimits.fsize, 65536);
        assert_eq!(req.rlimits.nofile, Some(64));
        assert_eq!(req.rlimits.as_limit, Some(1 << 30));
        assert_eq!(cwd, PathBuf::from("/tmp/work/scratch"));
        assert!(out.is_none());
        assert_eq!(req.request_id, "req-1");
    }

    #[test]
    fn dev_mode_allows_current_low_uid() {
        let mut v = base_json();
        v["uid"] = 1000.into();
        v["gid"] = 1000.into();
        let (req, _, _) = parse_val(&v, 1000, 1000).unwrap();
        assert_eq!(req.identity, IdentityMode::Dev);
    }

    #[test]
    fn dev_mode_rejects_other_uid_with_privilege_insufficient() {
        let mut v = base_json();
        v["uid"] = 20001.into();
        v["gid"] = 20001.into();
        let err = parse_val(&v, 1000, 1000).unwrap_err();
        assert_eq!(err.code, "PRIVILEGE_INSUFFICIENT");
        // Non-root cannot request uid 2000 either.
        v["uid"] = 2000.into();
        v["gid"] = 2000.into();
        assert_eq!(parse_val(&v, 1000, 1000).unwrap_err().code, "PRIVILEGE_INSUFFICIENT");
    }

    #[test]
    fn dev_mode_rejects_mismatched_gid() {
        let mut v = base_json();
        v["uid"] = 1000.into();
        v["gid"] = 500.into();
        assert_eq!(parse_val(&v, 1000, 1000).unwrap_err().code, "PRIVILEGE_INSUFFICIENT");
    }

    #[test]
    fn root_rejects_uid_zero_and_below_min() {
        for bad in [0u32, 1, 999, 1999] {
            let mut v = base_json();
            v["uid"] = bad.into();
            let e = parse_val(&v, 0, 0).unwrap_err();
            assert_eq!(e.code, "INVALID_UID", "uid {bad}");
        }
        let mut v = base_json();
        v["uid"] = 20001.into();
        v["gid"] = 0.into();
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_GID");
        v["gid"] = 1999.into();
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_GID");
    }

    #[test]
    fn non_root_rejects_uid_zero_as_invalid_uid() {
        let mut v = base_json();
        v["uid"] = 0.into();
        v["gid"] = 0.into();
        assert_eq!(parse_val(&v, 1000, 1000).unwrap_err().code, "INVALID_UID");
    }

    #[test]
    fn uid_above_max_rejected() {
        let mut v = base_json();
        v["uid"] = 65001.into();
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_UID");
        v["uid"] = 20001.into();
        v["gid"] = 65001.into();
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_GID");
    }

    #[test]
    fn schema_version_and_unknown_fields() {
        let mut v = base_json();
        v["schemaVersion"] = 2.into();
        let e = parse_val(&v, 0, 0).unwrap_err();
        assert_eq!(e.code, "UNSUPPORTED_SCHEMA_VERSION");
        assert_eq!(e.request_id, "req-1");

        let mut v = base_json();
        v["schemaVersion"] = "1".into();
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "UNSUPPORTED_SCHEMA_VERSION");

        let mut v = base_json();
        v.as_object_mut().unwrap().remove("schemaVersion");
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");

        let mut v = base_json();
        v["evilExtra"] = 1.into();
        let e = parse_val(&v, 0, 0).unwrap_err();
        assert_eq!(e.code, "INVALID_REQUEST");
        assert!(e.message.contains("unknown field"));
        assert_eq!(e.request_id, "req-1"); // echoed from valid partial JSON

        let mut v = base_json();
        v["rlimits"]["extraLimit"] = 5.into();
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
    }

    #[test]
    fn invalid_json_and_non_object() {
        let e = parse_and_validate_static(b"{not json", 0, 0).unwrap_err();
        assert_eq!(e.code, "INVALID_JSON");
        let e = parse_and_validate_static(b"[]", 0, 0).unwrap_err();
        assert_eq!(e.code, "INVALID_REQUEST");
        let e = parse_and_validate_static(b"", 0, 0).unwrap_err();
        assert_eq!(e.code, "INVALID_JSON");
        let big = vec![b' '; MAX_INPUT_BYTES + 1];
        let e = parse_and_validate_static(&big, 0, 0).unwrap_err();
        assert_eq!(e.code, "INVALID_REQUEST");
    }

    #[test]
    fn request_id_rules() {
        for ok in ["a", "tool-call-id", "a.b_c:d", "X1"] {
            assert!(is_valid_request_id(ok), "{ok}");
        }
        for bad in ["", ".", "..", "a/b", "a..b", "../x", "a b", "é", "a\0b", "a;rm"] {
            assert!(!is_valid_request_id(bad), "{bad:?}");
        }
        let long = "a".repeat(129);
        assert!(!is_valid_request_id(&long));
    }

    #[test]
    fn argv_rules() {
        let mut v = base_json();
        v["argv"] = serde_json::json!([]);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["argv"] = serde_json::json!([""]);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["argv"] = serde_json::json!(["./relative"]);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["argv"] = serde_json::json!(["sub/rel"]);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["argv"] = serde_json::json!(["echo", "ok"]);
        assert!(parse_val(&v, 0, 0).is_ok());
        v["argv"] = serde_json::json!(["/bin/sh", "-c", "echo hi"]);
        assert!(parse_val(&v, 0, 0).is_ok());
        v["argv"] = serde_json::json!(["/bin/sh", "a\0b"]);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["argv"] = serde_json::json!(["/bin/sh", "a".repeat(MAX_ARG_BYTES + 1)]);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["argv"] = serde_json::json!(["/bin/sh", "a".repeat(MAX_ARG_BYTES)]);
        assert!(parse_val(&v, 0, 0).is_ok());
        v["argv"] = serde_json::json!(["echo", 1]);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
    }

    #[test]
    fn env_rules() {
        let mut v = base_json();
        v["env"] = serde_json::json!({"1BAD": "x"});
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["env"] = serde_json::json!({"A-B": "x"});
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["env"] = serde_json::json!({"A=B": "x"});
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["env"] = serde_json::json!({"OK_1": "a\u{0000}b"});
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        v["env"] = serde_json::json!({"OK_1": "value"});
        assert!(parse_val(&v, 0, 0).is_ok());
        v["env"] = serde_json::json!({"PATH": 3});
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
    }

    #[test]
    fn numeric_bounds() {
        let cases: &[(&str, serde_json::Value)] = &[
            ("timeoutMs", 0.into()),
            ("timeoutMs", (MAX_TIMEOUT_MS + 1).into()),
            ("maxOutputBytes", 0.into()),
            ("maxOutputBytes", (MAX_OUTPUT_BYTES_LIMIT + 1).into()),
            ("maxFileBytes", 0.into()),
            ("maxFileBytes", (MAX_FILE_BYTES_LIMIT + 1).into()),
            ("graceMs", (MAX_GRACE_MS + 1).into()),
        ];
        for (field, val) in cases {
            let mut v = base_json();
            v[*field] = val.clone();
            let e = parse_val(&v, 0, 0).unwrap_err();
            assert_eq!(e.code, "INVALID_REQUEST", "{field} {val}");
        }
        // rlimits
        for rl in [
            serde_json::json!({"nofile": 0}),
            serde_json::json!({"nproc": 0}),
            serde_json::json!({"fsize": 0}),
            serde_json::json!({"as": 0}),
            serde_json::json!({"as": MAX_RLIMIT_VALUE + 1}),
            serde_json::json!({"nofile": -1}),
        ] {
            let mut v = base_json();
            v["rlimits"] = rl;
            assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        }
        // float timeout rejected (integer required)
        let mut v = base_json();
        v["timeoutMs"] = serde_json::json!(1000.5);
        assert_eq!(parse_val(&v, 0, 0).unwrap_err().code, "INVALID_REQUEST");
        // graceMs 0 is allowed
        let mut v = base_json();
        v["graceMs"] = 0.into();
        let (req, _, _) = parse_val(&v, 0, 0).unwrap();
        assert_eq!(req.grace_ms, 0);
    }

    #[test]
    fn fsize_falls_back_to_max_file_bytes() {
        let mut v = base_json();
        v.as_object_mut().unwrap().remove("rlimits");
        let (req, _, _) = parse_val(&v, 0, 0).unwrap();
        assert_eq!(req.rlimits.fsize, 1048576);
        assert_eq!(req.rlimits.nofile, None);
        v["rlimits"] = serde_json::json!({"nofile": 32});
        let (req, _, _) = parse_val(&v, 0, 0).unwrap();
        assert_eq!(req.rlimits.nofile, Some(32));
        assert_eq!(req.rlimits.fsize, 1048576);
    }

    #[test]
    fn relative_paths_rejected() {
        for (field, val) in [("cwd", "work/scratch"), ("workspaceRoot", "work"), ("outputDir", "logs")] {
            let mut v = base_json();
            v[field] = val.into();
            let e = parse_val(&v, 0, 0).unwrap_err();
            assert_eq!(e.code, "INVALID_REQUEST", "{field}");
            assert!(e.message.contains("absolute"), "{field}: {}", e.message);
        }
    }

    /// (requested uid, requested gid) for tests: current user in dev mode, a valid tool
    /// uid/gid pair when the test process runs as root.
    fn test_request_ids() -> (u32, u32) {
        let euid = unsafe { libc::geteuid() };
        let egid = unsafe { libc::getegid() };
        if euid == 0 {
            (MIN_TOOL_ID, MIN_TOOL_ID)
        } else {
            (euid, egid)
        }
    }

    /// (executor euid, executor egid) as seen by the code under test.
    fn test_executor_ids() -> (u32, u32) {
        (unsafe { libc::geteuid() }, unsafe { libc::getegid() })
    }

    fn temp_root(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU32, Ordering};
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("arona-exec-proto-{}-{}-{}", std::process::id(), tag, n));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn filesystem_containment_and_symlink_escape() {
        let root = temp_root("fs");
        let scratch = root.join("scratch");
        let nested = scratch.join("deeper");
        fs::create_dir_all(&nested).unwrap();
        let outside = temp_root("outside");
        let link_out = scratch.join("escape");
        symlink(&outside, &link_out).unwrap();
        let link_in = scratch.join("inside-link");
        symlink(&nested, &link_in).unwrap();

        let (req_uid, req_gid) = test_request_ids();
        let (euid, egid) = test_executor_ids();
        let make = |cwd: &Path| -> Result<ValidatedRequest, RequestError> {
            let mut v = base_json();
            v["uid"] = req_uid.into();
            v["gid"] = req_gid.into();
            v["workspaceRoot"] = root.to_str().unwrap().into();
            v["cwd"] = cwd.to_str().unwrap().into();
            let bytes = serde_json::to_vec(&v).unwrap();
            parse_and_validate(&bytes, euid, egid)
        };
        // Direct cwd inside root ok.
        let req = make(&scratch).unwrap();
        assert!(path_is_within(&req.workspace_real, &req.cwd_real));
        // Nested ok.
        assert!(make(&nested).is_ok());
        // cwd == workspaceRoot allowed.
        assert!(make(&root).is_ok());
        // Internal symlink allowed (realpath stays inside).
        let req = make(&link_in).unwrap();
        assert!(path_is_within(&req.workspace_real, &req.cwd_real));
        // Symlink escape rejected.
        let e = make(&link_out).unwrap_err();
        assert_eq!(e.code, "CWD_OUTSIDE_WORKSPACE");
        // '..' traversal rejected.
        let e = make(&scratch.join("..").join("..").join("etc")).unwrap_err();
        assert!(e.code == "CWD_OUTSIDE_WORKSPACE" || e.code == "INVALID_CWD", "{}", e.code);
        // Missing cwd rejected.
        assert_eq!(make(&scratch.join("missing")).unwrap_err().code, "INVALID_CWD");
        // Missing workspaceRoot rejected.
        let mut v = base_json();
        v["uid"] = req_uid.into();
        v["gid"] = req_gid.into();
        v["workspaceRoot"] = root.join("nope").to_str().unwrap().into();
        v["cwd"] = scratch.to_str().unwrap().into();
        let e = parse_and_validate(&serde_json::to_vec(&v).unwrap(), euid, egid).unwrap_err();
        assert_eq!(e.code, "INVALID_WORKSPACE_ROOT");

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn path_is_within_component_aware() {
        assert!(path_is_within(Path::new("/a/b"), Path::new("/a/b")));
        assert!(path_is_within(Path::new("/a/b"), Path::new("/a/b/c")));
        assert!(!path_is_within(Path::new("/a/b"), Path::new("/a/bc")));
        assert!(!path_is_within(Path::new("/a/b"), Path::new("/a")));
        assert!(!path_is_within(Path::new("/a/b"), Path::new("/x")));
        assert!(path_is_within(Path::new("/"), Path::new("/anything")));
    }

    #[test]
    fn output_dir_checks() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_root("outdir");
        let scratch = root.join("scratch");
        let logs = root.join("logs");
        fs::create_dir_all(&scratch).unwrap();
        fs::create_dir_all(&logs).unwrap();
        fs::set_permissions(&scratch, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&logs, fs::Permissions::from_mode(0o700)).unwrap();
        let (req_uid, req_gid) = test_request_ids();
        let (euid, egid) = test_executor_ids();
        let make = |dir: &Path| -> Result<ValidatedRequest, RequestError> {
            let mut v = base_json();
            v["uid"] = req_uid.into();
            v["gid"] = req_gid.into();
            v["workspaceRoot"] = root.to_str().unwrap().into();
            v["cwd"] = scratch.to_str().unwrap().into();
            v["outputDir"] = dir.to_str().unwrap().into();
            parse_and_validate(&serde_json::to_vec(&v).unwrap(), euid, egid)
        };
        assert!(make(&logs).is_ok());
        // Missing outputDir.
        assert_eq!(make(&root.join("missing")).unwrap_err().code, "INVALID_OUTPUT_DIR");
        // A file is not a directory.
        let file_path = root.join("not-a-dir");
        fs::write(&file_path, b"x").unwrap();
        assert_eq!(make(&file_path).unwrap_err().code, "INVALID_OUTPUT_DIR");
        // Group/world-writable output dir rejected.
        fs::set_permissions(&logs, fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(make(&logs).unwrap_err().code, "INVALID_OUTPUT_DIR");
        fs::set_permissions(&logs, fs::Permissions::from_mode(0o700)).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn error_result_shape() {
        let r = error_result("id-1", "INVALID_UID", "bad", 7);
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["schemaVersion"], 1);
        assert_eq!(v["requestId"], "id-1");
        assert_eq!(v["ok"], false);
        assert!(v["exitCode"].is_null());
        assert!(v["signal"].is_null());
        assert_eq!(v["timedOut"], false);
        assert_eq!(v["durationMs"], 7);
        assert_eq!(v["stdout"], "");
        assert_eq!(v["stderr"], "");
        assert_eq!(v["errorCode"], "INVALID_UID");
        assert_eq!(v["error"], "bad");
        assert!(v.get("artifacts").is_none());
    }
}
