//! The `grok` binary on this machine — the CLI the user signed into with
//! `grok login`, not an HTTP call that carries an API key.
//!
//! Chat, image and video are all `grok -p`. The prompt is written to a file
//! and passed with `--prompt-file`, because a director history does not fit
//! in an argv. The working directory is a fresh temp folder, so a headless
//! run cannot treat the studio project as its workspace.
//!
//! A media tool result names a path under `~/.grok/sessions`. That path is
//! read back only when it sits inside that sessions directory or the temp
//! folder, and only when the extension is a picture or a clip. The model
//! does not get to name an arbitrary file.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokCliStatus {
    pub installed: bool,
    pub path: String,
    pub version: String,
    pub logged_in: bool,
    pub account: String,
    pub default_model: String,
    pub models: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokDownload {
    pub url: String,
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokRunIn {
    pub kind: String,
    pub prompt: String,
    pub model: String,
    pub tools: String,
    pub json_schema: String,
    pub timeout_secs: u64,
    pub downloads: Vec<GrokDownload>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokRunOut {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub media_b64: Option<String>,
    pub media_type: Option<String>,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
}

fn bin_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = home_dir() {
        out.push(home.join(".local/bin/grok"));
        out.push(home.join(".grok/bin/grok"));
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            out.push(dir.join(if cfg!(windows) { "grok.exe" } else { "grok" }));
        }
    }
    out
}

pub fn find_bin() -> Option<PathBuf> {
    bin_candidates().into_iter().find(|p| p.is_file())
}

fn grok_home() -> PathBuf {
    if let Some(h) = std::env::var_os("GROK_HOME") {
        return PathBuf::from(h);
    }
    home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".grok")
}

fn run_capture(bin: &Path, args: &[&str], timeout: Duration) -> (i32, String, String) {
    use std::io::Read;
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
    // Read while the process runs. Waiting first fills the pipe and the
    // process blocks forever on the next write.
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
        err = "grok timed out".into();
    }
    (code, out, err)
}

fn parse_models(text: &str) -> (bool, String, String, Vec<String>) {
    let logged_in = text.to_lowercase().contains("you are logged in");
    let account = text.lines().find_map(|l| {
        let lower = l.to_lowercase();
        let idx = lower.find("logged in with ")?;
        let rest = l[idx + "logged in with ".len()..].trim().trim_end_matches('.');
        let word = rest.split_whitespace().next().unwrap_or("");
        if word.is_empty() { None } else { Some(word.to_string()) }
    }).unwrap_or_default();
    let mut default_model = String::new();
    let mut models = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.to_lowercase().strip_prefix("default model:") {
            // Use the original line's tail so the id keeps its case.
            let raw = t.split_once(':').map(|(_, r)| r.trim()).unwrap_or(rest.trim());
            default_model = raw.to_string();
        }
        let name = t.trim_start_matches(['*', '+', '-']).trim();
        if t.starts_with(['*', '+', '-']) && !name.is_empty() && !name.starts_with('(') {
            let id = name.split_whitespace().next().unwrap_or(name);
            if !id.is_empty() { models.push(id.to_string()); }
        }
    }
    if default_model.is_empty() {
        if let Some(first) = models.first() { default_model = first.clone(); }
    }
    (logged_in, account, default_model, models)
}

#[tauri::command]
pub fn grok_cli_status() -> GrokCliStatus {
    let Some(bin) = find_bin() else {
        return GrokCliStatus {
            installed: false, path: String::new(), version: String::new(),
            logged_in: false, account: String::new(), default_model: String::new(),
            models: Vec::new(),
        };
    };
    let (vc, version_out, _) = run_capture(&bin, &["version"], Duration::from_secs(15));
    let version = if vc == 0 { version_out.lines().next().unwrap_or("").trim().to_string() } else { String::new() };
    let (mc, models_out, models_err) = run_capture(&bin, &["models"], Duration::from_secs(20));
    let text = if mc == 0 { models_out } else { models_err };
    let (logged_in, account, default_model, models) = parse_models(&text);
    GrokCliStatus {
        installed: true,
        path: bin.to_string_lossy().into_owned(),
        version,
        logged_in,
        account,
        default_model,
        models,
    }
}

fn safe_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|c| {
        if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }
    }).collect();
    if cleaned.is_empty() || cleaned.starts_with('.') { format!("ref{cleaned}") } else { cleaned }
}

async fn download_into(dir: &Path, files: &[GrokDownload]) -> Result<Vec<String>, String> {
    let client = tauri_plugin_http::reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let mut paths = Vec::new();
    for (i, f) in files.iter().enumerate() {
        let url = tauri_plugin_http::reqwest::Url::parse(&f.url).map_err(|e| format!("bad reference url: {e}"))?;
        if url.scheme() != "https" {
            return Err("a Grok CLI reference has to be an https url".into());
        }
        let name = safe_name(&f.name);
        let name = if name.is_empty() { format!("ref{i}") } else { name };
        let dest = dir.join(&name);
        let bytes = client.get(url).send().await.map_err(|e| format!("could not fetch a reference: {e}"))?
            .error_for_status().map_err(|e| format!("reference download failed: {e}"))?
            .bytes().await.map_err(|e| e.to_string())?;
        if bytes.len() > 30 * 1024 * 1024 {
            return Err("a reference is over 30MB".into());
        }
        fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
        paths.push(dest.to_string_lossy().into_owned());
    }
    Ok(paths)
}

