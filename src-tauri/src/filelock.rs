//! An exclusive lock shared by the app and `qamba-mcp`.
//!
//! The lock is a sibling file (`studio.json.lock`, `project.json.lock`).
//! Creating it with `create_new` is atomic, so two writers cannot both believe
//! they hold it. The kernel would release an `flock` if the process died; this
//! file would not, so a dead owner's pid is treated as a free lock rather than
//! a permanent one. A live owner is never stolen — a long S3 copy is allowed
//! to keep the lock for as long as that process is still running.
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

pub struct FileLock {
    path: PathBuf,
    _file: File,
}

impl FileLock {
    pub fn acquire(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let start = Instant::now();
        loop {
            match OpenOptions::new().write(true).create_new(true).open(path) {
                Ok(mut file) => {
                    let _ = writeln!(file, "{}", std::process::id());
                    let _ = file.sync_all();
                    return Ok(FileLock { path: path.to_path_buf(), _file: file });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    if stale(path) {
                        let _ = std::fs::remove_file(path);
                        continue;
                    }
                    if start.elapsed() > Duration::from_secs(20) {
                        return Err(format!("timed out waiting for {}", path.display()));
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn stale(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else { return true };
    let Ok(pid) = text.trim().parse::<u32>() else {
        // The owner has created the file and not yet written a pid. Give it
        // a moment; an empty file that is still empty is a crashed owner.
        let age = std::fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .map(|d| d.as_secs())
            .unwrap_or(u64::MAX);
        return age > 2;
    };
    if pid == std::process::id() {
        return false;
    }
    !process_alive(pid)
}

fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        return Path::new(&format!("/proc/{pid}")).exists();
    }
    #[cfg(not(target_os = "linux"))]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(true)
    }
}

/// Temp file, fsync, rename. A crash keeps the previous file.
pub fn atomic_write(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut tmp_name = dest.file_name().unwrap_or_default().to_os_string();
    tmp_name.push(".tmp");
    let tmp = dest.with_file_name(tmp_name);
    {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, dest).map_err(|e| e.to_string())
}

/// Read the whole file. Missing is an empty string, not an error.
pub fn read_optional(path: &Path) -> Result<String, String> {
    if !path.exists() {
        return Ok(String::new());
    }
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut s = String::new();
    f.read_to_string(&mut s).map_err(|e| e.to_string())?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    #[test]
    fn a_lock_serializes_two_writers_and_releases_on_drop() {
        let dir = std::env::temp_dir().join(format!("qamba-lock-{}", uuid_ish()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let lock_path = dir.join("studio.json.lock");
        let counter = dir.join("n");
        std::fs::write(&counter, b"0").unwrap();

        let barrier = Arc::new(Barrier::new(8));
        std::thread::scope(|s| {
            for _ in 0..8 {
                let barrier = barrier.clone();
                let lock_path = lock_path.clone();
                let counter = counter.clone();
                s.spawn(move || {
                    barrier.wait();
                    let _guard = FileLock::acquire(&lock_path).unwrap();
                    let n: u32 = std::fs::read_to_string(&counter).unwrap().trim().parse().unwrap();
                    std::fs::write(&counter, (n + 1).to_string()).unwrap();
                });
            }
        });
        assert_eq!(std::fs::read_to_string(&counter).unwrap(), "8");
        assert!(!lock_path.exists(), "the lock file is gone once every writer dropped it");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn uuid_ish() -> String {
        format!("{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos())
    }
}
