//! Safe filesystem handling for LocalSend transfers.
//!
//! Incoming names are untrusted: they are split into components, every
//! component is sanitized and traversal (absolute paths, `..`, NULs, drive
//! prefixes) is rejected before anything is created. Writes go to an exclusive
//! temporary file and are published atomically without ever overwriting an
//! existing file.
//!
//! Outgoing files are opened exactly once with `openat2` and
//! `RESOLVE_NO_SYMLINKS`/`RESOLVE_BENEATH`, and the same handle is streamed, so
//! a path swap between a check and a reopen cannot redirect a transfer.

use std::ffi::CString;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

use localsend::util::filename::{self, Rules};

/// Prefix of in-progress receive files. Published files never start with it
/// (a sender-supplied name with the prefix is renamed on publish), so it is
/// reserved for staging only.
pub const PARTIAL_PREFIX: &str = ".hyprlink-partial-";

/// Suffix of in-progress receive files: together with the numeric pid and a
/// UUID it positively identifies a staging file rather than a user file.
pub const PARTIAL_SUFFIX: &str = ".hyprlink-staging";

/// Orphaned partial files older than this are cleaned up on startup. Recent
/// ones are protected: another engine instance may still be writing them.
pub const PARTIAL_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// How deep the receive tree is walked during crash recovery.
const MAX_CLEANUP_DEPTH: usize = 64;

const MAX_COMPONENTS: usize = 64;
const MAX_WIRE_NAME_BYTES: usize = 4096;
const MAX_COLLISION_ATTEMPTS: u32 = 10_000;
const READ_CHUNK: usize = 512 * 1024;
/// Upper bound on configured quick-share roots (cache, screenshot, downloads).
pub const MAX_APPROVED_ROOTS: usize = 16;

// openat2(2) resolve flags (Linux uapi).
const RESOLVE_NO_MAGICLINKS: u64 = 0x02;
const RESOLVE_NO_SYMLINKS: u64 = 0x04;
const RESOLVE_BENEATH: u64 = 0x08;
const RENAME_NOREPLACE: u32 = 1;

#[derive(Debug)]
pub enum PathError {
    /// The name is absolute, carries a drive prefix or a NUL byte.
    AbsoluteOrInvalid,
    /// A `..` component would escape the destination.
    Traversal,
    /// The name has no usable component.
    Empty,
    /// The name is too long or has too many components.
    TooLong,
    Io {
        path: PathBuf,
        source: io::Error,
    },
    NotRegularFile(PathBuf),
    /// The file is not inside any of the approved share roots.
    OutsideApprovedRoots(PathBuf),
    TooManyRoots,
    NotEnoughSpace {
        needed: u64,
        available: u64,
    },
}

impl fmt::Display for PathError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PathError::AbsoluteOrInvalid => write!(formatter, "absolute or invalid path"),
            PathError::Traversal => write!(formatter, "path traversal is not allowed"),
            PathError::Empty => write!(formatter, "path has no usable file name"),
            PathError::TooLong => write!(formatter, "path is too long"),
            PathError::Io { path, source } => write!(formatter, "{}: {source}", path.display()),
            PathError::NotRegularFile(path) => {
                write!(formatter, "{} is not a regular file", path.display())
            }
            PathError::OutsideApprovedRoots(path) => write!(
                formatter,
                "{} is not inside an approved share directory",
                path.display()
            ),
            PathError::TooManyRoots => write!(formatter, "too many approved share directories"),
            PathError::NotEnoughSpace { needed, available } => write!(
                formatter,
                "not enough free space: {needed} bytes needed, {available} available"
            ),
        }
    }
}

impl std::error::Error for PathError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            PathError::Io { source, .. } => Some(source),
            _ => None,
        }
    }
}

fn io_error(path: impl Into<PathBuf>, source: io::Error) -> PathError {
    PathError::Io {
        path: path.into(),
        source,
    }
}

/// A validated, sanitized relative path (for example `photos/a.jpg`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelativePath {
    components: Vec<String>,
}

impl RelativePath {
    /// Splits an untrusted, peer-supplied name into safe components.
    ///
    /// Both `/` and `\` are treated as separators (Windows senders use `\`).
    /// Empty and `.` components are dropped; `..`, absolute names, drive
    /// prefixes and NUL bytes are rejected, not collapsed.
    pub fn parse(raw: &str) -> Result<Self, PathError> {
        if raw.is_empty() || raw.contains('\0') {
            return Err(PathError::AbsoluteOrInvalid);
        }
        let normalized = filename::normalize(raw);
        if normalized.starts_with('/')
            || normalized.starts_with('\\')
            || normalized.contains(':')
                && normalized
                    .split(['/', '\\'])
                    .next()
                    .is_some_and(|first| first.len() >= 2 && first.as_bytes()[1] == b':')
        {
            return Err(PathError::AbsoluteOrInvalid);
        }

        let mut components = Vec::new();
        for part in normalized.split(['/', '\\']) {
            if part.is_empty() || part == "." {
                continue;
            }
            if part == ".." {
                return Err(PathError::Traversal);
            }
            let sanitized = filename::sanitize(part, Rules::Posix);
            if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
                continue;
            }
            components.push(sanitized);
        }
        if components.is_empty() {
            return Err(PathError::Empty);
        }
        if components.len() > MAX_COMPONENTS
            || components
                .iter()
                .map(|component| component.len() + 1)
                .sum::<usize>()
                > MAX_WIRE_NAME_BYTES
        {
            return Err(PathError::TooLong);
        }
        Ok(Self { components })
    }

    pub fn components(&self) -> &[String] {
        &self.components
    }

    pub fn file_name(&self) -> &str {
        self.components.last().map(String::as_str).unwrap_or("")
    }

    pub fn to_wire(&self) -> String {
        self.components.join("/")
    }
}

