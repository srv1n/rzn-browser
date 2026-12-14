//! Native Messaging host that forwards browser extension messages to the local runtime.
//!
//! Chrome owns this process, so this binary stays a thin extension-to-supervisor
//! bridge over the supervisor `rzn.local` IPC path.
//!
//! Chrome/Edge native messaging framing:
//!   [4-byte little-endian length][UTF-8 JSON bytes]
//!
//! Usage:
//!   rzn-native-host [--socket <path>] [--token <path>]
//!
//! Env overrides:
//!   RZN_APP_BASE_DIR
//!   RZN_SUPERVISOR_APP_BASE, RZN_NATIVE_APP_BASE, RZN_APP_BASE, APP_BASE
//!   RZN_LOCAL_RUNTIME_SOCKET_PATH, RZN_LOCAL_RUNTIME_TOKEN_PATH
//!   RZN_SUPERVISOR_SOCKET_PATH, RZN_SUPERVISOR_TOKEN_PATH

use anyhow::{anyhow, Context, Result};
use interprocess::local_socket::{
    tokio::Stream as LocalSocketStream, traits::tokio::Stream as _, GenericFilePath, ToFsName,
};
use rzn_core::framing::{read_frame, write_frame, MAX_FRAME_SIZE};
use rzn_core::runtime_paths::{
    candidate_app_bases as shared_candidate_app_bases, first_env_path,
    infer_app_base_from_executable, supervisor_paths_for_app_base, APP_BASE_ENV_KEYS,
    SUPERVISOR_SOCKET_ENV_KEYS, SUPERVISOR_TOKEN_ENV_KEYS,
};
use rzn_core::secure_files::{cleanup_secure_artifacts, secure_dir, write_secret_file};
use serde_json::json;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::task::JoinSet;
use tokio::time::{timeout, Duration, Instant};
use tracing::{info, warn};
use uuid::Uuid;

mod cloud;

const CHROME_TO_NATIVE_HOST_MAX_BYTES: usize = 64 * 1024 * 1024; // Chrome protocol limit.
const NATIVE_HOST_TO_CHROME_MAX_BYTES: usize = 1024 * 1024; // Chrome protocol limit.
const EXTENSION_CALL_TIMEOUT_MS: u64 = 20000;
const LOCAL_RUNTIME_PROTOCOL: &str = "rzn.local";
const SUPERVISOR_EXTENSION_CALL_METHOD: &str = "native_host.extension_call";
const SUPERVISOR_JOB_MESSAGE_METHOD: &str = "native_host.job_message";
const SUPERVISOR_SHUTDOWN_METHOD: &str = "native_host.shutdown";
const STDOUT_HEARTBEAT_INTERVAL_MS: u64 = 20_000;
const STDOUT_HEARTBEAT_CMD: &str = "native_host_heartbeat";
const NATIVE_READER_EXIT_UPSTREAM_FLUSH_GRACE_MS: u64 = 1_000;
const SUPERVISOR_RESPAWN_COOLDOWN_MS: u64 = 5_000;
const SUPERVISOR_RESPAWN_COOLDOWN_MAX_MS: u64 = 60_000;
const ENDPOINT_POLL_BASE_MS: u64 = 250;
const ENDPOINT_POLL_CAP_MS: u64 = 5_000;
const SUPERVISOR_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const SUPERVISOR_RPC_DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const SUPERVISOR_LOCK_FILENAME: &str = "rzn-supervisor.lock";
const SUPERVISOR_OWNER_LOCK_FILENAME: &str = "rzn-supervisor-owner.lock";
#[cfg(target_os = "macos")]
const SUPERVISOR_OWNER_TRANSITION_LOCK_FILENAME: &str = "rzn-supervisor-owner-transition.lock";
const SUPERVISOR_OWNER_MARKER_FILENAME: &str = "supervisor-owner.json";
const SUPERVISOR_OWNER_STOP_FILENAME: &str = "rzn-supervisor-owner.stop";
const SUPERVISOR_LAUNCH_GATED_ENV: &str = "RZN_SUPERVISOR_LAUNCH_GATED";
const SUPERVISOR_LAUNCHD_LABEL: &str = "com.rzn.browser.runtime-owner";
const UPSTREAM_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const UPSTREAM_QUEUE_CAPACITY: usize = 64;
const UPSTREAM_RESERVED_SLOTS: usize = 8;
// The supervisor allows 8 KiB for the event itself. Allow room for its binding and envelope.
const JOB_EVENT_FRAME_MAX_BYTES: usize = 9 * 1024;
const MAX_INFLIGHT_EXTENSION_CALLS: usize = 128;
const OVERSIZE_ARTIFACT_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const OVERSIZE_ARTIFACT_MAX_FILES: usize = 50;
static NATIVE_HOST_BOOT_ID: OnceLock<String> = OnceLock::new();
static LOST_UPSTREAM_RESPONSES: AtomicU64 = AtomicU64::new(0);
static LATE_EXTENSION_RESPONSES: AtomicU64 = AtomicU64::new(0);

async fn send_upstream(tx: &mpsc::Sender<Vec<u8>>, bytes: Vec<u8>) {
    if tx.send(bytes).await.is_err() {
        LOST_UPSTREAM_RESPONSES.fetch_add(1, Ordering::Relaxed);
    }
}

fn init_logging() {
    let log_dir = candidate_app_bases()
        .into_iter()
        .next()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("logs");
    let _ = std::fs::create_dir_all(&log_dir);
    let path = log_dir.join("native-host.log");
    if path
        .metadata()
        .is_ok_and(|metadata| metadata.len() > 10 * 1024 * 1024)
    {
        let _ = std::fs::rename(&path, log_dir.join("native-host.log.1"));
    }
    let file = OpenOptions::new().create(true).append(true).open(path).ok();
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let builder = tracing_subscriber::fmt().with_env_filter(filter);
    if let Some(file) = file {
        builder
            .with_writer(move || file.try_clone().expect("clone native-host log"))
            .init();
    } else {
        builder.with_writer(std::io::stderr).init();
    }
}

fn native_host_boot_id() -> &'static str {
    NATIVE_HOST_BOOT_ID
        .get_or_init(|| format!("native-host-{}", Uuid::new_v4()))
        .as_str()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum RuntimeBridgeKind {
    SupervisorLocal,
}

impl RuntimeBridgeKind {
    fn label(self) -> &'static str {
        match self {
            Self::SupervisorLocal => "supervisor_local",
        }
    }

    fn protocol(self) -> &'static str {
        match self {
            Self::SupervisorLocal => LOCAL_RUNTIME_PROTOCOL,
        }
    }
}

#[derive(Clone, Debug)]
struct UpstreamEndpoint {
    kind: RuntimeBridgeKind,
    socket_path: PathBuf,
    token_path: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct UpstreamKey {
    kind: RuntimeBridgeKind,
    socket_path: PathBuf,
    token_path: PathBuf,
}

// The endpoint manager reserves a key while the connection task installs its writer.
type ActiveBridges = Arc<Mutex<HashMap<UpstreamKey, Option<mpsc::Sender<Vec<u8>>>>>>;

impl From<&UpstreamEndpoint> for UpstreamKey {
    fn from(value: &UpstreamEndpoint) -> Self {
        Self {
            kind: value.kind,
            socket_path: value.socket_path.clone(),
            token_path: value.token_path.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct NativeHostLaunchContext {
    socket: Option<String>,
    token: Option<String>,
    caller_origin: Option<String>,
    parent_window: Option<String>,
    extra_args: Vec<String>,
}

impl NativeHostLaunchContext {
    fn from_env_args() -> Self {
        parse_launch_context(std::env::args().skip(1))
    }
}

fn parse_launch_context<I, S>(args: I) -> NativeHostLaunchContext
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut context = NativeHostLaunchContext::default();
    let mut args = args.into_iter().map(Into::into);
    while let Some(arg) = args.next() {
        if let Some(value) = arg.strip_prefix("--socket=") {
            context.socket = Some(value.to_string());
            continue;
        }
        if arg == "--socket" {
            match args.next() {
                Some(value) => context.socket = Some(value),
                None => context.extra_args.push(arg),
            }
            continue;
        }

        if let Some(value) = arg.strip_prefix("--token=") {
            context.token = Some(value.to_string());
            continue;
        }
        if arg == "--token" {
            match args.next() {
                Some(value) => context.token = Some(value),
                None => context.extra_args.push(arg),
            }
            continue;
        }

        if let Some(value) = arg.strip_prefix("--parent-window=") {
            context.parent_window = Some(value.to_string());
            continue;
        }
        if arg == "--parent-window" {
            match args.next() {
                Some(value) => context.parent_window = Some(value),
                None => context.extra_args.push(arg),
            }
            continue;
        }

        if is_valid_caller_origin(&arg) {
            if context.caller_origin.is_none() {
                context.caller_origin = Some(arg);
            } else {
                context.extra_args.push(arg);
            }
            continue;
        }

        context.extra_args.push(arg);
    }
    context
}

fn is_valid_caller_origin(value: &str) -> bool {
    let Some(extension_id) = value.strip_prefix("chrome-extension://") else {
        return false;
    };
    let Some(extension_id) = extension_id.strip_suffix('/') else {
        return false;
    };
    extension_id.len() == 32 && extension_id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

fn explicit_supervisor_token_path(arg: Option<String>) -> Option<PathBuf> {
    if let Some(arg) = arg
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(arg));
    }
    explicit_env_path(SUPERVISOR_TOKEN_ENV_KEYS)
}

fn explicit_supervisor_socket_path(arg: Option<String>) -> Option<PathBuf> {
    if let Some(arg) = arg
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(arg));
    }
    explicit_env_path(SUPERVISOR_SOCKET_ENV_KEYS)
}

fn explicit_env_path(keys: &[&str]) -> Option<PathBuf> {
    first_env_path(keys)
}

fn candidate_app_bases() -> Vec<PathBuf> {
    if let Some(base) = explicit_env_path(APP_BASE_ENV_KEYS) {
        return vec![base];
    }

    let mut bases = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(base) = infer_app_base_from_executable(&exe) {
            bases.push(base);
        }
    }
    for base in shared_candidate_app_bases() {
        if !bases.iter().any(|existing| existing == &base) {
            bases.push(base);
        }
    }
    bases
}

#[derive(Clone, Debug)]
struct BaseCandidate {
    base: PathBuf,
}

fn supervisor_paths_for_base(base: &Path) -> (PathBuf, PathBuf) {
    supervisor_paths_for_app_base(base)
}

fn discover_base_candidates() -> Vec<BaseCandidate> {
    let mut out = Vec::new();
    for base in candidate_app_bases() {
        out.push(BaseCandidate { base });
    }
    out
}

fn candidate_endpoints_from_bases(
    bases: &[BaseCandidate],
    supervisor_socket_override: Option<PathBuf>,
    supervisor_token_override: Option<PathBuf>,
) -> Vec<UpstreamEndpoint> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    let mut push_unique = |endpoint: UpstreamEndpoint| {
        let key = (
            endpoint.kind,
            endpoint.socket_path.clone(),
            endpoint.token_path.clone(),
        );
        if seen.insert(key) {
            out.push(endpoint);
        }
    };

    if let (Some(sock), Some(tok)) = (
        supervisor_socket_override.as_ref(),
        supervisor_token_override.as_ref(),
    ) {
        push_unique(UpstreamEndpoint {
            kind: RuntimeBridgeKind::SupervisorLocal,
            socket_path: sock.clone(),
            token_path: tok.clone(),
        });
    }

    for candidate in bases {
        let (supervisor_socket, supervisor_token) = supervisor_paths_for_base(&candidate.base);
        if supervisor_socket.exists() && supervisor_token.exists() {
            push_unique(UpstreamEndpoint {
                kind: RuntimeBridgeKind::SupervisorLocal,
                socket_path: supervisor_socket,
                token_path: supervisor_token,
            });
        }
    }

    out
}

fn candidate_endpoints(
    socket_arg: Option<String>,
    token_arg: Option<String>,
) -> Vec<UpstreamEndpoint> {
    let supervisor_socket_override = explicit_supervisor_socket_path(socket_arg);
    let supervisor_token_override = explicit_supervisor_token_path(token_arg);

    let bases = discover_base_candidates();
    candidate_endpoints_from_bases(
        &bases,
        supervisor_socket_override,
        supervisor_token_override,
    )
}

#[derive(Debug, PartialEq, Eq)]
struct SupervisorLaunch {
    executable: PathBuf,
    app_base: PathBuf,
}

fn supervisor_launch_from_executable(native_host_executable: &Path) -> Option<SupervisorLaunch> {
    let resolved = std::fs::canonicalize(native_host_executable)
        .unwrap_or_else(|_| native_host_executable.to_path_buf());
    let app_base = infer_app_base_from_executable(&resolved)?;
    let executable = resolved
        .parent()?
        .join(format!("rzn-browser{}", std::env::consts::EXE_SUFFIX));
    Some(SupervisorLaunch {
        executable,
        app_base,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalSupervisorSpawn {
    Started,
    AlreadyOwned,
    RequestedManagedOwner,
}

#[derive(Debug)]
// Only the macOS flock path reads the file; elsewhere the lock is a no-op.
struct OwnerTransitionLock(
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))] Option<std::fs::File>,
);

