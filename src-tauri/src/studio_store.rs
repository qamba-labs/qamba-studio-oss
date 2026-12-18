//! The studio library on disk.
//!
//! One JSON document for every library that is not a project:
//! prompt presets and their samples, the global Bible, and the studio-owned
//! asset rows those point at. Media bytes sit beside it, under
//! `local/_studio/media/<b2_key>` when Preferences is local, or at
//! `s3://<bucket>/_studio/<b2_key>` when S3 is on. The records themselves
//! always stay in this file.
//!
//! The app and `qamba-mcp` are both writers. Every mutation takes the sibling
//! lock, re-reads, and renames a temp file over the real one, the same shape
//! as a project save. `revision` moves on every such write so the open app
//! can tell a file it did not write from one it did.
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::filelock::{atomic_write, read_optional, FileLock};
use crate::localstore::{local_root, storage_owner};

pub const STUDIO_OWNER: &str = "_studio";

/// Collections inside `studio.json`. The names are the future Supabase tables.
/// `assets` is the studio-owned media registry, not a project's `assets` table.
pub const STUDIO_COLLECTION_KEYS: &[&str] = &[
    "prompt_presets",
    "prompt_preset_samples",
    "library_bible_entries",
    "library_bible_assets",
    "assets",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct StudioDoc {
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub prompt_presets: Vec<Value>,
    #[serde(default)]
    pub prompt_preset_samples: Vec<Value>,
    #[serde(default)]
    pub library_bible_entries: Vec<Value>,
    #[serde(default)]
    pub library_bible_assets: Vec<Value>,
    #[serde(default)]
    pub assets: Vec<Value>,
}

impl Default for StudioDoc {
    fn default() -> Self {
        Self {
            revision: 0,
            prompt_presets: Vec::new(),
            prompt_preset_samples: Vec::new(),
            library_bible_entries: Vec::new(),
            library_bible_assets: Vec::new(),
            assets: Vec::new(),
        }
    }
}

impl StudioDoc {
    pub fn collection_mut(&mut self, name: &str) -> Option<&mut Vec<Value>> {
        match name {
            "prompt_presets" => Some(&mut self.prompt_presets),
            "prompt_preset_samples" => Some(&mut self.prompt_preset_samples),
            "library_bible_entries" => Some(&mut self.library_bible_entries),
            "library_bible_assets" => Some(&mut self.library_bible_assets),
            "assets" => Some(&mut self.assets),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct McpConfig {
    pub enabled: bool,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self { enabled: false }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct StudioStat {
    pub revision: u64,
    pub mtime_ms: u64,
    pub inbox: u64,
}

pub fn studio_dir(local_root_path: &Path) -> PathBuf {
    local_root_path.join(STUDIO_OWNER)
}

pub fn studio_json(local_root_path: &Path) -> PathBuf {
    studio_dir(local_root_path).join("studio.json")
}

pub fn studio_media_dir(local_root_path: &Path) -> PathBuf {
    studio_dir(local_root_path).join("media")
}

fn lock_path(local_root_path: &Path) -> PathBuf {
    studio_dir(local_root_path).join("studio.json.lock")
}

pub fn mcp_json(local_root_path: &Path) -> PathBuf {
    studio_dir(local_root_path).join("mcp.json")
}

pub fn inbox_json(local_root_path: &Path) -> PathBuf {
    studio_dir(local_root_path).join("mcp-inbox.json")
}

pub fn heartbeat_path(local_root_path: &Path) -> PathBuf {
    studio_dir(local_root_path).join("app.heartbeat")
}

/// `<app data>/local`, creating it. The same directory `localstore` uses.
pub fn local_root_of(app: &AppHandle) -> Result<PathBuf, String> {
    local_root(app)
}

pub fn app_data_of(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// The data directory `qamba-mcp` uses when the app is not running.
///
/// Tauri's `app_data_dir()` is `<platform data root>/studio.qamba.desktop`.
/// `dirs::data_dir()` is that platform root, so a binary launched by Cursor
/// resolves the same folder the app does.
pub fn default_app_data_dir() -> Result<PathBuf, String> {
    Ok(dirs::data_dir()
        .ok_or_else(|| "could not find the application data directory".to_string())?
        .join("studio.qamba.desktop"))
}

pub fn now_iso() -> String {
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let (y, m, d, hh, mm, ss) = crate::aws_s3::civil_utc(secs);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{millis:03}Z")
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn parse_doc(text: &str) -> Result<StudioDoc, String> {
    if text.trim().is_empty() {
        return Ok(StudioDoc::default());
    }
    serde_json::from_str(text).map_err(|e| format!("studio.json is unreadable: {e}"))
}

/// Load without the lock. Callers that will write must use `mutate_studio`.
pub fn load_studio(local_root_path: &Path) -> Result<StudioDoc, String> {
    parse_doc(&read_optional(&studio_json(local_root_path))?)
}

pub fn studio_stat(local_root_path: &Path) -> Result<StudioStat, String> {
    let path = studio_json(local_root_path);
    let doc = load_studio(local_root_path)?;
    let mtime_ms = std::fs::metadata(&path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let inbox = std::fs::metadata(inbox_json(local_root_path))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(StudioStat { revision: doc.revision, mtime_ms, inbox })
}

/// Locked read-modify-write. `base` is the revision the caller loaded.
/// A newer file on disk is a conflict: the caller's bytes are not written.
pub fn save_studio(local_root_path: &Path, base: u64, mut doc: StudioDoc) -> Result<StudioDoc, String> {
    let _lock = FileLock::acquire(&lock_path(local_root_path))?;
    let disk = load_studio(local_root_path)?;
    if disk.revision > base {
        return Err(format!("revision-conflict {}", disk.revision));
    }
    doc.revision = base + 1;
    write_doc(local_root_path, &doc)?;
    Ok(doc)
}

pub fn mutate_studio<F>(local_root_path: &Path, f: F) -> Result<StudioDoc, String>
where
    F: FnOnce(&mut StudioDoc) -> Result<(), String>,
{
    let _lock = FileLock::acquire(&lock_path(local_root_path))?;
    let mut doc = load_studio(local_root_path)?;
    f(&mut doc)?;
    doc.revision = doc.revision.saturating_add(1);
    write_doc(local_root_path, &doc)?;
    Ok(doc)
}

fn write_doc(local_root_path: &Path, doc: &StudioDoc) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(doc).map_err(|e| e.to_string())?;
    atomic_write(&studio_json(local_root_path), &bytes)
}

pub fn read_mcp(local_root_path: &Path) -> Result<McpConfig, String> {
    let text = read_optional(&mcp_json(local_root_path))?;
    if text.trim().is_empty() {
        return Ok(McpConfig::default());
    }
    serde_json::from_str(&text).map_err(|e| format!("mcp.json is unreadable: {e}"))
}

pub fn write_mcp(local_root_path: &Path, cfg: &McpConfig) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(cfg).map_err(|e| e.to_string())?;
    atomic_write(&mcp_json(local_root_path), &bytes)
}

pub fn mcp_enabled(local_root_path: &Path) -> Result<bool, String> {
    Ok(read_mcp(local_root_path)?.enabled)
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct InboxFile {
    #[serde(default)]
    pub requests: Vec<InboxRequest>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InboxRequest {
    pub id: String,
    pub preset_id: String,
    pub created_at: String,
}

pub fn push_inbox(local_root_path: &Path, preset_id: &str) -> Result<InboxRequest, String> {
    let path = inbox_json(local_root_path);
    let _lock = FileLock::acquire(&studio_dir(local_root_path).join("mcp-inbox.json.lock"))?;
    let mut file: InboxFile = if path.exists() {
        serde_json::from_str(&read_optional(&path)?).unwrap_or_default()
    } else {
        InboxFile::default()
    };
    let req = InboxRequest {
        id: new_id(),
        preset_id: preset_id.to_string(),
        created_at: now_iso(),
    };
    file.requests.push(req.clone());
    atomic_write(&path, &serde_json::to_vec_pretty(&file).map_err(|e| e.to_string())?)?;
    Ok(req)
}

/// Take every pending composer request and leave the file empty.
pub fn take_inbox(local_root_path: &Path) -> Result<Vec<InboxRequest>, String> {
    let path = inbox_json(local_root_path);
    let _lock = FileLock::acquire(&studio_dir(local_root_path).join("mcp-inbox.json.lock"))?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let file: InboxFile = serde_json::from_str(&read_optional(&path)?).unwrap_or_default();
    atomic_write(&path, b"{\"requests\":[]}")?;
    Ok(file.requests)
}

pub fn write_heartbeat(local_root_path: &Path) -> Result<(), String> {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    atomic_write(&heartbeat_path(local_root_path), ms.to_string().as_bytes())
}

/// The app is open when it has written a heartbeat in the last few seconds.
pub fn app_is_open(local_root_path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(heartbeat_path(local_root_path)) else {
        return false;
    };
    let Ok(ms) = text.trim().parse::<u128>() else { return false };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    now.saturating_sub(ms) < 8_000
}

pub fn require_owner(id: &str) -> Result<(), String> {
    storage_owner(id).map(|_| ())
}

/// Where one media object lives, for an MCP result. No presigned URL.
pub fn media_location(app_data: &Path, owner: &str, key: &str) -> Result<Value, String> {
    let _ = storage_owner(owner)?;
    let _ = crate::localstore::safe_key(key)?;
    let local_path = app_data
        .join("local")
        .join(owner)
        .join("media")
        .join(key);
    let s3 = crate::aws_s3::active_at(app_data)?;
    if let Some(ready) = s3 {
        Ok(json!({
            "b2_key": key,
            "storage": "s3",
            "object_key": format!("{owner}/{key}"),
            "s3_uri": format!("s3://{}/{owner}/{key}", ready.bucket),
            "local_path": null,
        }))
    } else {
        Ok(json!({
            "b2_key": key,
            "storage": "local",
            "local_path": local_path.to_string_lossy(),
            "object_key": null,
        }))
    }
}

/* ── commands ───────────────────────────────────────────────────────────── */

#[tauri::command]
pub fn studio_store_load(app: AppHandle) -> Result<StudioDoc, String> {
    load_studio(&local_root_of(&app)?)
}

#[tauri::command]
pub fn studio_store_save(app: AppHandle, base_revision: u64, doc: StudioDoc) -> Result<StudioDoc, String> {
    save_studio(&local_root_of(&app)?, base_revision, doc)
}

#[tauri::command]
pub fn studio_store_stat(app: AppHandle) -> Result<StudioStat, String> {
    studio_stat(&local_root_of(&app)?)
}

#[tauri::command]
pub fn studio_mcp_get(app: AppHandle) -> Result<McpConfig, String> {
    read_mcp(&local_root_of(&app)?)
}

#[tauri::command]
pub fn studio_mcp_set(app: AppHandle, enabled: bool) -> Result<McpConfig, String> {
    let cfg = McpConfig { enabled };
    write_mcp(&local_root_of(&app)?, &cfg)?;
    Ok(cfg)
}

#[tauri::command]
pub fn studio_heartbeat(app: AppHandle) -> Result<(), String> {
    write_heartbeat(&local_root_of(&app)?)
}

#[tauri::command]
pub fn studio_inbox_take(app: AppHandle) -> Result<Vec<InboxRequest>, String> {
    take_inbox(&local_root_of(&app)?)
}

#[tauri::command]
pub fn qamba_mcp_path() -> String {
    match std::env::current_exe() {
        Ok(exe) => {
            let name = if cfg!(windows) { "qamba-mcp.exe" } else { "qamba-mcp" };
            exe.parent()
                .unwrap_or_else(|| Path::new("."))
                .join(name)
                .to_string_lossy()
                .into_owned()
        }
        Err(_) => "qamba-mcp".into(),
    }
}

/// Write studio media the same way a project file is written: the bytes land
/// in `local/_studio/media`, and when S3 is on they are published and the
/// local copy is removed.
#[tauri::command]
pub async fn studio_media_write(
    app: AppHandle,
    key: String,
    data: String,
    append: bool,
    done: Option<bool>,
) -> Result<u64, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tokio::io::AsyncWriteExt;

    let root = local_root_of(&app)?;
    let path = studio_media_dir(&root).join(crate::localstore::safe_key(&key)?);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }
    let bytes = STANDARD.decode(data.as_bytes()).map_err(|e| e.to_string())?;
    let mut f = tokio::fs::OpenOptions::new()
        .create(true)
        .append(append)
        .write(true)
        .truncate(!append)
        .open(&path)
        .await
        .map_err(|e| e.to_string())?;
    f.write_all(&bytes).await.map_err(|e| e.to_string())?;
    f.flush().await.map_err(|e| e.to_string())?;
    let len = f.metadata().await.map(|m| m.len()).unwrap_or(bytes.len() as u64);
    drop(f);
    if done.unwrap_or(false) && crate::aws_s3::active(&app)?.is_some() {
        crate::aws_s3::publish_file(&app, STUDIO_OWNER, &key, &path).await?;
        let _ = tokio::fs::remove_file(&path).await;
    }
    Ok(len)
}

#[tauri::command]
pub async fn studio_media_delete(app: AppHandle, keys: Vec<String>) -> Result<u64, String> {
    let root = local_root_of(&app)?;
    let s3 = crate::aws_s3::active(&app)?.is_some();
    let mut gone = 0u64;
    for key in keys {
        if s3 {
            crate::aws_s3::delete_key(&app, STUDIO_OWNER, &key).await?;
        }
        let path = studio_media_dir(&root).join(crate::localstore::safe_key(&key)?);
        if tokio::fs::remove_file(&path).await.is_ok() || s3 {
            gone += 1;
        }
    }
    Ok(gone)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn scratch() -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "qamba-studio-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn an_empty_studio_has_the_five_collections_and_revision_zero() {
        let doc = StudioDoc::default();
        let v = serde_json::to_value(&doc).unwrap();
        assert_eq!(v["revision"], 0);
        for key in STUDIO_COLLECTION_KEYS {
            assert!(v[key].as_array().unwrap().is_empty(), "{key}");
        }
    }

    #[test]
    fn a_save_is_atomic_and_bumps_revision() {
        let dir = scratch();
        let doc = save_studio(&dir, 0, StudioDoc::default()).unwrap();
        assert_eq!(doc.revision, 1);
        let text = std::fs::read_to_string(studio_json(&dir)).unwrap();
        let loaded: StudioDoc = serde_json::from_str(&text).unwrap();
        assert_eq!(loaded.revision, 1);
        assert!(!studio_dir(&dir).join("studio.json.tmp").exists());
        let again = save_studio(&dir, 1, loaded).unwrap();
        assert_eq!(again.revision, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stale_base_revision_does_not_overwrite_a_newer_file() {
        let dir = scratch();
        save_studio(&dir, 0, StudioDoc::default()).unwrap();
        let err = save_studio(&dir, 0, StudioDoc::default()).unwrap_err();
        assert!(err.contains("revision-conflict"), "{err}");
        assert_eq!(load_studio(&dir).unwrap().revision, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_writers_serialize_on_the_lock() {
        let dir = scratch();
        let dir = Arc::new(dir);
        std::thread::scope(|s| {
            for i in 0..8 {
                let dir = dir.clone();
                s.spawn(move || {
                    mutate_studio(&dir, |doc| {
                        doc.prompt_presets.push(json!({"id": format!("p{i}"), "name": "n"}));
                        Ok(())
                    })
                    .unwrap();
                });
            }
        });
        let doc = load_studio(&dir).unwrap();
        assert_eq!(doc.prompt_presets.len(), 8);
        assert_eq!(doc.revision, 8);
        let _ = std::fs::remove_dir_all(dir.as_ref());
    }

    #[test]
    fn mcp_is_off_until_a_file_says_otherwise() {
        let dir = scratch();
        assert!(!mcp_enabled(&dir).unwrap());
        write_mcp(&dir, &McpConfig { enabled: true }).unwrap();
        assert!(mcp_enabled(&dir).unwrap());
        write_mcp(&dir, &McpConfig { enabled: false }).unwrap();
        assert!(!mcp_enabled(&dir).unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_fresh_heartbeat_means_the_app_is_open() {
        let dir = scratch();
        assert!(!app_is_open(&dir));
        write_heartbeat(&dir).unwrap();
        assert!(app_is_open(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