/// A file opened once under the send-side safety rules.
#[derive(Debug)]
pub struct OpenedFile {
    /// The validated open handle; content is read from this exact file.
    pub file: File,
    /// The protocol file name, including the selected root for directories.
    pub wire_name: String,
    /// Size taken from `fstat` of the open handle.
    pub size: u64,
    pub metadata: std::fs::Metadata,
}

/// Expands selected files and directories into opened files.
///
/// Every path is opened with `openat2` from `/` under
/// `RESOLVE_NO_SYMLINKS`; directories are walked through directory handles.
/// Entries that cannot be opened safely are returned in `skipped` instead of
/// silently disappearing.
pub type SendCollection = (Vec<OpenedFile>, Vec<(PathBuf, String)>);

pub fn collect_send_paths(selected: &[PathBuf]) -> Result<SendCollection, PathError> {
    let root = open_root()?;
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    for path in selected {
        let absolute = if path.is_absolute() {
            path.clone()
        } else {
            std::env::current_dir()
                .map_err(|error| io_error(path, error))?
                .join(path)
        };
        let relative = relative_components(&absolute)?;
        let handle = open_beneath(root.as_raw_fd(), &relative)?;
        let file = File::from(handle);
        let metadata = file
            .metadata()
            .map_err(|error| io_error(&absolute, error))?;
        if metadata.is_dir() {
            let root_name = absolute
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .ok_or(PathError::Empty)?;
            walk_directory(
                file,
                &mut vec![sanitize_wire_component(&root_name)],
                &mut files,
                &mut skipped,
            )?;
        } else if metadata.is_file() {
            let name = absolute
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .ok_or(PathError::Empty)?;
            files.push(OpenedFile {
                wire_name: sanitize_wire_component(&name),
                size: metadata.len(),
                metadata,
                file,
            });
        } else {
            return Err(PathError::NotRegularFile(absolute));
        }
    }
    Ok((files, skipped))
}

/// Opens copied clipboard files (from `text/uri-list`).
///
/// Each path is opened once from `/` with `RESOLVE_NO_SYMLINKS`; only regular
/// files are accepted. Directories, special files and symlinks are rejected,
/// and the same handle is streamed later.
pub fn collect_clipboard_files(selected: &[PathBuf]) -> Result<SendCollection, PathError> {
    let root = open_root()?;
    let mut files = Vec::new();
    for path in selected {
        let absolute = if path.is_absolute() {
            path.clone()
        } else {
            std::env::current_dir()
                .map_err(|error| io_error(path, error))?
                .join(path)
        };
        let relative = relative_components(&absolute)?;
        let handle = open_beneath(root.as_raw_fd(), &relative)?;
        let file = File::from(handle);
        let metadata = file
            .metadata()
            .map_err(|error| io_error(&absolute, error))?;
        if !metadata.is_file() {
            return Err(PathError::NotRegularFile(absolute));
        }
        let name = absolute
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .ok_or(PathError::Empty)?;
        files.push(OpenedFile {
            wire_name: sanitize_wire_component(&name),
            size: metadata.len(),
            metadata,
            file,
        });
    }
    Ok((files, Vec::new()))
}

/// The directories quick-share artifact sends may read from.
///
/// Roots are canonicalized once when the daemon publishes them. Opening a file
/// re-resolves it beneath the root with `openat2` and no symlink traversal, so
/// a path swap after the check cannot escape the approved directory.
#[derive(Debug, Default)]
pub struct ApprovedRoots {
    roots: Vec<PathBuf>,
}