impl Drop for OwnerTransitionLock {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(file) = self.0.as_ref() {
            use std::os::fd::AsRawFd;
            unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) };
        }
    }
}

async fn acquire_owner_transition_lock(app_base: &Path) -> Result<OwnerTransitionLock> {
    let run_dir = app_base.join("run");
    std::fs::create_dir_all(&run_dir)?;
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(run_dir.join(SUPERVISOR_OWNER_TRANSITION_LOCK_FILENAME))?;
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                return Ok(OwnerTransitionLock(Some(file)));
            }
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::WouldBlock {
                if Instant::now() >= deadline {
                    return Err(anyhow!(
                        "timed out waiting for supervisor owner transition lock"
                    ));
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            } else if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error).context("acquire supervisor owner transition lock");
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(OwnerTransitionLock(None))
    }
}

fn lock_is_held(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let Ok(file) = OpenOptions::new().read(true).write(true).open(path) else {
            return false;
        };
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return true;
        }
        unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) };
        false
    }
    #[cfg(not(unix))]
    {
        path.exists()
    }
}

#[derive(serde::Deserialize)]
struct ManagedOwnerMarker {
    schema: u32,
    kind: String,
    label: String,
}

fn managed_owner_label(app_base: &Path) -> Result<Option<String>> {
    let marker_path = app_base.join("run").join(SUPERVISOR_OWNER_MARKER_FILENAME);
    let bytes = match std::fs::read(&marker_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("read managed supervisor marker"),
    };
    let marker: ManagedOwnerMarker =
        serde_json::from_slice(&bytes).context("parse managed supervisor marker")?;
    if marker.schema != 1
        || marker.kind != "launchd-agent"
        || marker.label != SUPERVISOR_LAUNCHD_LABEL
    {
        return Err(anyhow!("unsupported managed supervisor marker"));
    }
    Ok(Some(marker.label))
}

fn kickstart_managed_owner(label: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let target = format!("gui/{}/{}", unsafe { libc::getuid() }, label);
        let output = std::process::Command::new("/bin/launchctl")
            .arg("kickstart")
            .arg(target)
            .output()
            .context("request managed supervisor LaunchAgent start")?;
        if !output.status.success() {
            return Err(anyhow!(
                "managed supervisor LaunchAgent start failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = label;
        Err(anyhow!(
            "managed supervisor owner is supported only on macOS"
        ))
    }
}

async fn spawn_local_supervisor() -> Result<LocalSupervisorSpawn> {
    let native_host_executable =
        std::env::current_exe().context("resolve native host executable")?;
    let launch = supervisor_launch_from_executable(&native_host_executable)
        .context("infer installed supervisor location")?;
    if !launch.executable.is_file() {
        return Err(anyhow!(
            "sibling supervisor executable not found at {}",
            launch.executable.display()
        ));
    }

    let _transition = acquire_owner_transition_lock(&launch.app_base).await?;
    let run_dir = launch.app_base.join("run");
    std::fs::create_dir_all(&run_dir)?;
    if let Some(label) = managed_owner_label(&launch.app_base)? {
        let _ = std::fs::remove_file(run_dir.join(SUPERVISOR_OWNER_STOP_FILENAME));
        kickstart_managed_owner(&label)?;
        return Ok(LocalSupervisorSpawn::RequestedManagedOwner);
    }
    if lock_is_held(&run_dir.join(SUPERVISOR_OWNER_LOCK_FILENAME))
        || lock_is_held(&run_dir.join(SUPERVISOR_LOCK_FILENAME))
    {
        return Ok(LocalSupervisorSpawn::AlreadyOwned);
    }

    let mut command = std::process::Command::new(&launch.executable);
    let log_dir = run_dir;
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("supervisor.log"))?;
    command
        .arg("supervisor")
        .arg("serve")
        .arg("--app-base")
        .arg(&launch.app_base)
        .env(SUPERVISOR_LAUNCH_GATED_ENV, "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(log);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    let mut child = spawn_detached_windows(&mut command)?;
    #[cfg(not(windows))]
    let mut child = command.spawn().context("spawn sibling supervisor")?;
    // ponytail: reap in a plain thread rather than a tokio task, since
    // std::process::Child::wait is blocking and this fn is sync.
    std::thread::spawn(move || match child.wait() {
        Ok(status) => info!("sibling supervisor exited: {:?}", status),
        Err(error) => warn!("failed to reap sibling supervisor: {}", error),
    });
    let lock_path = launch.app_base.join("run").join(SUPERVISOR_LOCK_FILENAME);
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        if lock_is_held(&lock_path) {
            return Ok(LocalSupervisorSpawn::Started);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err(anyhow!(
        "spawned supervisor did not claim its process lock within 30 seconds"
    ))
}

/// Windows has no service owner for the supervisor (spec 14.8): the native host starts it in
/// its own process group with no console, and out of the browser's job object when the job
/// allows that, so closing the browser does not end the supervisor and its fleet loop.
#[cfg(windows)]
fn spawn_detached_windows(command: &mut std::process::Command) -> Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let flags = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
    match command
        .creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
    {
        Ok(child) => Ok(child),
        // A job without breakaway rights refuses the flag; start inside it instead.
        Err(_) => command
            .creation_flags(flags)
            .spawn()
            .context("spawn sibling supervisor"),
    }
}

/// Whether a failed connect attempt to a supervisor endpoint indicates a
/// supervisor is not running (safe to spawn one) or is running but rejected
/// the connection/handshake (do not spawn a duplicate).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SupervisorProbe {
    Absent,
    Present,
}

fn classify_supervisor_connect_error(error: &anyhow::Error) -> SupervisorProbe {
    for cause in error.chain() {
        if let Some(io_err) = cause.downcast_ref::<std::io::Error>() {
            return match io_err.kind() {
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => {
                    SupervisorProbe::Absent
                }
                _ => SupervisorProbe::Present,
            };
        }
    }
    // No io::Error in the chain means the socket connected fine and the
    // failure came from the handshake (rejected token, timeout, closed
    // mid-hello) — a supervisor is present, don't spawn another one.
    SupervisorProbe::Present
}

/// Doubles `current_ms`, capped at `cap_ms`. Pure, used for both the
/// supervisor-respawn cooldown and the endpoint-poll interval.
fn next_backoff_ms(current_ms: u64, cap_ms: u64) -> u64 {
    current_ms.saturating_mul(2).min(cap_ms)
}

/// Applies +/-20% jitter to `base_ms`, derived from `Uuid::new_v4()` bytes
/// (no rand dependency needed since uuid is already pulled in).
fn jitter_ms(base_ms: u64) -> u64 {
    if base_ms == 0 {
        return 0;
    }
    let bytes = Uuid::new_v4().into_bytes();
    let raw = u16::from_le_bytes([bytes[0], bytes[1]]);
    let percent = (raw as i64 * 40 / 65535) - 20; // -20..=20
    let delta = (base_ms as i64 * percent) / 100;
    (base_ms as i64 + delta).max(1) as u64
}

async fn connect_upstream_runtime(
    endpoint: &UpstreamEndpoint,
    launch_context: &NativeHostLaunchContext,
) -> Result<LocalSocketStream> {
    match endpoint.kind {
        RuntimeBridgeKind::SupervisorLocal => {
            connect_supervisor_runtime(&endpoint.socket_path, &endpoint.token_path, launch_context)
                .await
        }
    }
}

async fn connect_supervisor_runtime(
    socket_path: &Path,
    token_path: &Path,
    launch_context: &NativeHostLaunchContext,
) -> Result<LocalSocketStream> {
    timeout(
        SUPERVISOR_CONNECT_TIMEOUT,
        connect_supervisor_runtime_inner(socket_path, token_path, launch_context),
    )
    .await
    .map_err(|_| anyhow!("Supervisor runtime.hello timed out after 5s"))?
}

async fn connect_supervisor_runtime_inner(
    socket_path: &Path,
    token_path: &Path,
    launch_context: &NativeHostLaunchContext,
) -> Result<LocalSocketStream> {
    let token = tokio::fs::read_to_string(token_path)
        .await
        .with_context(|| format!("read supervisor token {:?}", token_path))?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(anyhow!("Supervisor token is empty at {:?}", token_path));
    }

    let name = socket_path
        .to_path_buf()
        .to_fs_name::<GenericFilePath>()
        .map_err(|e| anyhow!("Invalid supervisor socket path {:?}: {}", socket_path, e))?;

    let mut stream = LocalSocketStream::connect(name)
        .await
        .with_context(|| format!("connect supervisor socket {:?}", socket_path))?;

    let request_id = format!("native-host-hello-{}", Uuid::new_v4());
    let mut params = json!({
        "version": LOCAL_RUNTIME_PROTOCOL,
        "token": token,
        "role": "native_host_bridge",
        "client": native_host_client_metadata(RuntimeBridgeKind::SupervisorLocal),
        "capabilities": {
            "chrome_native_messaging": true,
            "extension_rpc": true,
            "accepts_extension_call_method": SUPERVISOR_EXTENSION_CALL_METHOD
        },
        "cloud": cloud::native_host_cloud_bridge_status()
    });
    merge_native_host_launch_metadata(&mut params, launch_context);

    let handshake = json!({
        "jsonrpc": "2.0",
        "id": request_id,
        "method": "runtime.hello",
        "params": params
    });
    write_frame(&mut stream, serde_json::to_vec(&handshake)?.as_slice()).await?;
    let resp = read_frame(&mut stream).await?;
    let Some(resp) = resp else {
        return Err(anyhow!("Supervisor closed during runtime.hello"));
    };
    let v: serde_json::Value = serde_json::from_slice(&resp)?;
    let ok = v.get("ok").and_then(|v| v.as_bool()) == Some(true)
        || v.pointer("/result/ok").and_then(|v| v.as_bool()) == Some(true);
    if !ok {
        return Err(anyhow!("Supervisor runtime.hello failed: {}", v));
    }
    Ok(stream)
}

fn merge_native_host_launch_metadata(params: &mut Value, launch_context: &NativeHostLaunchContext) {
    let Some(params) = params.as_object_mut() else {
        return;
    };
    params.insert(
        "native_host_pid".to_string(),
        Value::Number(std::process::id().into()),
    );
    params.insert(
        "native_host_boot_id".to_string(),
        Value::String(native_host_boot_id().to_string()),
    );
    if let Some(caller_origin) = launch_context.caller_origin.as_ref() {
        params.insert(
            "caller_origin".to_string(),
            Value::String(caller_origin.clone()),
        );
    }
    params.insert(
        "launch".to_string(),
        json!({
            "parent_window": launch_context.parent_window,
            "has_socket_override": launch_context.socket.as_ref().is_some_and(|value| !value.trim().is_empty()),
            "has_token_override": launch_context.token.as_ref().is_some_and(|value| !value.trim().is_empty()),
            "extra_arg_count": launch_context.extra_args.len(),
        }),
    );
}

async fn connect_supervisor_client(
    socket_path: &Path,
    token_path: &Path,
) -> Result<LocalSocketStream> {
    let token = tokio::fs::read_to_string(token_path)
        .await
        .with_context(|| format!("read supervisor token {:?}", token_path))?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(anyhow!("Supervisor token is empty at {:?}", token_path));
    }

    let name = socket_path
        .to_path_buf()
        .to_fs_name::<GenericFilePath>()
        .map_err(|e| anyhow!("Invalid supervisor socket path {:?}: {}", socket_path, e))?;

    let mut stream = LocalSocketStream::connect(name)
        .await
        .with_context(|| format!("connect supervisor client socket {:?}", socket_path))?;

    let handshake = json!({
        "type": "rzn_local_handshake",
        "v": 1,
        "token": token,
        "client": native_host_client_metadata(RuntimeBridgeKind::SupervisorLocal)
    });
    write_frame(&mut stream, serde_json::to_vec(&handshake)?.as_slice()).await?;
    let resp = read_frame(&mut stream).await?;
    let Some(resp) = resp else {
        return Err(anyhow!("Supervisor closed during client handshake"));
    };
    let v: Value = serde_json::from_slice(&resp)?;
    if v.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(anyhow!("Supervisor client handshake failed: {}", v));
    }
    Ok(stream)
}

async fn call_supervisor_client(
    socket_arg: Option<String>,
    token_arg: Option<String>,
    method: &str,
    params: Value,
    deadline_method: &str,
) -> Result<Value> {
    let deadline = supervisor_rpc_timeout(deadline_method);
    timeout(
        deadline,
        call_supervisor_client_inner(socket_arg, token_arg, method, params),
    )
    .await
    .map_err(|_| {
        anyhow!(
            "SUPERVISOR_RPC_TIMEOUT: supervisor RPC {} timed out after {}ms",
            deadline_method,
            deadline.as_millis()
        )
    })?
}

