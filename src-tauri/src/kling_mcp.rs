//! The `kling-plugin` binary — Kling's MCP client, signed in with
//! `kling-plugin login`, not the developer API key.
//!
//! Login is browser OAuth onto https://kling.ai/mcp. The token stays in the
//! CLI's own file. Nothing here reads that file, and a generation is an
//! argv this module builds itself: the webview does not get to name the
//! command.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KlingMcpStatus {
    pub installed: bool,
    pub path: String,
    pub version: String,
    pub logged_in: bool,
    pub account: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KlingMcpRunIn {
    pub tool: String,
    pub model: String,
    pub prompt: String,
    #[serde(default)]
    pub duration: Option<u32>,
    #[serde(default)]
    pub aspect_ratio: Option<String>,
    #[serde(default)]
    pub resolution: Option<String>,
    #[serde(default)]
    pub img_resolution: Option<String>,
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub tail_image: Option<String>,
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub videos: Vec<String>,
    pub poll_secs: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KlingMcpRunOut {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub media_b64: Option<String>,
    pub media_type: Option<String>,
    pub result_url: Option<String>,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
}

fn bin_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = home_dir() {
        let bin = home.join(".kling/bin");
        out.push(bin.join("kling-plugin"));
        out.push(bin.join("kling"));
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            out.push(dir.join(if cfg!(windows) { "kling-plugin.exe" } else { "kling-plugin" }));
            out.push(dir.join(if cfg!(windows) { "kling.exe" } else { "kling" }));
        }
    }
    out
}

pub fn find_bin() -> Option<PathBuf> {
    bin_candidates().into_iter().find(|p| p.is_file())
}

fn run_capture(bin: &Path, args: &[String], timeout: Duration) -> (i32, String, String) {
    let mut child = match Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return (1, String::new(), e.to_string()),
    };
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let out_h = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(p) = stdout.as_mut() { let _ = p.read_to_string(&mut s); }
        s
    });
    let err_h = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(p) = stderr.as_mut() { let _ = p.read_to_string(&mut s); }
        s
    });
    let start = Instant::now();
    let code = loop {
        if let Some(status) = child.try_wait().ok().flatten() {
            break status.code().unwrap_or(1);
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            break 1;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let out = out_h.join().unwrap_or_default();
    let mut err = err_h.join().unwrap_or_default();
    if code == 1 && start.elapsed() > timeout && err.is_empty() {
        err = "kling-plugin timed out".into();
    }
    (code, out, err)
}

/// A user id from `who_am_i`. Absent means the command did not prove a login.
fn account_of(stdout: &str) -> Option<String> {
    let key = "\"userId\"";
    let idx = stdout.find(key)?;
    let rest = stdout[idx + key.len()..].trim_start().trim_start_matches(':').trim_start();
    if let Some(rest) = rest.strip_prefix('"') {
        let end = rest.find('"')?;
        let id = &rest[..end];
        if id.is_empty() { None } else { Some(id.to_string()) }
    } else {
        let id: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if id.is_empty() { None } else { Some(id) }
    }
}

fn model_ok(model: &str) -> bool {
    let mut chars = model.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    model.len() <= 80 && model.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

fn tool_ok(tool: &str) -> bool {
    matches!(tool, "text_to_video" | "image_to_video" | "omni_ref_video" | "text_to_image" | "image_to_image")
}

fn aspect_ok(v: &str) -> bool {
    matches!(v, "21:9" | "16:9" | "9:16" | "1:1" | "4:3" | "3:4" | "3:2" | "2:3" | "auto" | "adaptive")
}

fn flag(args: &mut Vec<String>, name: &str, value: &str) {
    args.push(name.to_string());
    args.push(value.to_string());
}

const MEDIA_CAP: u64 = 80 * 1024 * 1024;

fn media_ext(path: &Path) -> Option<&'static str> {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        _ => None,
    }
}