impl ApprovedRoots {
    pub fn new(roots: &[PathBuf]) -> Result<Self, PathError> {
        if roots.len() > MAX_APPROVED_ROOTS {
            return Err(PathError::TooManyRoots);
        }
        let home = crate::config::home_dir();
        let mut canonical: Vec<PathBuf> = Vec::new();
        for root in roots {
            if !root.is_absolute() {
                return Err(io_error(
                    root,
                    io::Error::new(io::ErrorKind::InvalidInput, "share root must be absolute"),
                ));
            }
            let resolved = std::fs::canonicalize(root).map_err(|error| io_error(root, error))?;
            let metadata =
                std::fs::metadata(&resolved).map_err(|error| io_error(&resolved, error))?;
            if !metadata.is_dir() {
                return Err(io_error(
                    &resolved,
                    io::Error::new(io::ErrorKind::InvalidInput, "share root is not a directory"),
                ));
            }
            if resolved == Path::new("/") {
                return Err(io_error(
                    &resolved,
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "refusing the filesystem root as a share root",
                    ),
                ));
            }
            if home.as_deref().is_some_and(|home| home == resolved) {
                return Err(io_error(
                    &resolved,
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "refusing the home directory itself as a share root",
                    ),
                ));
            }
            if !canonical.contains(&resolved) {
                canonical.push(resolved);
            }
        }
        Ok(Self { roots: canonical })
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    /// Opens `path` beneath one approved root, without following symlinks.
    pub fn open_file(&self, path: &Path) -> Result<OpenedFile, PathError> {
        if !path.is_absolute() || path.as_os_str().as_bytes().contains(&0) {
            return Err(PathError::AbsoluteOrInvalid);
        }
        for root in &self.roots {
            let Ok(relative) = path.strip_prefix(root) else {
                continue;
            };
            let relative = normalize_relative(relative)?;
            if relative.as_os_str().is_empty() {
                continue;
            }
            let root_handle = open_directory(root)?;
            let handle = open_beneath(root_handle.as_raw_fd(), &relative)?;
            let file = File::from(handle);
            let metadata = file.metadata().map_err(|error| io_error(path, error))?;
            if !metadata.is_file() {
                return Err(PathError::NotRegularFile(path.to_path_buf()));
            }
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .ok_or(PathError::Empty)?;
            return Ok(OpenedFile {
                wire_name: sanitize_wire_component(&name),
                size: metadata.len(),
                metadata,
                file,
            });
        }
        Err(PathError::OutsideApprovedRoots(path.to_path_buf()))
    }
}

/// Rejects `..` and absolute components in a path that is already known to be
/// lexically beneath a root.
fn normalize_relative(path: &Path) -> Result<PathBuf, PathError> {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(name) => normalized.push(name),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PathError::Traversal)
            }
        }
    }
    Ok(normalized)
}

/// Opens a canonical directory without following symlinks.
fn open_directory(path: &Path) -> Result<OwnedFd, PathError> {
    let root = open_root()?;
    let relative = relative_components(path)?;
    openat2(
        root.as_raw_fd(),
        &relative,
        libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC,
        0,
        RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
    )
    .map_err(|error| io_error(path, error))
}

/// Walks `dir` through its directory handle, opening every entry relative to
/// it. Symlinks and special files are skipped, never followed.
fn walk_directory(
    dir: File,
    base: &mut Vec<String>,
    files: &mut Vec<OpenedFile>,
    skipped: &mut Vec<(PathBuf, String)>,
) -> Result<(), PathError> {
    let fd = dir.as_raw_fd();
    let mut names: Vec<std::ffi::OsString> = Vec::new();
    // fdopendir takes ownership of its descriptor, so hand it a duplicate and
    // keep `dir` open for the recursive openat calls.
    // SAFETY: dup returns a new descriptor or -1.
    let duplicate = unsafe { libc::dup(fd) };
    if duplicate < 0 {
        return Err(io_error("<directory>", io::Error::last_os_error()));
    }
    // SAFETY: the duplicate is a valid directory descriptor owned by us.
    let stream = unsafe { libc::fdopendir(duplicate) };
    if stream.is_null() {
        // fdopendir failed; it did not take ownership of the descriptor on failure.
        unsafe { libc::close(duplicate) };
        return Err(io_error("<directory>", io::Error::last_os_error()));
    }
    loop {
        // SAFETY: `stream` is a valid DIR pointer and readdir returns either
        // NULL or a valid entry pointer.
        let entry = unsafe { libc::readdir(stream) };
        if entry.is_null() {
            break;
        }
        // SAFETY: d_name is a NUL-terminated array inside the entry.
        let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };
        let name = std::ffi::OsStr::from_bytes(name.to_bytes()).to_os_string();
        if name == "." || name == ".." {
            continue;
        }
        names.push(name);
    }
    // SAFETY: closes the DIR and its descriptor exactly once.
    unsafe { libc::closedir(stream) };
    names.sort();

    for name in names {
        let mut display = PathBuf::new();
        for component in base.iter() {
            display.push(component);
        }
        display.push(&name);
        let result = open_beneath(fd, Path::new(&name));
        let handle = match result {
            Ok(handle) => handle,
            Err(error) => {
                skipped.push((
                    PathBuf::from(&display),
                    format!("could not open safely: {error}"),
                ));
                continue;
            }
        };
        let file = File::from(handle);
        let metadata = match file.metadata() {
            Ok(metadata) => metadata,
            Err(error) => {
                skipped.push((PathBuf::from(&display), error.to_string()));
                continue;
            }
        };
        base.push(sanitize_wire_component(&name.to_string_lossy()));
        if metadata.is_dir() {
            walk_directory(file, base, files, skipped)?;
        } else if metadata.is_file() {
            files.push(OpenedFile {
                wire_name: base.join("/"),
                size: metadata.len(),
                metadata,
                file,
            });
        } else {
            skipped.push((PathBuf::from(&display), "not a regular file".to_string()));
        }
        base.pop();
    }
    Ok(())
}