fn supervisor_rpc_timeout(method: &str) -> Duration {
    match method {
        "diagnostics.export" => Duration::from_secs(60),
        "logs.tail" => Duration::from_secs(30),
        _ => SUPERVISOR_RPC_DEFAULT_TIMEOUT,
    }
}

async fn call_supervisor_client_inner(
    socket_arg: Option<String>,
    token_arg: Option<String>,
    method: &str,
    params: Value,
) -> Result<Value> {
    let endpoints = candidate_endpoints(socket_arg, token_arg);
    let mut last_error: Option<anyhow::Error> = None;
    for endpoint in endpoints
        .into_iter()
        .filter(|endpoint| endpoint.kind == RuntimeBridgeKind::SupervisorLocal)
    {
        match connect_supervisor_client(&endpoint.socket_path, &endpoint.token_path).await {
            Ok(mut stream) => {
                let id = format!("native-host-control-{}", Uuid::new_v4());
                let request = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params
                });
                write_frame(&mut stream, serde_json::to_vec(&request)?.as_slice()).await?;
                let response = read_frame(&mut stream).await?;
                let Some(response) = response else {
                    return Err(anyhow!("Supervisor closed during {}", method));
                };
                let value: Value = serde_json::from_slice(&response)?;
                if let Some(error) = value.get("error") {
                    return Err(anyhow!("Supervisor {} failed: {}", method, error));
                }
                return Ok(value.get("result").cloned().unwrap_or(value));
            }
            Err(error) => {
                last_error = Some(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow!("No supervisor endpoint available")))
}

fn native_host_client_metadata(kind: RuntimeBridgeKind) -> Value {
    json!({
        "name": "rzn-native-host",
        "kind": "native_host",
        "pid": std::process::id(),
        "boot_id": native_host_boot_id(),
        "version": env!("CARGO_PKG_VERSION"),
        "bridge_kind": kind.label(),
        "protocol": kind.protocol()
    })
}

async fn read_native_message<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    if let Err(e) = reader.read_exact(&mut len_buf).await {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            return Ok(None);
        }
        return Err(e).context("read native length");
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len > CHROME_TO_NATIVE_HOST_MAX_BYTES {
        return Err(anyhow!("Native message too large: {} bytes", len));
    }
    let mut buf = vec![0u8; len];
    reader
        .read_exact(&mut buf)
        .await
        .context("read native payload")?;
    Ok(Some(buf))
}

/// Parse a Chrome-to-host message. Chrome encodes lone UTF-16 surrogates
/// (an emoji cut in half by a JS `slice`) as `\udXXX` escapes, which serde
/// rejects; dropping the message leaves the step waiting for its watchdog.
/// On that failure, retry with lone surrogates replaced by U+FFFD.
fn parse_extension_message(msg: &[u8]) -> serde_json::Result<Value> {
    serde_json::from_slice(msg).or_else(|err| {
        serde_json::from_slice(&replace_lone_surrogate_escapes(msg)).map_err(|_| err)
    })
}

fn replace_lone_surrogate_escapes(json: &[u8]) -> Vec<u8> {
    let unit_at = |i: usize| -> Option<u16> {
        let hex = json.get(i..i + 6)?;
        if hex[0] != b'\\' || hex[1] != b'u' {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(&hex[2..]).ok()?, 16).ok()
    };
    let mut out = Vec::with_capacity(json.len());
    let mut i = 0;
    while i < json.len() {
        if json[i] != b'\\' {
            out.push(json[i]);
            i += 1;
            continue;
        }
        let len = match unit_at(i) {
            Some(0xD800..=0xDBFF) if matches!(unit_at(i + 6), Some(0xDC00..=0xDFFF)) => 12,
            Some(0xD800..=0xDFFF) => {
                out.extend_from_slice(b"\\ufffd");
                i += 6;
                continue;
            }
            Some(_) => 6,
            // Any other escape (`\\`, `\"`, ...) is two bytes; copying both
            // keeps an escaped backslash from being read as a `\u` start.
            None => 2,
        };
        let end = (i + len).min(json.len());
        out.extend_from_slice(&json[i..end]);
        i = end;
    }
    out
}

async fn write_native_message<W: AsyncWrite + Unpin>(writer: &mut W, payload: &[u8]) -> Result<()> {
    let len = payload.len();
    if len > NATIVE_HOST_TO_CHROME_MAX_BYTES {
        return Err(anyhow!(
            "Native host-to-Chrome message too large: {} bytes",
            len
        ));
    }
    let len_buf = (len as u32).to_le_bytes();
    writer.write_all(&len_buf).await?;
    writer.write_all(payload).await?;
    writer.flush().await?;
    Ok(())
}

fn id_key(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn extension_response_id(value: &Value) -> Option<String> {
    value
        .get("req_id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            value
                .get("task_id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .or_else(|| value.get("id").and_then(id_key))
}

fn extension_protocol_error_response(value: &Value, req_id: &str, message: &str) -> Value {
    let mut response = json!({
        "req_id": req_id,
        "success": false,
        "error_code": "EXTENSION_PROTOCOL_ERROR",
        "error": message,
        "error_msg": message,
        "raw_response": value,
    });
    if let Some(task_id) = value.get("task_id").cloned() {
        response["task_id"] = task_id;
    }
    if let Some(lease_id) = value.get("lease_id").cloned() {
        response["lease_id"] = lease_id;
    }
    response
}

fn pending_extension_response(value: &Value) -> Option<(String, Value)> {
    let req_id = extension_response_id(value)?;
    if value.get("success").and_then(Value::as_bool).is_some() {
        Some((req_id, value.clone()))
    } else {
        Some((
            req_id.clone(),
            extension_protocol_error_response(
                value,
                &req_id,
                "extension response matched pending request but did not include boolean success",
            ),
        ))
    }
}

fn encode_job_notification(mut value: Value) -> Result<Option<(Vec<u8>, bool)>> {
    if value.get("req_id").is_some() || value.get("task_id").is_some() || value.get("id").is_some()
    {
        return Err(anyhow!("job notifications must be unsolicited"));
    }
    let payload = value["payload"].take();
    let Some(fields) = payload.as_object() else {
        return Err(anyhow!("missing job notification payload"));
    };
    let message = &payload["message"];
    if fields.len() != 2
        || !payload["requester"]
            .as_str()
            .is_some_and(|id| (1..=256).contains(&id.len()))
        || !message["job_id"]
            .as_str()
            .is_some_and(|id| (1..=256).contains(&id.len()))
    {
        return Err(anyhow!("invalid job notification requester or job ID"));
    }
    let best_effort = match message["type"].as_str() {
        Some("job_event") => true,
        Some("job_status_reply" | "job_cancel_reply" | "job_error") => false,
        _ => return Err(anyhow!("unsupported job notification type")),
    };
    let mut notification = json!({
        "jsonrpc": "2.0",
        "method": SUPERVISOR_JOB_MESSAGE_METHOD,
        "params": payload,
    });
    let bytes = serde_json::to_vec(&notification)?;
    if best_effort && bytes.len() > JOB_EVENT_FRAME_MAX_BYTES {
        return Ok(None);
    }
    if bytes.len() <= MAX_FRAME_SIZE {
        return Ok(Some((bytes, best_effort)));
    }

    // The browser frame can be larger than the local socket frame. Preserve the
    // terminal notification and its binding, but discard the oversized result.
    let job_id = notification["params"]["message"]["job_id"].take();
    notification["params"]["message"] = json!({
        "type": "job_error",
        "job_id": job_id,
        "code": "result_too_large",
        "message": "The job result exceeds the local transport limit.",
    });
    Ok(Some((serde_json::to_vec(&notification)?, false)))
}

async fn forward_job_notification(value: Value, active_bridges: &ActiveBridges) -> Result<()> {
    let writer = {
        let bridges = active_bridges.lock().await;
        // A native host is connected to one supervisor. Never broadcast an
        // unsolicited notification or reopen a socket if that binding is gone.
        if bridges.len() != 1 {
            return Ok(());
        }
        bridges.values().next().and_then(Option::as_ref).cloned()
    };
    let Some(writer) = writer else { return Ok(()) };
    let Some((bytes, best_effort)) = encode_job_notification(value)? else {
        return Ok(());
    };
    if best_effort {
        if writer.capacity() > UPSTREAM_RESERVED_SLOTS {
            let _ = writer.try_send(bytes);
        }
        return Ok(());
    }
    match timeout(UPSTREAM_WRITE_TIMEOUT, writer.send(bytes)).await {
        Ok(Ok(())) => Ok(()),
        _ => Err(anyhow!(
            "supervisor writer unavailable for terminal job notification"
        )),
    }
}

fn is_cmd_envelope(val: &Value) -> bool {
    val.get("cmd").is_some()
}

fn cmd_field(val: &Value, key: &str) -> Option<String> {
    val.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn jsonrpc_error(id: impl Into<String>, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.into(),
        "error": { "code": code, "message": message.into() }
    })
}

fn jsonrpc_result(id: impl Into<String>, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id.into(),
        "result": result
    })
}

fn native_host_stdout_heartbeat(seq: u64) -> Value {
    json!({
        "cmd": STDOUT_HEARTBEAT_CMD,
        "payload": {
            "source": "rzn-native-host",
            "native_host_pid": std::process::id(),
            "native_host_boot_id": native_host_boot_id(),
            "interval_ms": STDOUT_HEARTBEAT_INTERVAL_MS,
            "seq": seq
        }
    })
}

async fn write_oversize_response_artifact(
    cmd: &str,
    original_req_id: &str,
    response: &Value,
    encoded_len: usize,
) -> Result<Value> {
    let dir = secure_dir("native-host-artifacts")?;
    let _ = cleanup_secure_artifacts(&dir, OVERSIZE_ARTIFACT_MAX_AGE, OVERSIZE_ARTIFACT_MAX_FILES);
    let artifact_id = Uuid::new_v4().to_string();
    let path = dir.join(format!("{}.json", artifact_id));
    let bytes = serde_json::to_vec(response)?;
    write_secret_file(&path, &bytes)?;
    Ok(json!({
        "success": true,
        "result": {
            "type": "native_host_oversize_response_artifact",
            "artifact_id": artifact_id,
            "path": path.to_string_lossy(),
            "content_type": "application/json",
            "bytes": bytes.len(),
            "encoded_response_bytes": encoded_len,
            "cmd": cmd,
            "req_id": original_req_id
        },
        "rzn_artifact_ref": {
            "artifact_id": artifact_id,
            "path": path.to_string_lossy(),
            "content_type": "application/json",
            "bytes": bytes.len()
        },
        "warning": "extension response exceeded supervisor local frame cap and was written to an artifact"
    }))
}

fn native_stdout_write_failed_shutdown_reason(error: &dyn std::fmt::Display) -> String {
    format!(
        "native-host stdout write failed: {}; restarting native-host/native-port epoch",
        error
    )
}

async fn drain_native_pending_with_disconnect_error(
    native_pending: &Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    reason: &str,
) -> usize {
    let pending = {
        let mut guard = native_pending.lock().await;
        std::mem::take(&mut *guard)
    };
    let count = pending.len();
    for (req_id, tx) in pending {
        let _ = tx.send(json!({
            "cmd": "native_host_disconnected",
            "req_id": req_id,
            "success": false,
            "error_code": "NATIVE_HOST_DISCONNECTED",
            "error": "native_host_disconnected",
            "error_msg": reason,
            "result": {
                "reason": reason,
                "native_host_pid": std::process::id()
            }
        }));
    }
    count
}

async fn remove_session_pending(
    native_pending: &Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    wire_req_ids: &HashSet<String>,
) {
    let mut guard = native_pending.lock().await;
    for wire_req_id in wire_req_ids {
        guard.remove(wire_req_id);
    }
}

fn parse_shutdown_request(value: &Value) -> Option<(String, String)> {
    let method = value.get("method").and_then(|v| v.as_str())?;
    if method != SUPERVISOR_SHUTDOWN_METHOD {
        return None;
    }

    let id = value
        .get("id")
        .and_then(id_key)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let reason = value
        .pointer("/params/reason")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("supervisor requested native-host restart")
        .to_string();
    Some((id, reason))
}

#[derive(Clone, Debug)]
struct ExtensionCallRequest {
    upstream_request_id: String,
    cmd: String,
    payload: Value,
    data: Option<Value>,
    original_req_id: String,
    timeout_ms: u64,
    supervisor_boot_id: Option<String>,
    supervisor_bridge_id: Option<String>,
    supervisor_bridge_epoch: Option<u64>,
}