/// The file `--output` wrote. Refs are staged in a different directory.
fn output_file(dir: &Path) -> Option<(PathBuf, &'static str)> {
    let rd = fs::read_dir(dir).ok()?;
    let mut best: Option<(PathBuf, &'static str, std::time::SystemTime)> = None;
    for ent in rd.flatten() {
        let path = ent.path();
        let Some(mime) = media_ext(&path) else { continue };
        let modified = ent.metadata().ok().and_then(|m| m.modified().ok())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        if best.as_ref().map(|b| modified >= b.2).unwrap_or(true) {
            best = Some((path, mime, modified));
        }
    }
    best.map(|(p, m, _)| (p, m))
}

fn https_url(raw: &str) -> Result<(), String> {
    let url = tauri_plugin_http::reqwest::Url::parse(raw)
        .map_err(|e| format!("bad reference url: {e}"))?;
    if url.scheme() != "https" {
        return Err("a Kling reference has to be a file in this project or an https url".into());
    }
    let host = url.host_str().unwrap_or("");
    if host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost") {
        return Err("a Kling reference has to be a file in this project or an https url".into());
    }
    Ok(())
}

/// Loopback media becomes a file the CLI can upload. An https url is passed
/// through: the CLI fetches it, and a reference video should not be copied
/// through this process first.
fn stage_ref(app: &AppHandle, dir: &Path, raw: &str, name: &str) -> Result<String, String> {
    let url = tauri_plugin_http::reqwest::Url::parse(raw)
        .map_err(|e| format!("bad reference url: {e}"))?;
    if url.scheme() == "https" {
        https_url(raw)?;
        return Ok(raw.to_string());
    }
    let origin = crate::mediaserver::media_origin_parts(app)?;
    let Some((port, token)) = origin else {
        return Err("a Kling reference has to be a file in this project or an https url".into());
    };
    let host = url.host_str().unwrap_or("");
    let loopback = host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost");
    if !(loopback && url.port_or_known_default() == Some(port) && url.path().starts_with(&format!("/{token}/"))) {
        return Err("a Kling reference has to be a file in this project or an https url".into());
    }
    let src = crate::mediaserver::media_file(app, &token, url.path())
        .ok_or_else(|| "this reference is not a file on this machine".to_string())?;
    let meta = fs::metadata(&src).map_err(|_| "this reference is not a file on this machine".to_string())?;
    if !meta.is_file() || meta.len() > MEDIA_CAP {
        return Err("a reference is missing or over 80MB".into());
    }
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("bin");
    let dest = dir.join(format!("{name}.{ext}"));
    fs::copy(&src, &dest).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn kling_mcp_status() -> KlingMcpStatus {
    let Some(bin) = find_bin() else {
        return KlingMcpStatus {
            installed: false, path: String::new(), version: String::new(),
            logged_in: false, account: String::new(),
        };
    };
    let (vc, version_out, _) = run_capture(&bin, &["--version".into()], Duration::from_secs(15));
    let version = if vc == 0 {
        version_out.lines().next().unwrap_or("").trim().to_string()
    } else {
        String::new()
    };
    let (code, stdout, _) = run_capture(&bin, &["who_am_i".into()], Duration::from_secs(25));
    let account = if code == 0 { account_of(&stdout).unwrap_or_default() } else { String::new() };
    KlingMcpStatus {
        installed: true,
        path: bin.to_string_lossy().into_owned(),
        version,
        logged_in: !account.is_empty(),
        account,
    }
}

#[tauri::command]
pub async fn kling_mcp_login() -> Result<KlingMcpRunOut, String> {
    let bin = find_bin().ok_or_else(|| {
        "kling-plugin is not installed. Install it with: npm i -g @klingai/plugin-global".to_string()
    })?;
    let (code, stdout, stderr) = tokio::task::spawn_blocking(move || {
        run_capture(&bin, &["login".into()], Duration::from_secs(300))
    }).await.map_err(|e| e.to_string())?;
    Ok(KlingMcpRunOut {
        code, stdout, stderr,
        media_b64: None, media_type: None, result_url: None,
    })
}

#[tauri::command]
pub async fn kling_mcp_run(app: AppHandle, req: KlingMcpRunIn) -> Result<KlingMcpRunOut, String> {
    if !tool_ok(&req.tool) {
        return Err(format!("'{}' is not a Kling generation command", req.tool));
    }
    if !model_ok(&req.model) {
        return Err("that is not a Kling model name".into());
    }
    let prompt = req.prompt.trim().to_string();
    if prompt.is_empty() || prompt.len() > 20_000 {
        return Err("Kling needs a prompt".into());
    }
    if let Some(n) = req.duration {
        if !(3..=45).contains(&n) { return Err("that duration is outside what Kling publishes".into()); }
    }
    if let Some(a) = req.aspect_ratio.as_deref() {
        if !aspect_ok(a) { return Err("that aspect ratio is not one Kling publishes".into()); }
    }
    if let Some(r) = req.resolution.as_deref() {
        if !matches!(r, "480p" | "720p" | "1080p" | "4k") {
            return Err("that resolution is not one Kling publishes".into());
        }
    }
    if let Some(r) = req.img_resolution.as_deref() {
        if !matches!(r, "1k" | "2k" | "4k" | "8k") {
            return Err("that image size is not one Kling publishes".into());
        }
    }
    let poll = req.poll_secs.clamp(1, 900);
    let bin = find_bin().ok_or_else(|| {
        "kling-plugin is not installed. Install it with: npm i -g @klingai/plugin-global".to_string()
    })?;

    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let root = std::env::temp_dir().join(format!("qamba-kling-{stamp}"));
    let staged_dir = root.join("in");
    let out_dir = root.join("out");
    fs::create_dir_all(&staged_dir).map_err(|e| e.to_string())?;
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let stage = |raw: &str, name: &str| stage_ref(&app, &staged_dir, raw, name);
    let image = match req.image.as_deref().filter(|s| !s.is_empty()) {
        Some(u) => Some(stage(u, "first")?),
        None => None,
    };
    let tail = match req.tail_image.as_deref().filter(|s| !s.is_empty()) {
        Some(u) => Some(stage(u, "last")?),
        None => None,
    };
    let mut images = Vec::new();
    for (i, u) in req.images.iter().enumerate() {
        if !u.is_empty() { images.push(stage(u, &format!("image{i}"))?); }
    }
    let mut videos = Vec::new();
    for (i, u) in req.videos.iter().enumerate() {
        if !u.is_empty() { videos.push(stage(u, &format!("video{i}"))?); }
    }

    let mut args = vec![req.tool.clone()];
    flag(&mut args, "--model", &req.model);
    if let Some(n) = req.duration { flag(&mut args, "--duration", &n.to_string()); }
    if let Some(a) = req.aspect_ratio.as_deref() { flag(&mut args, "--aspectRatio", a); }
    if let Some(r) = req.resolution.as_deref() { flag(&mut args, "--resolution", r); }
    if let Some(r) = req.img_resolution.as_deref() { flag(&mut args, "--imgResolution", r); }
    if let Some(p) = image.as_deref() { flag(&mut args, "--image", p); }
    if let Some(p) = tail.as_deref() { flag(&mut args, "--tailImage", p); }
    for p in &images { flag(&mut args, "--image", p); }
    for p in &videos { flag(&mut args, "--video", p); }
    flag(&mut args, "--poll", &poll.to_string());
    flag(&mut args, "--output", &out_dir.to_string_lossy());
    args.push("--no-watermark".into());
    args.push("--".into());
    args.push(prompt);

    let timeout = Duration::from_secs(poll + 90);
    let (code, stdout, stderr) = tokio::task::spawn_blocking(move || run_capture(&bin, &args, timeout))
        .await.map_err(|e| e.to_string())?;

    let written = output_file(&out_dir);
    let (media_b64, media_type) = if let Some((path, mime)) = written {
        let bytes = fs::read(&path).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MEDIA_CAP {
            let _ = fs::remove_dir_all(&root);
            return Err("Kling's result is over 80MB".into());
        }
        (Some(base64::engine::general_purpose::STANDARD.encode(bytes)), Some(mime.to_string()))
    } else {
        (None, None)
    };
    let _ = fs::remove_dir_all(&root);
    Ok(KlingMcpRunOut {
        code, stdout, stderr, media_b64, media_type, result_url: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn who_am_i_names_the_account_and_nothing_else() {
        assert_eq!(account_of(r#"{"user":{"userId":10000001},"authMode":"oauth"}"#).as_deref(), Some("10000001"));
        assert_eq!(account_of(r#"{"user":{"userId":"abc"}}"#).as_deref(), Some("abc"));
        assert_eq!(account_of("not signed in"), None);
    }

    #[test]
    fn a_generation_command_is_the_allow_list() {
        assert!(tool_ok("text_to_video"));
        assert!(tool_ok("omni_ref_video"));
        assert!(!tool_ok("login"));
        assert!(!tool_ok("who_am_i"));
        assert!(model_ok("kling-video-v4_0"));
        assert!(!model_ok("-rf"));
        assert!(!model_ok(""));
    }
}