/// A receive destination reserved with an exclusive temporary file.
#[derive(Debug)]
pub struct StagedDestination {
    temp_path: PathBuf,
    parent: PathBuf,
    desired_name: String,
    /// Kept open so the reservation cannot be replaced while we hold it.
    _file: File,
    published: bool,
}

impl StagedDestination {
    /// Creates the parent directories of `relative` under `root` (rejecting
    /// symlinks at every level) and reserves an exclusive temporary file.
    pub fn create(root: &Path, relative: &RelativePath) -> Result<Self, PathError> {
        let parent =
            ensure_destination_dir(root, &relative.components[..relative.components.len() - 1])?;
        let desired_name = relative.file_name().to_string();
        for _ in 0..16 {
            let temp_path = parent.join(format!(
                "{PARTIAL_PREFIX}{}-{}{PARTIAL_SUFFIX}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&temp_path)
            {
                Ok(file) => {
                    return Ok(Self {
                        temp_path,
                        parent,
                        desired_name,
                        _file: file,
                        published: false,
                    })
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(io_error(temp_path, error)),
            }
        }
        Err(io_error(
            parent,
            io::Error::new(
                io::ErrorKind::AlreadyExists,
                "could not reserve a temporary name",
            ),
        ))
    }

    pub fn temp_path(&self) -> &Path {
        &self.temp_path
    }

    pub fn desired_name(&self) -> &str {
        &self.desired_name
    }

    /// Publishes the finished file under a collision-free name without ever
    /// overwriting an existing file. Returns the final path.
    pub fn publish(&mut self) -> Result<PathBuf, PathError> {
        let desired = publishable_name(&self.desired_name);
        for attempt in 0..MAX_COLLISION_ATTEMPTS {
            let candidate = self.parent.join(collision_name(&desired, attempt));
            match rename_noreplace(&self.temp_path, &candidate) {
                Ok(()) => {
                    self.published = true;
                    return Ok(candidate);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(io_error(candidate, error)),
            }
        }
        Err(io_error(
            self.parent.clone(),
            io::Error::new(io::ErrorKind::AlreadyExists, "no collision-free name left"),
        ))
    }

    /// Removes the temporary file (best effort).
    pub fn discard(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.temp_path);
            self.published = true;
        }
    }
}

impl Drop for StagedDestination {
    fn drop(&mut self) {
        self.discard();
    }
}

/// `stem (n).ext`, or `name (n)` without an extension.
pub fn collision_name(name: &str, attempt: u32) -> String {
    if attempt == 0 {
        return name.to_string();
    }
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => format!("{stem} ({attempt}).{extension}"),
        _ => format!("{name} ({attempt})"),
    }
}

/// Creates `root` (mode 0700) when missing and every intermediate component of
/// `components`, refusing symlinks. Returns the final directory.
pub fn ensure_destination_dir(root: &Path, components: &[String]) -> Result<PathBuf, PathError> {
    ensure_plain_dir(root)?;
    let mut current = root.to_path_buf();
    for component in components {
        if component.is_empty() || component == "." || component == ".." {
            return Err(PathError::Traversal);
        }
        current.push(component);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(io_error(
                        &current,
                        io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "destination component is not a plain directory",
                        ),
                    ));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let mut builder = std::fs::DirBuilder::new();
                builder.mode(0o700);
                builder
                    .create(&current)
                    .map_err(|error| io_error(&current, error))?;
                let metadata = std::fs::symlink_metadata(&current)
                    .map_err(|error| io_error(&current, error))?;
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(io_error(
                        &current,
                        io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "created destination component is not a plain directory",
                        ),
                    ));
                }
            }
            Err(error) => return Err(io_error(&current, error)),
        }
    }
    Ok(current)
}

fn ensure_plain_dir(path: &Path) -> Result<(), PathError> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(io_error(
                    path,
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "receive directory is not a plain directory",
                    ),
                ));
            }
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            builder.mode(0o700);
            builder
                .create(path)
                .map_err(|error| io_error(path, error))?;
            let metadata =
                std::fs::symlink_metadata(path).map_err(|error| io_error(path, error))?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(io_error(
                    path,
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "created receive directory is not a plain directory",
                    ),
                ));
            }
            Ok(())
        }
        Err(error) => Err(io_error(path, error)),
    }
}

/// Free bytes available to this user on the filesystem of `path`.
pub fn available_bytes(path: &Path) -> io::Result<u64> {
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
    // SAFETY: `c_path` is a valid NUL-terminated path and `stat` is a
    // properly aligned, zeroed output buffer.
    unsafe {
        let mut stat: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c_path.as_ptr(), &mut stat) != 0 {
            return Err(io::Error::last_os_error());
        }
        let block = (stat.f_frsize as u64).max(1);
        Ok((stat.f_bavail as u64).saturating_mul(block))
    }
}