fn parse_extension_call_request(value: &Value) -> Option<Result<ExtensionCallRequest, Value>> {
    let method = value.get("method").and_then(|v| v.as_str())?;
    if method != SUPERVISOR_EXTENSION_CALL_METHOD {
        return None;
    }

    let upstream_request_id = value
        .get("id")
        .and_then(id_key)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let params = value.get("params").cloned().unwrap_or_else(|| json!({}));

    let cmd = params
        .get("cmd")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if cmd.is_empty() {
        return Some(Err(jsonrpc_error(
            upstream_request_id,
            -32602,
            "cmd is required",
        )));
    }

    let payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
    let data = params.get("data").cloned();
    let original_req_id = params
        .get("req_id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| upstream_request_id.clone());
    let timeout_ms = params
        .get("timeout_ms")
        .and_then(|v| v.as_u64())
        .or_else(|| params.get("timeoutMs").and_then(|v| v.as_u64()))
        .unwrap_or(EXTENSION_CALL_TIMEOUT_MS)
        .clamp(1_000, 10 * 60 * 1_000);
    let supervisor_boot_id = params
        .get("supervisor_boot_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let supervisor_bridge_id = params
        .get("supervisor_bridge_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let supervisor_bridge_epoch = params
        .get("supervisor_bridge_epoch")
        .and_then(Value::as_u64);

    Some(Ok(ExtensionCallRequest {
        upstream_request_id,
        cmd,
        payload,
        data,
        original_req_id,
        timeout_ms,
        supervisor_boot_id,
        supervisor_bridge_id,
        supervisor_bridge_epoch,
    }))
}

fn rewrite_response_correlation(value: &mut Value, wire_req_id: &str, original_req_id: &str) {
    if let Some(req_id) = value.get_mut("req_id") {
        if req_id.as_str() == Some(wire_req_id) {
            *req_id = Value::String(original_req_id.to_string());
        }
    }
    if let Some(task_id) = value.get_mut("task_id") {
        if task_id.as_str() == Some(wire_req_id) {
            *task_id = Value::String(original_req_id.to_string());
        }
    }
}

fn rewrite_cancel_target(payload: &mut Value, active_requests: &HashMap<String, String>) {
    if let Some(target) = payload.get_mut("request_id") {
        if let Some(wire_req_id) = target.as_str().and_then(|id| active_requests.get(id)) {
            *target = Value::String(wire_req_id.clone());
        }
    }
}

fn cloud_supervisor_method(cmd: &str) -> Option<&'static str> {
    match cmd {
        "cloud_get_status" => Some("cloud.status"),
        "cloud_set_config" => Some("cloud.set_config"),
        "cloud_clear_config" => Some("cloud.clear_config"),
        _ => None,
    }
}

fn build_native_control_response(
    request: &Value,
    cmd: &str,
    success: bool,
    result: Value,
    error: Option<String>,
) -> Value {
    let req_id = request
        .get("req_id")
        .and_then(|value| value.as_str())
        .unwrap_or("native-host-control");
    let mut response = json!({
        "cmd": format!("{}_response", cmd),
        "req_id": req_id,
        "success": success,
        "result": result
    });
    if let Some(error) = error {
        if let Some((code, _)) = error.split_once(':') {
            if code
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte == b'_')
            {
                response["error_code"] = Value::String(code.to_string());
            }
        }
        response["error"] = Value::String(error.clone());
        response["error_msg"] = Value::String(error);
    }
    response
}

async fn forward_supervisor_cloud_control_command(
    request: &Value,
    socket_arg: Option<String>,
    token_arg: Option<String>,
) -> Option<Result<Value>> {
    let cmd = request.get("cmd").and_then(|value| value.as_str())?;
    let payload = request.get("payload").cloned().unwrap_or_else(|| json!({}));
    let method = if cmd == "supervisor_rpc" {
        match payload.get("method").and_then(Value::as_str) {
            Some(method) if !method.is_empty() => method.to_string(),
            _ => {
                return Some(Ok(build_native_control_response(
                    request,
                    cmd,
                    false,
                    json!({}),
                    Some("INVALID_SUPERVISOR_RPC: payload.method is required".to_string()),
                )))
            }
        }
    } else {
        cloud_supervisor_method(cmd)?.to_string()
    };
    let params = if cmd == "supervisor_rpc" {
        payload.get("params").cloned().unwrap_or_else(|| json!({}))
    } else {
        payload
    };
    let deadline_method = method.clone();
    let (method, params) = if cmd == "supervisor_rpc" {
        (
            "native_host.rpc".to_string(),
            json!({"method": method, "params": params}),
        )
    } else {
        (method, params)
    };
    Some(
        call_supervisor_client(socket_arg, token_arg, &method, params, &deadline_method)
            .await
            .map(|result| build_native_control_response(request, cmd, true, result, None)),
    )
}

fn handle_native_control_command(value: &Value, bridge_connected: bool) -> Option<Value> {
    let cmd = cmd_field(value, "cmd")?;
    let req_id = value
        .get("req_id")
        .and_then(|v| v.as_str())
        .unwrap_or("native-host-control");

    match cmd.as_str() {
        "ping" => {
            let source = value
                .pointer("/payload/source")
                .and_then(|v| v.as_str())
                .unwrap_or("native_host_control");

            Some(json!({
                "cmd": "ping_response",
                "req_id": req_id,
                "success": true,
                "result": {
                    "pong": true,
                    "source": source,
                    "native_host_pid": std::process::id(),
                    "native_host_boot_id": native_host_boot_id(),
                    "bridge_connected": bridge_connected,
                    "lost_upstream_responses": LOST_UPSTREAM_RESPONSES.load(Ordering::Relaxed),
                    "late_extension_responses": LATE_EXTENSION_RESPONSES.load(Ordering::Relaxed)
                }
            }))
        }
        "runtime_bridge_get_status" => Some(json!({
            "cmd": "runtime_bridge_get_status_response",
            "req_id": req_id,
            "success": true,
            "result": {
                "role": "extension_to_runtime_bridge",
                "native_host_pid": std::process::id(),
                "native_host_boot_id": native_host_boot_id(),
                "chrome_native_messaging": true,
                "supervisor": {
                    "protocol": LOCAL_RUNTIME_PROTOCOL,
                    "extension_call_method": SUPERVISOR_EXTENSION_CALL_METHOD,
                    "socket_env": SUPERVISOR_SOCKET_ENV_KEYS,
                    "token_env": SUPERVISOR_TOKEN_ENV_KEYS,
                    "available": bridge_connected,
                    "bridge_connected": bridge_connected,
                    "status": if bridge_connected { "connected" } else { "disconnected" }
                },
                "cloud": cloud::native_host_cloud_bridge_status()
            }
        })),
        _ => None,
    }
}

async fn run_upstream_connection(
    endpoint: UpstreamEndpoint,
    stream: LocalSocketStream,
    native_tx: mpsc::Sender<Vec<u8>>,
    native_pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    active_bridges: ActiveBridges,
    shutdown_tx: mpsc::UnboundedSender<String>,
) {
    let key = UpstreamKey::from(&endpoint);
    let (mut upstream_reader, upstream_writer) = stream.split();
    let (upstream_tx, mut upstream_rx) = mpsc::channel::<Vec<u8>>(UPSTREAM_QUEUE_CAPACITY);
    active_bridges
        .lock()
        .await
        .insert(key.clone(), Some(upstream_tx.clone()));

    let mut writer_task = tokio::spawn(async move {
        let mut writer = upstream_writer;
        while let Some(bytes) = upstream_rx.recv().await {
            if !matches!(
                timeout(UPSTREAM_WRITE_TIMEOUT, write_frame(&mut writer, &bytes)).await,
                Ok(Ok(()))
            ) {
                break;
            }
        }
    });

    let mut shutdown_reason: Option<String> = None;
    let mut session_tasks = JoinSet::new();
    let mut active_requests = HashMap::<String, String>::new();
    let mut session_wire_req_ids = HashSet::<String>::new();
    let (dispatch_tx, mut dispatch_rx) = mpsc::channel::<Vec<u8>>(MAX_INFLIGHT_EXTENSION_CALLS * 2);
    let dispatch_shutdown_tx = shutdown_tx.clone();
    let dispatch_task = tokio::spawn(async move {
        while let Some(bytes) = dispatch_rx.recv().await {
            if native_tx.send(bytes).await.is_err() {
                let _ = dispatch_shutdown_tx.send(
                    "native-host stdout channel closed before extension call; restarting native-host/native-port epoch"
                        .to_string(),
                );
                break;
            }
        }
    });
    'connection: loop {
        // read_frame uses read_exact: once a frame starts, joining another task must
        // not cancel that read and discard its partial header or body.
        while let Some(joined) = session_tasks.try_join_next() {
            match joined {
                Ok((original_req_id, wire_req_id)) => {
                    if active_requests.get(&original_req_id) == Some(&wire_req_id) {
                        active_requests.remove(&original_req_id);
                    }
                    session_wire_req_ids.remove(&wire_req_id);
                    native_pending.lock().await.remove(&wire_req_id);
                }
                Err(error) => {
                    warn!("Native-host extension call task failed: {}", error);
                    break 'connection;
                }
            }
        }
        let frame = tokio::select! {
            frame = read_frame(&mut upstream_reader) => frame,
            _ = &mut writer_task => break,
        };
        let frame = match frame {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(e) => {
                warn!(
                    "Runtime bridge read error kind={}: {}",
                    endpoint.kind.label(),
                    e
                );
                break;
            }
        };
        if frame.is_empty() {
            continue;
        }

        let msg: Value = match serde_json::from_slice(&frame) {
            Ok(v) => v,
            Err(e) => {
                warn!("Upstream message parse error: {}", e);
                continue;
            }
        };

        if let Some((id, reason)) = parse_shutdown_request(&msg) {
            let response = jsonrpc_result(
                id,
                json!({
                    "ok": true,
                    "shutdown": true,
                    "reason": reason,
                    "native_host_pid": std::process::id()
                }),
            );
            if let Ok(bytes) = serde_json::to_vec(&response) {
                send_upstream(&upstream_tx, bytes).await;
            }
            shutdown_reason = Some(reason);
            break;
        }

        let Some(extension_call) = parse_extension_call_request(&msg) else {
            continue;
        };
        let mut extension_call = match extension_call {
            Ok(extension_call) => extension_call,
            Err(resp) => {
                if let Ok(bytes) = serde_json::to_vec(&resp) {
                    send_upstream(&upstream_tx, bytes).await;
                }
                continue;
            }
        };
        if extension_call.cmd == "RZN_CANCEL_REQUEST" {
            rewrite_cancel_target(&mut extension_call.payload, &active_requests);
        }
        if session_tasks.len() >= MAX_INFLIGHT_EXTENSION_CALLS * 2
            || (extension_call.cmd != "RZN_CANCEL_REQUEST"
                && session_tasks.len() >= MAX_INFLIGHT_EXTENSION_CALLS)
        {
            let resp = jsonrpc_error(
                extension_call.upstream_request_id,
                -32006,
                "native host has too many extension calls in flight",
            );
            if let Ok(bytes) = serde_json::to_vec(&resp) {
                send_upstream(&upstream_tx, bytes).await;
            }
            continue;
        }
        let wire_req_id = format!("native-host-{}", Uuid::new_v4());
        let mut out = json!({
            "cmd": &extension_call.cmd,
            "req_id": &wire_req_id,
            "payload": &extension_call.payload,
            "timeout_ms": extension_call.timeout_ms,
            "rzn_bridge": {
                "supervisor_boot_id": &extension_call.supervisor_boot_id,
                "supervisor_bridge_id": &extension_call.supervisor_bridge_id,
                "supervisor_bridge_epoch": extension_call.supervisor_bridge_epoch,
                "native_host_boot_id": native_host_boot_id(),
                "native_host_pid": std::process::id()
            }
        });
        if let Some(data) = &extension_call.data {
            out["data"] = data.clone();
        }
        let bytes = match serde_json::to_vec(&out) {
            Ok(bytes) if bytes.len() <= NATIVE_HOST_TO_CHROME_MAX_BYTES => bytes,
            Ok(bytes) => {
                let resp = jsonrpc_error(
                    extension_call.upstream_request_id,
                    -32004,
                    format!(
                        "Extension request exceeds Chrome native messaging host-to-browser cap: {} bytes",
                        bytes.len()
                    ),
                );
                if let Ok(bytes) = serde_json::to_vec(&resp) {
                    send_upstream(&upstream_tx, bytes).await;
                }
                continue;
            }
            Err(error) => {
                let resp = jsonrpc_error(
                    extension_call.upstream_request_id,
                    -32700,
                    format!("serialize error: {}", error),
                );
                if let Ok(bytes) = serde_json::to_vec(&resp) {
                    send_upstream(&upstream_tx, bytes).await;
                }
                continue;
            }
        };
        let (tx, rx) = oneshot::channel::<Value>();
        {
            let mut guard = native_pending.lock().await;
            guard.insert(wire_req_id.clone(), tx);
        }
        if dispatch_tx.try_send(bytes).is_err() {
            native_pending.lock().await.remove(&wire_req_id);
            let resp = jsonrpc_error(
                extension_call.upstream_request_id,
                -32006,
                "native host extension dispatch queue is full or closed",
            );
            if let Ok(bytes) = serde_json::to_vec(&resp) {
                send_upstream(&upstream_tx, bytes).await;
            }
            continue;
        }
        active_requests.insert(extension_call.original_req_id.clone(), wire_req_id.clone());
        session_wire_req_ids.insert(wire_req_id.clone());

        let upstream_tx_session = upstream_tx.clone();
        let pending_session = native_pending.clone();
        let tracked_original_req_id = extension_call.original_req_id.clone();
        let tracked_wire_req_id = wire_req_id.clone();
        session_tasks.spawn(async move {
            async move {
            let ExtensionCallRequest {
                upstream_request_id,
                cmd,
                payload: _,
                data: _,
                original_req_id,
                timeout_ms,
                supervisor_boot_id: _,
                supervisor_bridge_id: _,
                supervisor_bridge_epoch: _,
            } = extension_call;
            let response = match timeout(Duration::from_millis(timeout_ms), rx).await {
                Ok(Ok(mut v)) => {
                    rewrite_response_correlation(&mut v, &wire_req_id, &original_req_id);
                    v
                }
                Ok(Err(_)) => {
                    let mut guard = pending_session.lock().await;
                    guard.remove(&wire_req_id);
                    let resp = jsonrpc_error(
                        upstream_request_id,
                        -32002,
                        "extension response channel closed",
                    );
                    if let Ok(bytes) = serde_json::to_vec(&resp) {
                        send_upstream(&upstream_tx_session, bytes).await;
                    }
                    return;
                }
                Err(_) => {
                    let mut guard = pending_session.lock().await;
                    guard.remove(&wire_req_id);
                    let resp = jsonrpc_error(
                        upstream_request_id,
                        -32003,
                        format!("Extension timeout after {}ms", timeout_ms),
                    );
                    if let Ok(bytes) = serde_json::to_vec(&resp) {
                        send_upstream(&upstream_tx_session, bytes).await;
                    }
                    return;
                }
            };

            let resp = json!({
                "jsonrpc": "2.0",
                "id": upstream_request_id,
                "result": response
            });
            match serde_json::to_vec(&resp) {
                Ok(bytes) if bytes.len() <= MAX_FRAME_SIZE => {
                    send_upstream(&upstream_tx_session, bytes).await;
                }
                Ok(bytes) => {
                    let artifact = write_oversize_response_artifact(
                        &cmd,
                        &original_req_id,
                        &response,
                        bytes.len(),
                    )
                    .await;
                    let fallback = match artifact {
                        Ok(artifact) => jsonrpc_result(upstream_request_id, artifact),
                        Err(error) => jsonrpc_error(
                            upstream_request_id,
                            -32005,
                            format!("Extension response exceeded local frame cap and artifact write failed: {}", error),
                        ),
                    };
                    if let Ok(bytes) = serde_json::to_vec(&fallback) {
                        send_upstream(&upstream_tx_session, bytes).await;
                    }
                }
                Err(error) => {
                    let resp = jsonrpc_error(
                        upstream_request_id,
                        -32700,
                        format!("serialize response error: {}", error),
                    );
                    if let Ok(bytes) = serde_json::to_vec(&resp) {
                        send_upstream(&upstream_tx_session, bytes).await;
                    }
                }
            }
            }
            .await;
            (tracked_original_req_id, tracked_wire_req_id)
        });
    }

    {
        let mut bridges = active_bridges.lock().await;
        if bridges
            .get(&key)
            .and_then(Option::as_ref)
            .is_some_and(|writer| writer.same_channel(&upstream_tx))
        {
            bridges.remove(&key);
        }
    }
    session_tasks.abort_all();
    session_tasks.shutdown().await;
    remove_session_pending(&native_pending, &session_wire_req_ids).await;
    dispatch_task.abort();
    if let Some(reason) = shutdown_reason {
        let _ = shutdown_tx.send(reason);
    }
    drop(upstream_tx);
    writer_task.abort();
}