/// Paths a media tool result is allowed to name.
pub fn media_path_ok(path: &Path, temp: &Path, grok_sessions: &Path) -> bool {
    let Ok(canon) = path.canonicalize() else { return false };
    if !canon.is_file() { return false; }
    let ext = canon.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "mp4" | "webm") { return false; }
    let under = |root: &Path| canon.starts_with(root);
    under(temp) || under(grok_sessions)
}

fn first_media_path(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        if !line.contains("\"path\"") { continue; }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        if let Some(path) = find_path(&v) { return Some(path); }
    }
    None
}

fn find_path(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::Object(map) => {
            if let Some(p) = map.get("path").and_then(|p| p.as_str()) {
                if p.starts_with('/') && has_media_ext(p) { return Some(p.to_string()); }
            }
            for child in map.values() {
                if let Some(p) = find_path(child) { return Some(p); }
            }
            None
        }
        serde_json::Value::Array(xs) => xs.iter().find_map(find_path),
        _ => None,
    }
}

fn has_media_ext(path: &str) -> bool {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "mp4" | "webm")
}

fn mime_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "image/jpeg",
    }
}

#[tauri::command]
pub async fn grok_cli_run(req: GrokRunIn) -> Result<GrokRunOut, String> {
    let bin = find_bin().ok_or_else(|| "grok is not installed — install the Grok CLI and run `grok login`".to_string())?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("qamba-grok-{stamp}"));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let prompt_path = dir.join("prompt.txt");
    {
        let mut f = fs::File::create(&prompt_path).map_err(|e| e.to_string())?;
        f.write_all(req.prompt.as_bytes()).map_err(|e| e.to_string())?;
    }
    let saved = download_into(&dir, &req.downloads).await?;
    // The prompt names the files by the paths we just wrote, appended so the
    // caller does not have to know the temp directory.
    if !saved.is_empty() {
        let mut extra = String::from("\n\nLocal files:\n");
        for p in &saved { extra.push_str(p); extra.push('\n'); }
        let mut f = fs::OpenOptions::new().append(true).open(&prompt_path).map_err(|e| e.to_string())?;
        f.write_all(extra.as_bytes()).map_err(|e| e.to_string())?;
    }

    let kind = req.kind.as_str();
    let format = if kind == "chat" { "json" } else { "stream-json" };
    let mut args: Vec<String> = vec![
        "--no-auto-update".into(),
        "--no-memory".into(),
        "--disable-web-search".into(),
        "--output-format".into(), format.into(),
        "--cwd".into(), dir.to_string_lossy().into_owned(),
        "--prompt-file".into(), prompt_path.to_string_lossy().into_owned(),
    ];
    if !req.model.is_empty() {
        args.push("--model".into());
        args.push(req.model);
    }
    if kind == "chat" {
        args.push("--permission-mode".into());
        args.push("dontAsk".into());
        args.push("--max-turns".into());
        args.push("1".into());
        args.push("--verbatim".into());
        if !req.json_schema.is_empty() {
            args.push("--json-schema".into());
            args.push(req.json_schema);
        }
        args.push("--disallowed-tools".into());
        args.push("run_terminal_cmd,write,search_replace,image_gen,image_edit,reference_to_video,web_search,web_fetch,task".into());
    } else {
        args.push("--always-approve".into());
        args.push("--max-turns".into());
        args.push(if kind == "video" { "6" } else { "3" }.into());
        args.push("--verbatim".into());
        if !req.tools.is_empty() {
            args.push("--tools".into());
            args.push(req.tools);
        }
    }

    let timeout = Duration::from_secs(req.timeout_secs.clamp(15, 1200));
    let bin2 = bin.clone();
    let (code, stdout, stderr) = tokio::task::spawn_blocking(move || {
        let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        run_capture(&bin2, &refs, timeout)
    })
        .await
        .map_err(|e| e.to_string())?;

    let mut media_b64 = None;
    let mut media_type = None;
    if kind != "chat" {
        if let Some(path) = first_media_path(&stdout) {
            let sessions = grok_home().join("sessions");
            let p = PathBuf::from(&path);
            if media_path_ok(&p, &dir, &sessions) {
                let bytes = fs::read(&p).map_err(|e| e.to_string())?;
                if bytes.len() > 80 * 1024 * 1024 {
                    return Err("the Grok CLI result is over 80MB".into());
                }
                media_b64 = Some(base64::engine::general_purpose::STANDARD.encode(&bytes));
                media_type = Some(mime_of(&p).to_string());
            }
        }
    }
    let _ = fs::remove_dir_all(&dir);
    Ok(GrokRunOut { code, stdout, stderr, media_b64, media_type })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn models_output_says_who_is_signed_in_and_which_models() {
        let text = "You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6\n";
        let (logged, account, def, models) = parse_models(text);
        assert!(logged);
        assert_eq!(account, "grok.com");
        assert_eq!(def, "grok-4.7");
        assert_eq!(models, vec!["grok-4.7".to_string(), "grok-4.6".to_string()]);
    }

    #[test]
    fn a_tool_result_path_is_taken_and_a_note_is_not() {
        let line = r#"{"type":"tool_call","tool_call":{"function":{"name":"image_gen","result":{"success":{"path":"/Users/me/.grok/sessions/x/images/1.jpg"}}}}}"#;
        assert_eq!(first_media_path(line).as_deref(), Some("/Users/me/.grok/sessions/x/images/1.jpg"));
        assert!(first_media_path(r#"{"path":"/etc/passwd"}"#).is_none());
    }
}