/// Checks that `needed` bytes plus the configured reserve fit on `path`.
pub fn ensure_space(path: &Path, needed: u64, reserve: u64) -> Result<(), PathError> {
    let available = available_bytes(path).map_err(|error| io_error(path, error))?;
    let required = needed.saturating_add(reserve);
    if available < required {
        return Err(PathError::NotEnoughSpace {
            needed: required,
            available,
        });
    }
    Ok(())
}

/// Reads a chunk of at most [`READ_CHUNK`] bytes from an open file.
pub async fn read_chunk(file: &mut tokio::fs::File, buffer: &mut Vec<u8>) -> io::Result<usize> {
    use tokio::io::AsyncReadExt;

    buffer.resize(READ_CHUNK, 0);
    let read = file.read(buffer).await?;
    buffer.truncate(read);
    Ok(read)
}

/// What a startup cleanup removed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialCleanup {
    pub removed: usize,
    pub bytes: u64,
}

/// Removes orphaned `.hyprlink-partial-*` files below `root` (crash recovery).
///
/// Only regular files whose name carries our prefix and whose modification
/// time is older than `max_age` are removed. Symlinks are never followed (not
/// as files and not as directories), so nothing outside `root` can be touched,
/// and recent partials of a running instance are protected by the age check.
/// Errors on single entries are logged and skipped.
pub fn cleanup_partial_files(root: &Path, max_age: Duration) -> PartialCleanup {
    let mut cleanup = PartialCleanup::default();
    match std::fs::symlink_metadata(root) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        _ => return cleanup,
    }
    cleanup_directory(root, max_age, &mut cleanup, 0);
    cleanup
}

fn cleanup_directory(
    directory: &Path,
    max_age: Duration,
    cleanup: &mut PartialCleanup,
    depth: usize,
) {
    if depth >= MAX_CLEANUP_DEPTH {
        tracing::warn!(
            directory = %directory.display(),
            "receive directory is nested too deeply; stopping crash cleanup"
        );
        return;
    }
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) => {
            tracing::warn!(directory = %directory.display(), %error, "could not scan for partial files");
            return;
        }
    };
    for entry in entries.flatten() {
        // `DirEntry::file_type` does not follow symlinks.
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) => {
                tracing::warn!(path = %entry.path().display(), %error, "could not inspect entry");
                continue;
            }
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            cleanup_directory(&path, max_age, cleanup, depth + 1);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if !is_staging_name(&name) {
            continue;
        }
        // `DirEntry::metadata` does not traverse symlinks either.
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "could not inspect partial file");
                continue;
            }
        };
        let age = metadata
            .modified()
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .unwrap_or_default();
        if age < max_age {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {
                cleanup.removed += 1;
                cleanup.bytes = cleanup.bytes.saturating_add(metadata.len());
                tracing::info!(path = %path.display(), "removed orphaned partial receive file");
            }
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "could not remove partial file");
            }
        }
    }
}

fn sanitize_wire_component(name: &str) -> String {
    let sanitized = filename::sanitize(name, Rules::Posix);
    if sanitized.is_empty() {
        "untitled".to_string()
    } else {
        sanitized
    }
}

/// A completed file never uses the staging prefix: a sender-supplied name that
/// looks like a staging file is renamed instead of being mistaken for one.
fn publishable_name(name: &str) -> String {
    if name.starts_with(PARTIAL_PREFIX) {
        format!("received-{name}")
    } else {
        name.to_string()
    }
}

/// True only for the exact staging shape this engine creates:
/// `.hyprlink-partial-<pid>-<uuid>.hyprlink-staging`.
pub fn is_staging_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(PARTIAL_PREFIX) else {
        return false;
    };
    let Some(rest) = rest.strip_suffix(PARTIAL_SUFFIX) else {
        return false;
    };
    let Some((pid, id)) = rest.split_once('-') else {
        return false;
    };
    !pid.is_empty()
        && pid.bytes().all(|byte| byte.is_ascii_digit())
        && uuid::Uuid::parse_str(id).is_ok()
}

fn relative_components(path: &Path) -> Result<PathBuf, PathError> {
    let mut relative = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(name) => relative.push(name),
            Component::ParentDir | Component::Prefix(_) => return Err(PathError::Traversal),
        }
    }
    if relative.as_os_str().is_empty() {
        return Err(PathError::Empty);
    }
    Ok(relative)
}

/// Opens `/` as the anchor for absolute paths.
fn open_root() -> Result<OwnedFd, PathError> {
    let root = File::open("/").map_err(|error| io_error("/", error))?;
    Ok(OwnedFd::from(root))
}

/// Opens `relative` beneath `dirfd` with symlink resolution disabled.
fn open_beneath(dirfd: RawFd, relative: &Path) -> Result<OwnedFd, PathError> {
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
    openat2(
        dirfd,
        relative,
        flags,
        0,
        RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
    )
    .map_err(|error| match error.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::EXDEV) => io_error(
            relative,
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "path contains a symlink or escapes the selected root",
            ),
        ),
        _ => io_error(relative, error),
    })
}