async fn endpoint_manager_loop(
    socket_arg: Option<String>,
    token_arg: Option<String>,
    launch_context: NativeHostLaunchContext,
    native_tx: mpsc::Sender<Vec<u8>>,
    native_pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    active_bridges: ActiveBridges,
    shutdown_tx: mpsc::UnboundedSender<String>,
) {
    let may_spawn_supervisor = socket_arg.is_none() && token_arg.is_none();
    let mut last_supervisor_spawn_attempt: Option<Instant> = None;
    let mut spawn_cooldown_ms = SUPERVISOR_RESPAWN_COOLDOWN_MS;
    let mut poll_delay_ms = ENDPOINT_POLL_BASE_MS;

    loop {
        let endpoints = candidate_endpoints(socket_arg.clone(), token_arg.clone());
        let mut bridge_connected = !active_bridges.lock().await.is_empty();
        let mut supervisor_present = false;

        for endpoint in &endpoints {
            if !active_bridges.lock().await.is_empty() {
                bridge_connected = true;
                break;
            }
            if !endpoint.token_path.exists() {
                continue;
            }

            let key = UpstreamKey::from(endpoint);
            let already_connected = active_bridges.lock().await.contains_key(&key);
            if already_connected {
                bridge_connected = true;
                continue;
            }

            match connect_upstream_runtime(endpoint, &launch_context).await {
                Ok(stream) => {
                    info!(
                        "Connected to runtime bridge kind={} socket={:?} token_path={:?}",
                        endpoint.kind.label(),
                        endpoint.socket_path,
                        endpoint.token_path
                    );
                    active_bridges.lock().await.insert(key, None);
                    bridge_connected = true;
                    tokio::spawn(run_upstream_connection(
                        endpoint.clone(),
                        stream,
                        native_tx.clone(),
                        native_pending.clone(),
                        active_bridges.clone(),
                        shutdown_tx.clone(),
                    ));
                }
                Err(e) => {
                    if classify_supervisor_connect_error(&e) == SupervisorProbe::Present {
                        supervisor_present = true;
                    }
                    warn!(
                        "Failed to connect runtime bridge kind={} socket={:?} token_path={:?}: {}",
                        endpoint.kind.label(),
                        endpoint.socket_path,
                        endpoint.token_path,
                        e
                    );
                }
            }
        }

        if bridge_connected {
            // A live bridge means a supervisor is reachable; reset both
            // backoffs so a future disconnect starts retrying fast again.
            spawn_cooldown_ms = SUPERVISOR_RESPAWN_COOLDOWN_MS;
            poll_delay_ms = ENDPOINT_POLL_BASE_MS;
        }

        if may_spawn_supervisor
            && !bridge_connected
            && !supervisor_present
            && last_supervisor_spawn_attempt
                .is_none_or(|attempt| attempt.elapsed() >= Duration::from_millis(spawn_cooldown_ms))
        {
            last_supervisor_spawn_attempt = Some(Instant::now());
            match spawn_local_supervisor().await {
                Ok(LocalSupervisorSpawn::Started) => info!("Started sibling browser supervisor"),
                Ok(LocalSupervisorSpawn::AlreadyOwned) => {
                    info!("Supervisor startup is already owned; waiting for its endpoint")
                }
                Ok(LocalSupervisorSpawn::RequestedManagedOwner) => {
                    info!("Requested the managed LaunchAgent to start the supervisor")
                }
                Err(error) => warn!("Failed to start sibling browser supervisor: {}", error),
            }
            spawn_cooldown_ms =
                next_backoff_ms(spawn_cooldown_ms, SUPERVISOR_RESPAWN_COOLDOWN_MAX_MS);
        }

        tokio::time::sleep(Duration::from_millis(jitter_ms(poll_delay_ms))).await;
        if !bridge_connected {
            poll_delay_ms = next_backoff_ms(poll_delay_ms, ENDPOINT_POLL_CAP_MS);
        }
    }
}