#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

/// `openat2(2)` without depending on a libc wrapper.
fn openat2(dirfd: RawFd, path: &Path, flags: i32, mode: u32, resolve: u64) -> io::Result<OwnedFd> {
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
    let how = OpenHow {
        flags: (flags | libc::O_CLOEXEC) as u64,
        mode: u64::from(mode),
        resolve,
    };
    // SAFETY: openat2 is a Linux syscall taking the directory fd, a
    // NUL-terminated path, a pointer to the properly sized open_how struct and
    // its size. The returned descriptor is owned on success.
    let result = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            dirfd,
            c_path.as_ptr(),
            std::ptr::addr_of!(how),
            std::mem::size_of::<OpenHow>(),
        )
    };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(result as RawFd) })
}

/// Atomic publish that refuses to replace `to`.
fn rename_noreplace(from: &Path, to: &Path) -> io::Result<()> {
    let from_c = CString::new(from.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
    let to_c = CString::new(to.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
    // SAFETY: renameat2 takes valid NUL-terminated paths and an integer flag.
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from_c.as_ptr(),
            libc::AT_FDCWD,
            to_c.as_ptr(),
            RENAME_NOREPLACE,
        )
    };
    if result == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        // Fall back for filesystems/kernels without RENAME_NOREPLACE: a hard
        // link has the same no-overwrite guarantee, then drop the temp name.
        Some(libc::ENOSYS) | Some(libc::EINVAL) | Some(libc::EOPNOTSUPP) => {
            std::fs::hard_link(from, to)?;
            std::fs::remove_file(from)?;
            Ok(())
        }
        _ => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::os::unix::fs::symlink;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn relative_names_are_sanitized() {
        let path = RelativePath::parse("photos/holiday\\img 1.jpg").unwrap();
        assert_eq!(path.to_wire(), "photos/holiday/img 1.jpg");

        let path = RelativePath::parse("a/./b//c").unwrap();
        assert_eq!(path.to_wire(), "a/b/c");

        let path = RelativePath::parse("a\u{0}b").unwrap_err();
        assert!(matches!(path, PathError::AbsoluteOrInvalid));
    }

    #[test]
    fn traversal_and_absolute_names_are_rejected() {
        for raw in [
            "../etc/passwd",
            "a/../../b",
            "..",
            "a/..",
            "/etc/passwd",
            "\\\\server\\share\\file",
            "C:\\Windows\\evil.exe",
            "c:relative",
        ] {
            let error = RelativePath::parse(raw).unwrap_err();
            assert!(
                matches!(
                    error,
                    PathError::Traversal | PathError::AbsoluteOrInvalid | PathError::Empty
                ),
                "{raw}: unexpected error {error}"
            );
        }
    }

    #[test]
    fn empty_and_overlong_names_are_rejected() {
        assert!(matches!(
            RelativePath::parse(""),
            Err(PathError::AbsoluteOrInvalid)
        ));
        assert!(matches!(
            RelativePath::parse("///"),
            Err(PathError::AbsoluteOrInvalid)
        ));
        let long = vec!["a".repeat(200); 30].join("/");
        assert!(matches!(
            RelativePath::parse(&long),
            Err(PathError::TooLong)
        ));
    }

    #[test]
    fn publish_never_overwrites_and_picks_a_new_name() {
        let dir = temp_dir();
        let root = dir.path().join("HyprLink");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("note.txt"), b"original").unwrap();

        let relative = RelativePath::parse("note.txt").unwrap();
        let mut staged = StagedDestination::create(&root, &relative).unwrap();
        {
            let mut file = OpenOptions::new()
                .write(true)
                .open(staged.temp_path())
                .unwrap();
            file.write_all(b"received").unwrap();
        }
        let published = staged.publish().unwrap();

        assert_eq!(published.file_name().unwrap(), "note (1).txt");
        assert_eq!(std::fs::read(root.join("note.txt")).unwrap(), b"original");
        assert_eq!(std::fs::read(published).unwrap(), b"received");
    }

    #[test]
    fn discarded_partials_are_removed() {
        let dir = temp_dir();
        let root = dir.path().join("HyprLink");
        let relative = RelativePath::parse("dir/file.bin").unwrap();
        let staged = StagedDestination::create(&root, &relative).unwrap();
        let temp = staged.temp_path().to_path_buf();
        assert!(temp.exists());
        drop(staged);
        assert!(!temp.exists());
    }

    #[test]
    fn symlinked_destination_component_is_rejected() {
        let dir = temp_dir();
        let root = dir.path().join("HyprLink");
        std::fs::create_dir_all(&root).unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        symlink(&outside, root.join("link")).unwrap();

        let relative = RelativePath::parse("link/file.txt").unwrap();
        let error = StagedDestination::create(&root, &relative).unwrap_err();
        assert!(matches!(error, PathError::Io { .. }));
        assert!(!outside.join("file.txt").exists());
    }

    #[test]
    fn nested_directories_are_created_privately() {
        let dir = temp_dir();
        let root = dir.path().join("HyprLink");
        let relative = RelativePath::parse("a/b/c.txt").unwrap();
        let staged = StagedDestination::create(&root, &relative).unwrap();
        let parent = staged.temp_path().parent().unwrap().to_path_buf();
        drop(staged);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(parent).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[test]
    fn selected_symlink_is_rejected_but_regular_files_open() {
        let dir = temp_dir();
        let real = dir.path().join("real.txt");
        std::fs::write(&real, b"content").unwrap();
        let link = dir.path().join("link.txt");
        symlink(&real, &link).unwrap();

        let (files, skipped) = collect_send_paths(std::slice::from_ref(&real)).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].size, 7);
        assert!(skipped.is_empty());

        let error = collect_send_paths(std::slice::from_ref(&link)).unwrap_err();
        assert!(matches!(error, PathError::Io { .. }));
    }

    #[test]
    fn directory_walk_keeps_structure_and_skips_symlinks() {
        let dir = temp_dir();
        let root = dir.path().join("album");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        std::fs::write(root.join("a.jpg"), b"a").unwrap();
        std::fs::write(root.join("nested/b.txt"), b"bb").unwrap();
        symlink(root.join("a.jpg"), root.join("link.jpg")).unwrap();

        let (mut files, skipped) = collect_send_paths(std::slice::from_ref(&root)).unwrap();
        files.sort_by(|left, right| left.wire_name.cmp(&right.wire_name));
        let names: Vec<&str> = files.iter().map(|file| file.wire_name.as_str()).collect();
        assert_eq!(names, ["album/a.jpg", "album/nested/b.txt"]);
        assert_eq!(
            skipped.len(),
            1,
            "the symlink must be reported, not followed"
        );
    }

    #[tokio::test]
    async fn chunked_read_stops_at_eof() {
        let dir = temp_dir();
        let path = dir.path().join("data.bin");
        std::fs::write(&path, vec![7u8; 10]).unwrap();
        let mut file = tokio::fs::File::open(&path).await.unwrap();
        let mut buffer = Vec::new();
        let read = read_chunk(&mut file, &mut buffer).await.unwrap();
        assert_eq!(read, 10);
        assert_eq!(buffer.len(), 10);
        let read = read_chunk(&mut file, &mut buffer).await.unwrap();
        assert_eq!(read, 0);
    }

    #[test]
    fn available_space_is_reported() {
        let dir = temp_dir();
        let available = available_bytes(dir.path()).unwrap();
        assert!(available > 0);
        assert!(ensure_space(dir.path(), 1, 1).is_ok());
        let error = ensure_space(dir.path(), u64::MAX / 2, 0).unwrap_err();
        assert!(matches!(error, PathError::NotEnoughSpace { .. }));
    }

    #[test]
    fn collision_names_keep_the_extension() {
        assert_eq!(collision_name("a.txt", 0), "a.txt");
        assert_eq!(collision_name("a.txt", 2), "a (2).txt");
        assert_eq!(collision_name("noext", 1), "noext (1)");
        assert_eq!(collision_name(".hidden", 1), ".hidden (1)");
    }

    fn age_file(path: &Path, age: Duration) {
        let file = OpenOptions::new().write(true).open(path).unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(SystemTime::now() - age))
            .unwrap();
    }

    fn staging_name() -> String {
        format!(
            "{PARTIAL_PREFIX}{}-{}{PARTIAL_SUFFIX}",
            std::process::id(),
            uuid::Uuid::new_v4()
        )
    }

    #[test]
    fn crash_cleanup_removes_only_old_partials() {
        let dir = temp_dir();
        let root = dir.path().join("HyprLink");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        let old = root.join(staging_name());
        let old_nested = root.join("nested").join(staging_name());
        let recent = root.join(staging_name());
        let unrelated = root.join("keep.txt");
        // A legitimate completed file that merely looks reserved.
        let legit = root.join(format!("{PARTIAL_PREFIX}legit.txt"));
        for path in [&old, &old_nested, &recent, &unrelated, &legit] {
            std::fs::write(path, b"data").unwrap();
        }
        age_file(&old, PARTIAL_MAX_AGE + Duration::from_secs(60));
        age_file(&old_nested, PARTIAL_MAX_AGE + Duration::from_secs(60));
        age_file(&unrelated, PARTIAL_MAX_AGE + Duration::from_secs(60));
        age_file(&legit, PARTIAL_MAX_AGE + Duration::from_secs(60));

        let cleanup = cleanup_partial_files(&root, PARTIAL_MAX_AGE);
        assert_eq!(cleanup.removed, 2);
        assert_eq!(cleanup.bytes, 8);
        assert!(!old.exists());
        assert!(!old_nested.exists());
        assert!(recent.exists(), "recent partials may be active");
        assert!(unrelated.exists(), "unrelated files are never touched");
        assert!(legit.exists(), "completed files are never cleaned up");
    }

    #[test]
    fn crash_cleanup_never_follows_symlinks() {
        let dir = temp_dir();
        let root = dir.path().join("HyprLink");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let target = outside.join("precious.txt");
        std::fs::write(&target, b"precious").unwrap();
        age_file(&target, PARTIAL_MAX_AGE + Duration::from_secs(60));
        // A symlink whose name looks like a staging file.
        symlink(&target, root.join(staging_name())).unwrap();
        // A symlinked directory containing an old staging file.
        let outside_partial = outside.join(staging_name());
        std::fs::write(&outside_partial, b"outside").unwrap();
        age_file(&outside_partial, PARTIAL_MAX_AGE + Duration::from_secs(60));
        symlink(&outside, root.join("linked-dir")).unwrap();

        let cleanup = cleanup_partial_files(&root, PARTIAL_MAX_AGE);
        assert_eq!(cleanup.removed, 0);
        assert!(target.exists());
        assert!(outside_partial.exists());
    }

    #[test]
    fn crash_cleanup_ignores_a_symlinked_root() {
        let dir = temp_dir();
        let real = dir.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        let partial = real.join(staging_name());
        std::fs::write(&partial, b"x").unwrap();
        age_file(&partial, PARTIAL_MAX_AGE + Duration::from_secs(60));
        let link = dir.path().join("link");
        symlink(&real, &link).unwrap();

        let cleanup = cleanup_partial_files(&link, PARTIAL_MAX_AGE);
        assert_eq!(cleanup.removed, 0);
        assert!(partial.exists());
    }

    #[test]
    fn published_files_never_use_the_staging_prefix() {
        let dir = temp_dir();
        let root = dir.path().join("HyprLink");
        let relative = RelativePath::parse(".hyprlink-partial-important.txt").unwrap();
        let mut staged = StagedDestination::create(&root, &relative).unwrap();
        let published = staged.publish().unwrap();
        let name = published.file_name().unwrap().to_str().unwrap();
        assert!(
            !name.starts_with(PARTIAL_PREFIX),
            "published name must not look staged: {name}"
        );
        assert!(published.exists());
        assert!(!is_staging_name(name));
    }

    #[test]
    fn approved_roots_open_only_files_beneath_them() {
        let dir = temp_dir();
        let root = dir.path().join("share");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("nested/note.txt"), b"hello").unwrap();
        std::fs::write(outside.join("secret.txt"), b"secret").unwrap();

        let roots = ApprovedRoots::new(std::slice::from_ref(&root)).unwrap();
        let opened = roots.open_file(&root.join("nested/note.txt")).unwrap();
        assert_eq!(opened.size, 5);
        assert_eq!(opened.wire_name, "note.txt");

        let error = roots.open_file(&outside.join("secret.txt")).unwrap_err();
        assert!(matches!(error, PathError::OutsideApprovedRoots(_)));

        // A lexical escape inside the root prefix is rejected, not normalized.
        let error = roots
            .open_file(&root.join("nested/../../outside/secret.txt"))
            .unwrap_err();
        assert!(matches!(error, PathError::Traversal));

        // A symlink inside the root cannot redirect the open outside it.
        symlink(outside.join("secret.txt"), root.join("escape.txt")).unwrap();
        let error = roots.open_file(&root.join("escape.txt")).unwrap_err();
        assert!(matches!(error, PathError::Io { .. }));
    }

    #[test]
    fn approved_roots_reject_dangerous_roots() {
        assert!(ApprovedRoots::new(&[PathBuf::from("/")]).is_err());
        assert!(ApprovedRoots::new(&[PathBuf::from("relative/dir")]).is_err());
        if let Some(home) = crate::config::home_dir() {
            assert!(
                ApprovedRoots::new(std::slice::from_ref(&home)).is_err(),
                "the home directory itself must not be a share root"
            );
        }
        let many: Vec<PathBuf> = (0..MAX_APPROVED_ROOTS + 1)
            .map(|index| PathBuf::from(format!("/tmp/many-{index}")))
            .collect();
        assert!(matches!(
            ApprovedRoots::new(&many).unwrap_err(),
            PathError::TooManyRoots
        ));
    }

    #[test]
    fn clipboard_files_are_regular_files_only() {
        let dir = temp_dir();
        let file = dir.path().join("note.txt");
        std::fs::write(&file, b"data").unwrap();
        let (files, skipped) = collect_clipboard_files(std::slice::from_ref(&file)).unwrap();
        assert_eq!(files.len(), 1);
        assert!(skipped.is_empty());

        let sub = dir.path().join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        assert!(matches!(
            collect_clipboard_files(&[sub]).unwrap_err(),
            PathError::NotRegularFile(_)
        ));

        let link = dir.path().join("link.txt");
        symlink(&file, &link).unwrap();
        assert!(matches!(
            collect_clipboard_files(&[link]).unwrap_err(),
            PathError::Io { .. }
        ));
    }
}