async fn run_self_test(launch_context: NativeHostLaunchContext) -> Result<()> {
    let endpoints =
        candidate_endpoints(launch_context.socket.clone(), launch_context.token.clone());
    let payload = json!({
        "ok": true,
        "mode": "self_test",
        "stdout": "native-messaging-framed-only",
        "candidate_endpoint_count": endpoints.len(),
        "candidate_endpoints": endpoints
            .iter()
            .map(|endpoint| json!({
                "kind": endpoint.kind.label(),
                "protocol": endpoint.kind.protocol(),
                "socket_path": endpoint.socket_path,
                "socket_exists": endpoint.socket_path.exists(),
                "token_path": endpoint.token_path,
                "token_exists": endpoint.token_path.exists(),
            }))
            .collect::<Vec<_>>(),
        "caller_origin": launch_context.caller_origin,
        "parent_window_present": launch_context.parent_window.is_some(),
        "native_host_boot_id": native_host_boot_id(),
    });
    eprintln!("{}", serde_json::to_string(&payload)?);
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    init_logging();
    info!(
        pid = std::process::id(),
        boot_id = native_host_boot_id(),
        "native host starting"
    );

    let launch_context = NativeHostLaunchContext::from_env_args();
    if launch_context
        .extra_args
        .iter()
        .any(|arg| arg == "--self-test")
    {
        return run_self_test(launch_context).await;
    }
    if !launch_context.extra_args.is_empty() {
        info!(
            extra_arg_count = launch_context.extra_args.len(),
            "native-host launch contained extra args"
        );
    }
    let socket_arg = launch_context.socket.clone();
    let token_arg = launch_context.token.clone();

    match secure_dir("native-host-artifacts") {
        Ok(dir) => {
            if let Err(error) = cleanup_secure_artifacts(
                &dir,
                OVERSIZE_ARTIFACT_MAX_AGE,
                OVERSIZE_ARTIFACT_MAX_FILES,
            ) {
                warn!("Native-host artifact cleanup failed: {}", error);
            }
        }
        Err(error) => warn!("Native-host artifact directory setup failed: {}", error),
    }

    let (native_tx, mut native_rx) = mpsc::channel::<Vec<u8>>(128);
    let native_pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let active_bridges: ActiveBridges = Arc::new(Mutex::new(HashMap::new()));
    let (shutdown_tx, mut shutdown_rx) = mpsc::unbounded_channel::<String>();

    let shutdown_tx_writer = shutdown_tx.clone();
    let mut native_writer_task = tokio::spawn(async move {
        let mut stdout = io::BufWriter::new(io::stdout());
        while let Some(bytes) = native_rx.recv().await {
            match timeout(
                Duration::from_secs(5),
                write_native_message(&mut stdout, &bytes),
            )
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    let _ =
                        shutdown_tx_writer.send(native_stdout_write_failed_shutdown_reason(&error));
                    break;
                }
                Err(_) => {
                    let _ = shutdown_tx_writer
                        .send("native-host stdout write timed out; restarting native-host/native-port epoch".to_string());
                    break;
                }
            }
        }
    });

    let native_tx_heartbeat = native_tx.clone();
    let native_stdout_heartbeat_task = tokio::spawn(async move {
        let mut interval =
            tokio::time::interval(Duration::from_millis(STDOUT_HEARTBEAT_INTERVAL_MS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        let mut seq = 0_u64;
        loop {
            interval.tick().await;
            seq = seq.saturating_add(1);
            let heartbeat = native_host_stdout_heartbeat(seq);
            let Ok(bytes) = serde_json::to_vec(&heartbeat) else {
                continue;
            };
            if native_tx_heartbeat.send(bytes).await.is_err() {
                break;
            }
        }
    });

    let mut endpoint_manager = tokio::spawn(endpoint_manager_loop(
        socket_arg.clone(),
        token_arg.clone(),
        launch_context.clone(),
        native_tx.clone(),
        native_pending.clone(),
        active_bridges.clone(),
        shutdown_tx.clone(),
    ));

    let native_pending_native = native_pending.clone();
    let active_bridges_native = active_bridges.clone();
    let native_tx_native = native_tx.clone();
    let socket_arg_for_control = socket_arg.clone();
    let token_arg_for_control = token_arg.clone();
    let mut native_reader_task = tokio::spawn(async move {
        let mut stdin = io::stdin();
        loop {
            let msg = match read_native_message(&mut stdin).await {
                Ok(Some(msg)) => msg,
                Ok(None) => return "native messaging stdin closed by browser".to_string(),
                Err(e) => {
                    warn!("Native read error: {}", e);
                    return format!("native messaging stdin read error: {}", e);
                }
            };
            if msg.is_empty() {
                continue;
            }
            let v: Value = match parse_extension_message(&msg) {
                Ok(v) => v,
                Err(e) => {
                    warn!("Native message parse error: {}", e);
                    continue;
                }
            };

            let control_cmd = cmd_field(&v, "cmd").unwrap_or_default();
            if control_cmd == "job_message" {
                if let Err(error) = forward_job_notification(v, &active_bridges_native).await {
                    warn!("Native host dropped a job notification: {}", error);
                }
                continue;
            }
            if control_cmd == "supervisor_rpc" || cloud_supervisor_method(&control_cmd).is_some() {
                let native_tx_control = native_tx_native.clone();
                let request = v.clone();
                let active_endpoint = active_bridges_native.lock().await.keys().next().cloned();
                let control_socket = active_endpoint
                    .as_ref()
                    .map(|endpoint| endpoint.socket_path.to_string_lossy().to_string())
                    .or_else(|| socket_arg_for_control.clone());
                let control_token = active_endpoint
                    .as_ref()
                    .map(|endpoint| endpoint.token_path.to_string_lossy().to_string())
                    .or_else(|| token_arg_for_control.clone());
                tokio::spawn(async move {
                    let response = forward_supervisor_cloud_control_command(
                        &request,
                        control_socket,
                        control_token,
                    )
                    .await
                    .expect("recognized supervisor control command");
                    match response {
                        Ok(response) => {
                            if let Ok(bytes) = serde_json::to_vec(&response) {
                                let _ = native_tx_control.send(bytes).await;
                            }
                        }
                        Err(error) => {
                            let cmd =
                                cmd_field(&request, "cmd").unwrap_or_else(|| "cloud".to_string());
                            let response = build_native_control_response(
                                &request,
                                &cmd,
                                false,
                                json!({}),
                                Some(error.to_string()),
                            );
                            if let Ok(bytes) = serde_json::to_vec(&response) {
                                let _ = native_tx_control.send(bytes).await;
                            }
                        }
                    }
                });
                continue;
            }

            // Extension session response handling. Correlate by request id first; a malformed
            // response should complete the pending call with a protocol error, not sit until timeout.
            if let Some((req_id, response)) = pending_extension_response(&v) {
                let tx = {
                    let mut guard = native_pending_native.lock().await;
                    guard.remove(&req_id)
                };
                if let Some(tx) = tx {
                    let _ = tx.send(response);
                    continue;
                }
                LATE_EXTENSION_RESPONSES.fetch_add(1, Ordering::Relaxed);
            }
            if is_cmd_envelope(&v) {
                let bridge_connected = !active_bridges_native.lock().await.is_empty();
                if let Some(response) = handle_native_control_command(&v, bridge_connected) {
                    if let Ok(bytes) = serde_json::to_vec(&response) {
                        let _ = native_tx_native.send(bytes).await;
                    }
                    continue;
                }
                warn!(
                    "Ignoring unsupported native host control cmd: {}",
                    cmd_field(&v, "cmd").unwrap_or_else(|| "<missing>".to_string())
                );
                continue;
            }
            warn!("Ignoring unexpected native host message from extension");
        }
    });

    info!("rzn-native-host running");

    tokio::select! {
        result = &mut native_reader_task => {
            let reason = result.unwrap_or_else(|error| format!("native reader task ended: {}", error));
            info!(reason = reason, "Shutting down native host");
            let drained = drain_native_pending_with_disconnect_error(&native_pending, &reason).await;
            if drained > 0 {
                tokio::time::sleep(Duration::from_millis(NATIVE_READER_EXIT_UPSTREAM_FLUSH_GRACE_MS)).await;
            }
        }
        reason = shutdown_rx.recv() => {
            let reason = reason.unwrap_or_else(|| "supervisor requested native-host restart".to_string());
            info!(
                reason = reason,
                "Shutting down native host"
            );
            native_reader_task.abort();
            let drained = drain_native_pending_with_disconnect_error(&native_pending, &reason).await;
            if drained > 0 {
                tokio::time::sleep(Duration::from_millis(NATIVE_READER_EXIT_UPSTREAM_FLUSH_GRACE_MS)).await;
            }
        }
        result = &mut endpoint_manager => {
            let reason = format!("native-host endpoint manager ended: {:?}", result.err());
            warn!(reason = reason, "Shutting down native host");
            native_reader_task.abort();
            drain_native_pending_with_disconnect_error(&native_pending, &reason).await;
        }
        result = &mut native_writer_task => {
            let reason = format!("native-host stdout writer ended: {:?}", result.err());
            warn!(reason = reason, "Shutting down native host");
            native_reader_task.abort();
            drain_native_pending_with_disconnect_error(&native_pending, &reason).await;
        }
    }
    endpoint_manager.abort();
    native_stdout_heartbeat_task.abort();
    native_writer_task.abort();
    std::process::exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::fs;

    fn extension_job_message(message: Value) -> Value {
        json!({
            "cmd": "job_message",
            "payload": {"requester": "desktop:requester", "message": message},
        })
    }

    #[test]
    fn oversized_terminal_notification_preserves_job_binding_as_error() {
        let message = extension_job_message(json!({
            "type": "job_status_reply",
            "job_id": "whole-1",
            "status": "succeeded",
            "result": {"output": "x".repeat(MAX_FRAME_SIZE)},
        }));
        let (bytes, best_effort) = encode_job_notification(message).unwrap().unwrap();
        assert!(!best_effort);
        let frame: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(frame["method"], "native_host.job_message");
        assert!(frame.get("id").is_none());
        assert_eq!(frame["params"]["requester"], "desktop:requester");
        assert_eq!(frame["params"]["message"]["job_id"], "whole-1");
        assert_eq!(frame["params"]["message"]["type"], "job_error");
        assert_eq!(frame["params"]["message"]["code"], "result_too_large");
        assert!(frame["params"]["message"].get("result").is_none());
    }

    #[tokio::test]
    async fn busy_writer_reserves_capacity_for_terminal_notifications() {
        let key = UpstreamKey::from(&UpstreamEndpoint {
            kind: RuntimeBridgeKind::SupervisorLocal,
            socket_path: PathBuf::from("test.sock"),
            token_path: PathBuf::from("test.token"),
        });
        let (writer, mut upstream_rx) = mpsc::channel(UPSTREAM_RESERVED_SLOTS + 1);
        writer.try_send(vec![42]).unwrap();
        let active = Arc::new(Mutex::new(HashMap::from([(key, Some(writer))])));

        let event = extension_job_message(json!({
            "type": "job_event", "job_id": "whole-1", "status": "running", "event": {"seq": 1},
        }));
        let mut malformed = event.clone();
        malformed["req_id"] = json!("existing-request");
        assert!(encode_job_notification(malformed).is_err());
        forward_job_notification(event, &active).await.unwrap();
        let terminal = extension_job_message(json!({
            "type": "job_status_reply", "job_id": "whole-1", "status": "cancelled",
        }));
        forward_job_notification(terminal, &active).await.unwrap();

        assert_eq!(upstream_rx.try_recv().unwrap(), vec![42]);
        let next: Value = serde_json::from_slice(&upstream_rx.try_recv().unwrap()).unwrap();
        assert_eq!(next["params"]["message"]["status"], "cancelled");
        assert!(upstream_rx.try_recv().is_err());
    }

    #[cfg(unix)]
    async fn send_test_extension_call(
        stream: &mut LocalSocketStream,
        id: &str,
        cmd: &str,
        request_id: &str,
        payload: Value,
    ) {
        let call = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": SUPERVISOR_EXTENSION_CALL_METHOD,
            "params": {
                "cmd": cmd,
                "req_id": request_id,
                "payload": payload,
                "timeout_ms": 5_000
            }
        });
        write_frame(stream, &serde_json::to_vec(&call).unwrap())
            .await
            .expect("send extension call");
    }

    #[cfg(unix)]
    async fn next_test_native_message(rx: &mut mpsc::Receiver<Vec<u8>>) -> Value {
        let bytes = timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("native dispatch deadline")
            .expect("native dispatch channel open");
        serde_json::from_slice(&bytes).expect("native dispatch JSON")
    }

    #[cfg(unix)]
    async fn complete_test_native_message(
        pending: &Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
        message: &Value,
    ) {
        let wire_req_id = message["req_id"].as_str().expect("wire request ID");
        let tx = pending
            .lock()
            .await
            .remove(wire_req_id)
            .expect("pending native call");
        tx.send(json!({
            "req_id": wire_req_id,
            "success": true,
            "result": {}
        }))
        .expect("deliver extension response");
    }

    #[cfg(unix)]
    async fn next_test_supervisor_response(stream: &mut LocalSocketStream) -> Value {
        let bytes = timeout(Duration::from_secs(2), read_frame(stream))
            .await
            .expect("supervisor response deadline")
            .expect("supervisor response frame")
            .expect("supervisor response before EOF");
        serde_json::from_slice(&bytes).expect("supervisor response JSON")
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn job_calls_and_unsolicited_job_messages_share_the_runtime_connection() {
        use interprocess::local_socket::{traits::tokio::Listener as _, ListenerOptions};

        let socket_path = PathBuf::from(format!("/tmp/rzn-nh-{}.sock", Uuid::new_v4()));
        let socket_name = || socket_path.clone().to_fs_name::<GenericFilePath>().unwrap();
        let listener = ListenerOptions::new()
            .name(socket_name())
            .create_tokio()
            .unwrap();
        let mut supervisor = LocalSocketStream::connect(socket_name()).await.unwrap();
        let host_stream = listener.accept().await.unwrap();
        let endpoint = UpstreamEndpoint {
            kind: RuntimeBridgeKind::SupervisorLocal,
            socket_path: socket_path.clone(),
            token_path: socket_path.with_extension("token"),
        };
        let (native_tx, mut native_rx) = mpsc::channel(8);
        let (shutdown_tx, _shutdown_rx) = mpsc::unbounded_channel();
        let active = Arc::new(Mutex::new(HashMap::new()));
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let host_task = tokio::spawn(run_upstream_connection(
            endpoint,
            host_stream,
            native_tx,
            pending.clone(),
            active.clone(),
            shutdown_tx,
        ));

        for cmd in [
            "job_submit",
            "job_status",
            "job_cancel",
            "job_artifact_read",
        ] {
            let payload = json!({"requester": "desktop:requester", "job_id": "whole-1"});
            send_test_extension_call(&mut supervisor, cmd, cmd, "request-1", payload.clone()).await;
            let native_call = next_test_native_message(&mut native_rx).await;
            assert_eq!(native_call["cmd"], cmd);
            assert_eq!(native_call["payload"], payload);
            complete_test_native_message(&pending, &native_call).await;
            let response = next_test_supervisor_response(&mut supervisor).await;
            assert_eq!(response["id"], cmd);
            assert_eq!(response["result"]["req_id"], "request-1");
        }

        let messages = [
            json!({"type":"job_event", "job_id":"whole-1", "status":"running", "event":{"seq":1}}),
            json!({"type":"job_event", "job_id":"whole-1", "status":"running", "event":{"seq":2}}),
            json!({"type":"job_status_reply", "job_id":"whole-1", "status":"succeeded", "result":{"output":"x".repeat(5 * 1024 * 1024)}}),
        ];
        for message in &messages {
            forward_job_notification(extension_job_message(message.clone()), &active)
                .await
                .unwrap();
        }
        for message in messages {
            let frame = next_test_supervisor_response(&mut supervisor).await;
            assert_eq!(frame["method"], "native_host.job_message");
            assert_eq!(frame["params"]["requester"], "desktop:requester");
            assert_eq!(frame["params"]["message"], message);
            assert!(frame.get("id").is_none());
        }

        drop(supervisor);
        timeout(Duration::from_secs(2), host_task)
            .await
            .unwrap()
            .unwrap();
        assert!(active.lock().await.is_empty());
        drop(listener);
        let _ = std::fs::remove_file(socket_path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upstream_connection_orders_cancel_and_reaps_only_its_pending_calls() {
        use interprocess::local_socket::{traits::tokio::Listener as _, ListenerOptions};

        let socket_path = PathBuf::from(format!("/tmp/rzn-nh-{}.sock", Uuid::new_v4()));
        let name = socket_path
            .clone()
            .to_fs_name::<GenericFilePath>()
            .expect("socket path");
        let listener = ListenerOptions::new()
            .name(name)
            .create_tokio()
            .expect("listener");
        let endpoint = UpstreamEndpoint {
            kind: RuntimeBridgeKind::SupervisorLocal,
            socket_path: socket_path.clone(),
            token_path: socket_path.with_extension("token"),
        };
        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let active = Arc::new(Mutex::new(HashMap::new()));
        let (native_tx, mut native_rx) = mpsc::channel(128);
        let (shutdown_tx, _shutdown_rx) = mpsc::unbounded_channel();

        let name = socket_path
            .clone()
            .to_fs_name::<GenericFilePath>()
            .expect("socket path");
        let mut supervisor = LocalSocketStream::connect(name).await.expect("connect");
        let host_stream = listener.accept().await.expect("accept");
        let host_task = tokio::spawn(run_upstream_connection(
            endpoint.clone(),
            host_stream,
            native_tx.clone(),
            pending.clone(),
            active.clone(),
            shutdown_tx.clone(),
        ));

        send_test_extension_call(
            &mut supervisor,
            "step-rpc",
            "browser.execute_step",
            "supervisor-step",
            json!({}),
        )
        .await;
        send_test_extension_call(
            &mut supervisor,
            "cancel-rpc",
            "RZN_CANCEL_REQUEST",
            "cancel-request",
            json!({"request_id": "supervisor-step"}),
        )
        .await;

        let step = next_test_native_message(&mut native_rx).await;
        let cancel = next_test_native_message(&mut native_rx).await;
        assert_eq!(step["cmd"], "browser.execute_step");
        assert_eq!(cancel["cmd"], "RZN_CANCEL_REQUEST");
        assert_eq!(cancel["payload"]["request_id"], step["req_id"]);
        complete_test_native_message(&pending, &step).await;
        complete_test_native_message(&pending, &cancel).await;
        let first = next_test_supervisor_response(&mut supervisor).await;
        let second = next_test_supervisor_response(&mut supervisor).await;
        let ids = [first["id"].as_str(), second["id"].as_str()];
        assert!(ids.contains(&Some("step-rpc")));
        assert!(ids.contains(&Some("cancel-rpc")));

        send_test_extension_call(
            &mut supervisor,
            "fragment-parent",
            "ping",
            "fragment-parent",
            json!({}),
        )
        .await;
        let parent = next_test_native_message(&mut native_rx).await;
        let fragmented_call = json!({
            "jsonrpc": "2.0",
            "id": "fragment-child",
            "method": SUPERVISOR_EXTENSION_CALL_METHOD,
            "params": {
                "cmd": "ping",
                "req_id": "fragment-child",
                "payload": {},
                "timeout_ms": 5_000
            }
        });
        let fragmented_bytes = serde_json::to_vec(&fragmented_call).unwrap();
        let header = (fragmented_bytes.len() as u32).to_le_bytes();
        supervisor
            .write_all(&header[..2])
            .await
            .expect("partial header");
        supervisor.flush().await.expect("flush partial header");
        tokio::time::sleep(Duration::from_millis(10)).await;
        complete_test_native_message(&pending, &parent).await;
        let parent_response = next_test_supervisor_response(&mut supervisor).await;
        assert_eq!(parent_response["id"], "fragment-parent");
        supervisor
            .write_all(&header[2..])
            .await
            .expect("rest of header");
        supervisor
            .write_all(&fragmented_bytes)
            .await
            .expect("fragmented body");
        supervisor.flush().await.expect("flush fragmented frame");
        let child = next_test_native_message(&mut native_rx).await;
        assert_eq!(child["cmd"], "ping");
        complete_test_native_message(&pending, &child).await;
        let child_response = next_test_supervisor_response(&mut supervisor).await;
        assert_eq!(child_response["id"], "fragment-child");

        for index in 0..=MAX_INFLIGHT_EXTENSION_CALLS {
            let id = format!("completed-{index}");
            send_test_extension_call(&mut supervisor, &id, "ping", &id, json!({})).await;
            let message = next_test_native_message(&mut native_rx).await;
            complete_test_native_message(&pending, &message).await;
            let response = next_test_supervisor_response(&mut supervisor).await;
            assert_eq!(response["id"].as_str(), Some(id.as_str()));
        }

        send_test_extension_call(
            &mut supervisor,
            "unfinished-rpc",
            "browser.execute_step",
            "supervisor-step",
            json!({}),
        )
        .await;
        let unfinished = next_test_native_message(&mut native_rx).await;
        let old_wire_req_id = unfinished["req_id"].clone();
        drop(supervisor);
        timeout(Duration::from_secs(2), host_task)
            .await
            .expect("host disconnect deadline")
            .expect("host task");
        assert!(pending.lock().await.is_empty());

        let name = socket_path
            .clone()
            .to_fs_name::<GenericFilePath>()
            .expect("socket path");
        let mut supervisor = LocalSocketStream::connect(name).await.expect("reconnect");
        let host_stream = listener.accept().await.expect("reaccept");
        let host_task = tokio::spawn(run_upstream_connection(
            endpoint,
            host_stream,
            native_tx,
            pending.clone(),
            active,
            shutdown_tx,
        ));
        send_test_extension_call(
            &mut supervisor,
            "late-cancel-rpc",
            "RZN_CANCEL_REQUEST",
            "late-cancel",
            json!({"request_id": "supervisor-step"}),
        )
        .await;
        let late_cancel = next_test_native_message(&mut native_rx).await;
        assert_eq!(late_cancel["payload"]["request_id"], "supervisor-step");
        assert_ne!(late_cancel["payload"]["request_id"], old_wire_req_id);
        drop(supervisor);
        timeout(Duration::from_secs(2), host_task)
            .await
            .expect("reconnected host disconnect deadline")
            .expect("reconnected host task");
        assert!(pending.lock().await.is_empty());
        drop(listener);
        let _ = std::fs::remove_file(socket_path);
    }

    fn base_candidate(label: &str) -> BaseCandidate {
        BaseCandidate {
            base: PathBuf::from(format!("/tmp/rzn-native-host-test-{label}")),
        }
    }

    #[test]
    fn candidate_endpoints_ignores_bases_without_supervisor_files() {
        let debug = base_candidate("debug");
        let cli = base_candidate("cli");

        let endpoints = candidate_endpoints_from_bases(&[debug, cli], None, None);

        assert!(endpoints.is_empty());
    }

    #[test]
    fn candidate_endpoints_accepts_explicit_supervisor_override() {
        let base = base_candidate("runtime");

        let endpoints = candidate_endpoints_from_bases(
            &[base],
            Some(PathBuf::from("/tmp/supervisor.sock")),
            Some(PathBuf::from("/tmp/supervisor.token")),
        );

        assert_eq!(endpoints.len(), 1);
        assert_eq!(endpoints[0].kind, RuntimeBridgeKind::SupervisorLocal);
        assert_eq!(
            endpoints[0].socket_path,
            PathBuf::from("/tmp/supervisor.sock")
        );
        assert_eq!(
            endpoints[0].token_path,
            PathBuf::from("/tmp/supervisor.token"),
        );
    }

    #[test]
    fn candidate_endpoints_discovers_supervisor_from_app_base() {
        let base_dir =
            std::env::temp_dir().join(format!("rzn-native-host-supervisor-{}", Uuid::new_v4()));
        let (socket_path, token_path) = supervisor_paths_for_base(&base_dir);
        std::fs::create_dir_all(socket_path.parent().expect("socket parent")).unwrap();
        std::fs::create_dir_all(token_path.parent().expect("token parent")).unwrap();
        std::fs::write(&socket_path, "").unwrap();
        std::fs::write(&token_path, "token\n").unwrap();

        let base = BaseCandidate {
            base: base_dir.clone(),
        };

        let endpoints = candidate_endpoints_from_bases(&[base], None, None);

        assert_eq!(endpoints.len(), 1);
        assert_eq!(endpoints[0].kind, RuntimeBridgeKind::SupervisorLocal);
        assert_eq!(endpoints[0].socket_path, socket_path);
        assert_eq!(endpoints[0].token_path, token_path);

        let _ = std::fs::remove_dir_all(base_dir);
    }

    #[test]
    fn supervisor_launch_uses_the_installed_sibling_and_app_base() {
        let base = std::env::temp_dir().join(format!("rzn-native-launch-{}", Uuid::new_v4()));
        std::fs::create_dir_all(base.join("run")).unwrap();
        let launch = supervisor_launch_from_executable(&base.join("bin/rzn-native-host"))
            .expect("installed layout");

        assert_eq!(launch.app_base, base);
        assert_eq!(
            launch.executable,
            base.join("bin")
                .join(format!("rzn-browser{}", std::env::consts::EXE_SUFFIX))
        );
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn parses_chrome_style_launch_context() {
        let context = parse_launch_context([
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
            "--parent-window=0",
            "--socket",
            "/tmp/a",
            "--token",
            "/tmp/b",
        ]);

        assert_eq!(
            context.caller_origin.as_deref(),
            Some("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/")
        );
        assert_eq!(context.parent_window.as_deref(), Some("0"));
        assert_eq!(context.socket.as_deref(), Some("/tmp/a"));
        assert_eq!(context.token.as_deref(), Some("/tmp/b"));
        assert!(context.extra_args.is_empty());
    }

    #[test]
    fn parses_equals_style_launch_context() {
        let context = parse_launch_context([
            "--socket=/tmp/a",
            "--token=/tmp/b",
            "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/",
        ]);

        assert_eq!(
            context.caller_origin.as_deref(),
            Some("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/")
        );
        assert_eq!(context.socket.as_deref(), Some("/tmp/a"));
        assert_eq!(context.token.as_deref(), Some("/tmp/b"));
        assert_eq!(context.parent_window, None);
        assert!(context.extra_args.is_empty());
    }

    #[test]
    fn launch_context_allows_missing_caller_origin() {
        let context = parse_launch_context(["--socket", "/tmp/a", "--token=/tmp/b"]);

        assert_eq!(context.caller_origin, None);
        assert_eq!(context.socket.as_deref(), Some("/tmp/a"));
        assert_eq!(context.token.as_deref(), Some("/tmp/b"));
        assert!(context.extra_args.is_empty());
    }

    #[test]
    fn launch_context_keeps_first_valid_caller_origin() {
        let context = parse_launch_context([
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
            "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/",
            "--unknown",
        ]);

        assert_eq!(
            context.caller_origin.as_deref(),
            Some("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/")
        );
        assert_eq!(
            context.extra_args,
            vec![
                "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/".to_string(),
                "--unknown".to_string(),
            ]
        );
    }

    #[test]
    fn launch_context_preserves_invalid_extension_like_args_as_extra() {
        let context = parse_launch_context([
            "chrome-extension://missing-trailing-slash",
            "chrome-extension://qrstqrstqrstqrstqrstqrstqrstqrst/",
        ]);

        assert_eq!(context.caller_origin, None);
        assert_eq!(
            context.extra_args,
            vec![
                "chrome-extension://missing-trailing-slash".to_string(),
                "chrome-extension://qrstqrstqrstqrstqrstqrstqrstqrst/".to_string(),
            ]
        );
    }

    #[test]
    fn launch_metadata_contains_provenance_without_token_value() {
        let context = parse_launch_context([
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
            "--parent-window",
            "0",
            "--socket",
            "/tmp/socket",
            "--token",
            "/tmp/secret-token-path",
            "--diagnostic-extra",
        ]);
        let mut params = json!({
            "version": LOCAL_RUNTIME_PROTOCOL,
            "token": "supervisor-secret",
            "role": "native_host_bridge"
        });

        merge_native_host_launch_metadata(&mut params, &context);

        assert_eq!(
            params.get("caller_origin").and_then(Value::as_str),
            Some("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/")
        );
        assert_eq!(
            params.get("native_host_boot_id").and_then(Value::as_str),
            Some(native_host_boot_id())
        );
        assert_eq!(
            params
                .pointer("/launch/parent_window")
                .and_then(Value::as_str),
            Some("0")
        );
        assert_eq!(
            params
                .pointer("/launch/has_socket_override")
                .and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            params
                .pointer("/launch/has_token_override")
                .and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            params
                .pointer("/launch/extra_arg_count")
                .and_then(Value::as_u64),
            Some(1)
        );
        let encoded = serde_json::to_string(&params).unwrap();
        assert!(!encoded.contains("/tmp/secret-token-path"));
    }

    #[test]
    fn parses_supervisor_extension_call_method() {
        let request = parse_extension_call_request(&json!({
            "jsonrpc": "2.0",
            "id": "runtime-1",
            "method": "native_host.extension_call",
            "params": {
                "cmd": "get_dom_snapshot",
                "payload": { "session_id": "session-1" },
                "data": { "include_dom_snapshot": true },
                "supervisor_boot_id": "supervisor-test",
                "supervisor_bridge_id": "bridge-test",
                "supervisor_bridge_epoch": 42
            }
        }))
        .expect("native_host.extension_call is a bridge method")
        .expect("request should be valid");

        assert_eq!(request.upstream_request_id, "runtime-1");
        assert_eq!(request.cmd, "get_dom_snapshot");
        assert_eq!(request.original_req_id, "runtime-1");
        assert_eq!(
            request.supervisor_boot_id.as_deref(),
            Some("supervisor-test")
        );
        assert_eq!(request.supervisor_bridge_id.as_deref(), Some("bridge-test"));
        assert_eq!(request.supervisor_bridge_epoch, Some(42));
        assert_eq!(
            request
                .data
                .as_ref()
                .and_then(|v| v.get("include_dom_snapshot"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );
    }

    #[test]
    fn supervisor_extension_call_requires_cmd() {
        let error = parse_extension_call_request(&json!({
            "jsonrpc": "2.0",
            "id": "runtime-1",
            "method": "native_host.extension_call",
            "params": {}
        }))
        .expect("native_host.extension_call is a bridge method")
        .expect_err("missing cmd should be rejected");

        assert_eq!(
            error.pointer("/error/code").and_then(|v| v.as_i64()),
            Some(-32602)
        );
        assert_eq!(error.get("id").and_then(|v| v.as_str()), Some("runtime-1"));
    }

    #[test]
    fn parses_supervisor_shutdown_request() {
        let (id, reason) = parse_shutdown_request(&json!({
            "jsonrpc": "2.0",
            "id": "shutdown-1",
            "method": "native_host.shutdown",
            "params": {
                "reason": "zombie bridge"
            }
        }))
        .expect("native_host.shutdown should be recognized");

        assert_eq!(id, "shutdown-1");
        assert_eq!(reason, "zombie bridge");
    }

    #[test]
    fn native_control_ping_returns_ping_response() {
        let response = handle_native_control_command(
            &json!({
                "cmd": "ping",
                "req_id": "heartbeat-1",
                "payload": { "source": "extension_keepalive" }
            }),
            true,
        )
        .expect("ping should be handled locally");

        assert_eq!(
            response.get("cmd").and_then(|v| v.as_str()),
            Some("ping_response")
        );
        assert_eq!(
            response.get("req_id").and_then(|v| v.as_str()),
            Some("heartbeat-1")
        );
        assert_eq!(
            response.get("success").and_then(|v| v.as_bool()),
            Some(true)
        );
        assert_eq!(
            response.pointer("/result/source").and_then(|v| v.as_str()),
            Some("extension_keepalive")
        );
    }

    #[tokio::test]
    async fn supervisor_rpc_requires_a_method() {
        let response = forward_supervisor_cloud_control_command(
            &json!({"cmd":"supervisor_rpc","req_id":"rpc-1","payload":{}}),
            None,
            None,
        )
        .await
        .expect("supervisor_rpc is a control command")
        .expect("missing method is a protocol response, not a transport error");

        assert_eq!(
            response.get("success").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            response.get("error_code").and_then(Value::as_str),
            Some("INVALID_SUPERVISOR_RPC")
        );
    }

    #[test]
    fn supervisor_rpc_deadlines_are_method_specific() {
        assert_eq!(
            supervisor_rpc_timeout("runs.get"),
            SUPERVISOR_RPC_DEFAULT_TIMEOUT
        );
        assert!(supervisor_rpc_timeout("diagnostics.export") > supervisor_rpc_timeout("logs.tail"));
        assert!(supervisor_rpc_timeout("logs.tail") > supervisor_rpc_timeout("runs.get"));
    }

    #[test]
    fn native_host_stdout_heartbeat_is_unsolicited_noop() {
        let heartbeat = native_host_stdout_heartbeat(7);

        assert_eq!(
            heartbeat.get("cmd").and_then(|v| v.as_str()),
            Some(STDOUT_HEARTBEAT_CMD)
        );
        assert!(heartbeat.get("req_id").is_none());
        assert_eq!(
            heartbeat
                .pointer("/payload/interval_ms")
                .and_then(|v| v.as_u64()),
            Some(STDOUT_HEARTBEAT_INTERVAL_MS)
        );
        assert_eq!(
            heartbeat.pointer("/payload/seq").and_then(|v| v.as_u64()),
            Some(7)
        );
        assert!(heartbeat
            .pointer("/payload/native_host_boot_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .starts_with("native-host-"));
    }

    #[test]
    fn pending_extension_response_accepts_well_formed_response() {
        let (_, response) = pending_extension_response(&json!({
            "req_id": "wire-1",
            "success": true,
            "result": { "ok": true }
        }))
        .expect("req_id should correlate");

        assert_eq!(
            response.get("req_id").and_then(Value::as_str),
            Some("wire-1")
        );
        assert_eq!(response.get("success").and_then(Value::as_bool), Some(true));
        assert_eq!(
            response.pointer("/result/ok").and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn pending_extension_response_turns_malformed_match_into_protocol_error() {
        let (req_id, response) = pending_extension_response(&json!({
            "req_id": "wire-2",
            "lease_id": "lease-2",
            "result": { "ok": true }
        }))
        .expect("req_id should correlate before validating envelope shape");

        assert_eq!(req_id, "wire-2");
        assert_eq!(
            response.get("req_id").and_then(Value::as_str),
            Some("wire-2")
        );
        assert_eq!(
            response.get("lease_id").and_then(Value::as_str),
            Some("lease-2")
        );
        assert_eq!(
            response.get("success").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            response.get("error_code").and_then(Value::as_str),
            Some("EXTENSION_PROTOCOL_ERROR")
        );
    }

    #[test]
    fn cancel_target_uses_active_wire_request_id() {
        let active = HashMap::from([("supervisor-step".to_string(), "native-step".to_string())]);
        let mut payload = json!({"request_id": "supervisor-step", "reason": "run cancelled"});

        rewrite_cancel_target(&mut payload, &active);

        assert_eq!(payload["request_id"], "native-step");
        assert_eq!(payload["reason"], "run cancelled");
    }

    #[tokio::test]
    async fn disconnect_removes_only_its_pending_extension_calls() {
        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (owned_tx, owned_rx) = oneshot::channel();
        let (other_tx, _other_rx) = oneshot::channel();
        pending.lock().await.insert("owned".to_string(), owned_tx);
        pending.lock().await.insert("other".to_string(), other_tx);

        remove_session_pending(&pending, &HashSet::from(["owned".to_string()])).await;

        assert!(owned_rx.await.is_err());
        assert_eq!(pending.lock().await.len(), 1);
        assert!(pending.lock().await.contains_key("other"));
    }

    #[test]
    fn native_stdout_write_failed_shutdown_reason_names_epoch_restart() {
        let error = io::Error::new(io::ErrorKind::BrokenPipe, "pipe closed");
        let reason = native_stdout_write_failed_shutdown_reason(&error);

        assert!(reason.contains("stdout write failed"));
        assert!(reason.contains("pipe closed"));
        assert!(reason.contains("native-host/native-port epoch"));
    }

    #[tokio::test]
    async fn drain_native_pending_with_disconnect_error_resolves_waiters() {
        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = oneshot::channel();
        pending.lock().await.insert("wire-1".to_string(), tx);

        let drained =
            drain_native_pending_with_disconnect_error(&pending, "native messaging stdin closed")
                .await;
        let response = rx
            .await
            .expect("pending waiter should receive synthetic failure");

        assert_eq!(drained, 1);
        assert!(pending.lock().await.is_empty());
        assert_eq!(
            response.get("req_id").and_then(Value::as_str),
            Some("wire-1")
        );
        assert_eq!(
            response.get("error_code").and_then(Value::as_str),
            Some("NATIVE_HOST_DISCONNECTED")
        );
        assert_eq!(
            response.get("success").and_then(Value::as_bool),
            Some(false)
        );
    }

    #[tokio::test]
    async fn write_native_message_rejects_host_to_chrome_frames_above_one_mib() {
        let payload = vec![b'x'; NATIVE_HOST_TO_CHROME_MAX_BYTES + 1];
        let mut sink = io::sink();
        let err = write_native_message(&mut sink, &payload)
            .await
            .expect_err("host-to-Chrome frames above 1 MiB must be rejected");

        assert!(err.to_string().contains("host-to-Chrome"));
    }

    #[test]
    fn extension_message_with_cut_emoji_still_parses() {
        let msg = br#"{"ok":true,"a":"x\ud83d","b":"\ude00 y","c":"\ud83d\ude00","d":"\\ud83d"}"#;
        let v = parse_extension_message(msg).expect("lone surrogates are repaired");
        assert_eq!(v["a"], "x\u{fffd}");
        assert_eq!(v["b"], "\u{fffd} y");
        assert_eq!(v["c"], "\u{1f600}");
        assert_eq!(v["d"], "\\ud83d");
    }

    #[tokio::test]
    async fn read_native_message_allows_chrome_to_host_limit_separately() {
        let oversized_len = (NATIVE_HOST_TO_CHROME_MAX_BYTES + 1) as u32;
        let mut frame = Vec::new();
        frame.extend_from_slice(&oversized_len.to_le_bytes());
        frame.resize(4 + oversized_len as usize, b'x');
        let mut input = frame.as_slice();

        let message = read_native_message(&mut input)
            .await
            .expect("Chrome-to-host frames use the larger protocol cap")
            .expect("frame is present");

        assert_eq!(message.len(), oversized_len as usize);
    }

    #[tokio::test]
    async fn oversize_response_artifact_is_small_reference() {
        let app_base =
            std::env::temp_dir().join(format!("rzn-native-host-artifact-test-{}", Uuid::new_v4()));
        std::env::set_var("RZN_APP_BASE_DIR", &app_base);

        let large = json!({
            "success": true,
            "result": {
                "blob": "x".repeat(4096)
            }
        });

        let artifact = write_oversize_response_artifact("execute_step", "req-1", &large, 4096)
            .await
            .expect("artifact writes");

        assert_eq!(
            artifact.pointer("/result/type").and_then(Value::as_str),
            Some("native_host_oversize_response_artifact")
        );
        let path = artifact
            .pointer("/result/path")
            .and_then(Value::as_str)
            .expect("artifact path");
        let path = std::path::Path::new(path);
        assert!(path.exists());
        assert!(path.starts_with(app_base.join("secure").join("native-host-artifacts")));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let file_mode = std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        std::env::remove_var("RZN_APP_BASE_DIR");
        let _ = fs::remove_dir_all(app_base).await;
    }

    #[test]
    fn native_control_unknown_command_is_not_handled() {
        assert!(handle_native_control_command(
            &json!({
                "cmd": "unknown",
                "req_id": "x"
            }),
            false
        )
        .is_none());
    }

    #[test]
    fn native_control_runtime_bridge_status_describes_supervisor_contract() {
        let response = handle_native_control_command(
            &json!({
                "cmd": "runtime_bridge_get_status",
                "req_id": "status-1"
            }),
            true,
        )
        .expect("runtime bridge status should be handled locally");

        assert_eq!(
            response.get("cmd").and_then(|v| v.as_str()),
            Some("runtime_bridge_get_status_response")
        );
        assert_eq!(
            response.pointer("/result/role").and_then(|v| v.as_str()),
            Some("extension_to_runtime_bridge")
        );
        assert_eq!(
            response
                .pointer("/result/supervisor/status")
                .and_then(|v| v.as_str()),
            Some("connected")
        );
        assert_eq!(
            response
                .pointer("/result/supervisor/bridge_connected")
                .and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            response
                .pointer("/result/cloud/runtime_owner")
                .and_then(|v| v.as_str()),
            Some("supervisor")
        );
        assert_eq!(
            response
                .pointer("/result/cloud/native_host_dispatch")
                .and_then(|v| v.as_str()),
            Some("disabled")
        );
    }

    #[test]
    fn app_base_env_keys_match_supervisor_aliases() {
        for key in [
            "RZN_APP_BASE_DIR",
            "RZN_SUPERVISOR_APP_BASE",
            "RZN_NATIVE_APP_BASE",
            "RZN_APP_BASE",
            "APP_BASE",
        ] {
            assert!(APP_BASE_ENV_KEYS.contains(&key));
        }
    }

    #[test]
    fn backoff_doubles_and_caps() {
        let mut ms = SUPERVISOR_RESPAWN_COOLDOWN_MS;
        let mut seen = vec![ms];
        for _ in 0..6 {
            ms = next_backoff_ms(ms, SUPERVISOR_RESPAWN_COOLDOWN_MAX_MS);
            seen.push(ms);
        }
        assert_eq!(
            seen,
            vec![5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]
        );
    }

    #[test]
    fn backoff_caps_for_endpoint_poll() {
        let mut ms = ENDPOINT_POLL_BASE_MS;
        for _ in 0..10 {
            ms = next_backoff_ms(ms, ENDPOINT_POLL_CAP_MS);
        }
        assert_eq!(ms, ENDPOINT_POLL_CAP_MS);
    }

    #[test]
    fn jitter_stays_within_twenty_percent() {
        for base in [250_u64, 1_000, 5_000, 60_000] {
            for _ in 0..50 {
                let jittered = jitter_ms(base);
                let lower = (base as f64 * 0.8).floor() as u64;
                let upper = (base as f64 * 1.2).ceil() as u64;
                assert!(
                    jittered >= lower.saturating_sub(1) && jittered <= upper + 1,
                    "base={base} jittered={jittered} lower={lower} upper={upper}"
                );
            }
        }
    }

    #[test]
    fn jitter_of_zero_is_zero() {
        assert_eq!(jitter_ms(0), 0);
    }

    #[test]
    fn classify_connect_error_detects_absent_supervisor() {
        for kind in [
            std::io::ErrorKind::NotFound,
            std::io::ErrorKind::ConnectionRefused,
        ] {
            let io_err = std::io::Error::new(kind, "no listener");
            let err = anyhow::Error::new(io_err).context("connect supervisor socket");
            assert_eq!(
                classify_supervisor_connect_error(&err),
                SupervisorProbe::Absent
            );
        }
    }

    #[test]
    fn classify_connect_error_detects_present_supervisor() {
        // Socket-level errors other than not-found/refused mean something is
        // there but unreachable for another reason.
        let io_err = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let err = anyhow::Error::new(io_err).context("connect supervisor socket");
        assert_eq!(
            classify_supervisor_connect_error(&err),
            SupervisorProbe::Present
        );

        // Handshake-level failures (bad token, timeout, closed mid-hello)
        // have no io::Error in the chain and mean a supervisor answered.
        let hello_err = anyhow!("Supervisor runtime.hello failed: {}", "boom");
        assert_eq!(
            classify_supervisor_connect_error(&hello_err),
            SupervisorProbe::Present
        );

        let timeout_err = anyhow!("Supervisor runtime.hello timed out after 5s");
        assert_eq!(
            classify_supervisor_connect_error(&timeout_err),
            SupervisorProbe::Present
        );
    }
}
