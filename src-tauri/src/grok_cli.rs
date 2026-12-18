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
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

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

const REF_CAP: usize = 30 * 1024 * 1024;

enum RefKind {
    /// Someone else's host. Fetched below, and only over https.
    Https,
    /// This run's loopback media server. `path` is what `media_file` resolves.
    Local(String),
}

/// A reference is either an https URL we download, or a file this project
/// already has. The CLI's image tools take an absolute path (or a data URL);
/// they do not fetch a URL themselves. A picture in the project is served as
/// `http://127.0.0.1`, so refusing every non-https URL drops it before grok
/// starts. Any other host, including another loopback port, stays refused:
/// this function must not become a fetch of whatever is listening locally.
///
/// When this machine's assets live in the user's bucket, a project file is
/// named `s3://<bucket>/<project>/<key>` instead of being copied into the
/// temp folder. The CLI is assumed to be able to read that bucket. An https
/// reference that is not ours is still downloaded: it is not in the bucket.
fn classify_ref(raw: &str, origin: Option<(u16, &str)>) -> Result<RefKind, String> {
    let url = tauri_plugin_http::reqwest::Url::parse(raw)
        .map_err(|e| format!("bad reference url: {e}"))?;
    if url.scheme() == "https" {
        return Ok(RefKind::Https);
    }
    let Some((port, token)) = origin else {
        return Err("a Grok CLI reference has to be a file in this project or an https url".into());
    };
    let host = url.host_str().unwrap_or("");
    let loopback = host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost");
    if loopback && url.port_or_known_default() == Some(port) {
        let path = url.path();
        let prefix = format!("/{token}/");
        if path.starts_with(&prefix) {
            return Ok(RefKind::Local(path.to_string()));
        }
        // Right server, wrong token. Do not fall through to a download.
        return Err("this reference is not a file on this machine".into());
    }
    Err("a Grok CLI reference has to be a file in this project or an https url".into())
}

/// The name we write under the temp dir. The caller always says `.png`; the
/// file on disk may be a jpeg, and the CLI tool trusts the extension.
fn staged_name(requested: &str, src: &Path) -> String {
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "mp4" | "webm") {
        return requested.to_string();
    }
    let stem = Path::new(requested).file_stem().and_then(|s| s.to_str()).filter(|s| !s.is_empty()).unwrap_or("ref");
    format!("{stem}.{ext}")
}

fn stage_local(dir: &Path, src: &Path, requested: &str) -> Result<String, String> {
    let meta = fs::metadata(src).map_err(|_| "this reference is not a file on this machine".to_string())?;
    if !meta.is_file() {
        return Err("this reference is not a file on this machine".into());
    }
    if meta.len() > REF_CAP as u64 {
        return Err("a reference is over 30MB".into());
    }
    let dest = dir.join(staged_name(requested, src));
    fs::copy(src, &dest).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}

/// `(source url, absolute path)` in the caller's order. The prompt still
/// names the url, because the caller wrote it before this directory existed.
async fn download_into(app: &AppHandle, dir: &Path, files: &[GrokDownload]) -> Result<Vec<(String, String)>, String> {
    let origin = crate::mediaserver::media_origin_parts(app)?;
    let mut client = None;
    let mut staged = Vec::new();
    for (i, f) in files.iter().enumerate() {
        let view = origin.as_ref().map(|(port, token)| (*port, token.as_str()));
        let name = safe_name(&f.name);
        let name = if name.is_empty() { format!("ref{i}") } else { name };
        let path = match classify_ref(&f.url, view)? {
            RefKind::Local(path) => {
                let token = origin.as_ref().map(|(_, t)| t.as_str()).unwrap_or("");
                // The bucket wins over a copy still sitting in the project
                // folder. The prompt then names the object, and the CLI reads
                // it itself. A file that has not been uploaded yet is the
                // same name it will have once it is.
                if let Some(bucket) = s3_bucket(app)? {
                    project_s3_uri(&bucket, token, &path)?
                } else {
                    let src = crate::mediaserver::media_file(app, token, &path)
                        .ok_or_else(|| "this reference is not a file on this machine".to_string())?;
                    stage_local(dir, &src, &name)?
                }
            }
            RefKind::Https => {
                if client.is_none() {
                    client = Some(tauri_plugin_http::reqwest::Client::builder()
                        .timeout(Duration::from_secs(60))
                        .build()
                        .map_err(|e| e.to_string())?);
                }
                let http = client.as_ref().unwrap();
                let url = tauri_plugin_http::reqwest::Url::parse(&f.url).map_err(|e| format!("bad reference url: {e}"))?;
                let dest = dir.join(&name);
                let bytes = http.get(url).send().await.map_err(|e| format!("could not fetch a reference: {e}"))?
                    .error_for_status().map_err(|e| format!("reference download failed: {e}"))?
                    .bytes().await.map_err(|e| e.to_string())?;
                if bytes.len() > REF_CAP {
                    return Err("a reference is over 30MB".into());
                }
                fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
                dest.to_string_lossy().into_owned()
            }
        };
        staged.push((f.url.clone(), path));
    }
    Ok(staged)
}

fn s3_bucket(app: &AppHandle) -> Result<Option<String>, String> {
    Ok(crate::aws_s3::active(app)?.map(|r| r.bucket))
}

/// `s3://bucket/<project>/<key>` for a media-server path, or an error when
/// the path is not one of ours. The bucket name is this machine's setting.
fn project_s3_uri(bucket: &str, token: &str, media_path: &str) -> Result<String, String> {
    let (project, key) = crate::mediaserver::media_object(token, media_path)
        .ok_or_else(|| "this reference is not a file in this project".to_string())?;
    crate::aws_s3::object_uri(bucket, &project, &key)
}

/// The tool argument has to be the path we staged, or the `s3://` object
/// when the bucket is on. Replace each source url the prompt named. A url
/// the prompt never mentioned is listed afterwards, longest first so one
/// url is not a prefix of another.
fn prompt_with_files(prompt: &str, staged: &[(String, String)]) -> String {
    let mut order: Vec<usize> = (0..staged.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(staged[i].0.len()));
    let mut out = prompt.to_string();
    let mut missing = Vec::new();
    for i in order {
        let (url, path) = &staged[i];
        if url.is_empty() || !out.contains(url.as_str()) {
            missing.push(path.clone());
            continue;
        }
        out = out.replace(url, path);
    }
    if !missing.is_empty() {
        let (remote, local): (Vec<_>, Vec<_>) = missing.into_iter().partition(|p| p.starts_with("s3://"));
        if !local.is_empty() {
            out.push_str("\n\nLocal files:\n");
            for p in &local {
                out.push_str(p);
                out.push('\n');
            }
        }
        if !remote.is_empty() {
            out.push_str("\n\nS3 objects:\n");
            for p in &remote {
                out.push_str(p);
                out.push('\n');
            }
        }
    }
    out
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
pub async fn grok_cli_run(app: AppHandle, req: GrokRunIn) -> Result<GrokRunOut, String> {
    let bin = find_bin().ok_or_else(|| "grok is not installed — install the Grok CLI and run `grok login`".to_string())?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("qamba-grok-{stamp}"));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let saved = match download_into(&app, &dir, &req.downloads).await {
        Ok(s) => s,
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            return Err(e);
        }
    };
    // image_edit / reference_to_video take an absolute path. The prompt was
    // written with the source url, so swap in the file we just staged.
    let prompt = prompt_with_files(&req.prompt, &saved);
    let prompt_path = dir.join("prompt.txt");
    fs::write(&prompt_path, prompt).map_err(|e| e.to_string())?;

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
    fn a_project_file_is_local_and_anything_else_is_https_or_refused() {
        let origin = Some((53411u16, "9f2c-token"));
        let view = origin.as_ref().map(|(p, t)| (*p, *t));
        let local = "http://127.0.0.1:53411/9f2c-token/11111111-1111-1111-1111-111111111111/images/a.png";
        match classify_ref(local, view).unwrap() {
            RefKind::Local(p) => assert_eq!(p, "/9f2c-token/11111111-1111-1111-1111-111111111111/images/a.png"),
            RefKind::Https => panic!("a project file is not a download"),
        }
        let queried = "http://localhost:53411/9f2c-token/11111111-1111-1111-1111-111111111111/images/a.png?qambacors=1";
        match classify_ref(queried, view).unwrap() {
            RefKind::Local(p) => assert!(!p.contains('?'), "{p}"),
            RefKind::Https => panic!("localhost is this machine"),
        }
        assert!(matches!(classify_ref("https://cdn.example/a.png", view).unwrap(), RefKind::Https));
        assert!(matches!(classify_ref("https://cdn.example/a.png", None).unwrap(), RefKind::Https));
        // Another port on this machine is not our media server, and must not
        // be fetched. A wrong token on our port is a refusal, not a download.
        assert!(classify_ref("http://127.0.0.1:1/9f2c-token/p/a.png", view).is_err());
        assert!(classify_ref("http://127.0.0.1:53411/other/p/a.png", view).is_err());
        assert!(classify_ref("http://example.com/a.png", view).is_err());
        assert!(classify_ref("file:///tmp/a.png", view).is_err());
        assert!(classify_ref(local, None).is_err());
    }

    #[test]
    fn a_project_file_is_named_in_the_bucket_when_one_is_set() {
        let token = "9f2c-token";
        let url = "http://127.0.0.1:53411/9f2c-token/11111111-1111-1111-1111-111111111111/images/a.png";
        let path = match classify_ref(url, Some((53411, token))).unwrap() {
            RefKind::Local(p) => p,
            RefKind::Https => panic!("a project file is not a download"),
        };
        let uri = project_s3_uri("qamba-studio-123456789012", token, &path).unwrap();
        assert_eq!(
            uri,
            "s3://qamba-studio-123456789012/11111111-1111-1111-1111-111111111111/images/a.png",
        );
        let out = prompt_with_files(&format!("image files: {url}"), &[(url.into(), uri.clone())]);
        assert!(out.contains(&format!("image files: {uri}")), "{out}");
        assert!(!out.contains("127.0.0.1"), "{out}");
        assert!(project_s3_uri("qamba-studio-1", token, "/9f2c-token/11111111-1111-1111-1111-111111111111/../x.png").is_err());
    }

    #[test]
    fn the_prompt_names_the_staged_path() {
        let prompt = "first_frame: http://127.0.0.1:9/t/p/a.png\nimages: https://cdn.example/b.png";
        let out = prompt_with_files(prompt, &[
            ("http://127.0.0.1:9/t/p/a.png".into(), "/tmp/start.jpg".into()),
            ("https://cdn.example/b.png".into(), "/tmp/ref0.png".into()),
        ]);
        assert!(out.contains("first_frame: /tmp/start.jpg"), "{out}");
        assert!(out.contains("images: /tmp/ref0.png"), "{out}");
        assert!(!out.contains("127.0.0.1"), "{out}");
    }

    #[test]
    fn a_path_the_prompt_never_named_is_still_listed() {
        let out = prompt_with_files("just a prompt", &[
            ("http://x/a.png".into(), "/tmp/ref0.png".into()),
        ]);
        assert!(out.contains("Local files:\n/tmp/ref0.png\n"), "{out}");
    }

    #[test]
    fn a_longer_url_is_replaced_before_its_prefix() {
        let prompt = "images: https://cdn.example/a.png, https://cdn.example/a.png.extra";
        let out = prompt_with_files(prompt, &[
            ("https://cdn.example/a.png".into(), "/tmp/short.png".into()),
            ("https://cdn.example/a.png.extra".into(), "/tmp/long.png".into()),
        ]);
        assert!(out.contains("/tmp/long.png"), "{out}");
        assert!(out.contains("/tmp/short.png"), "{out}");
        assert!(!out.contains("cdn.example"), "{out}");
    }

    #[test]
    fn the_staged_name_keeps_the_file_extension() {
        assert_eq!(staged_name("start.png", Path::new("/media/a.JPG")), "start.jpg");
        assert_eq!(staged_name("ref0.png", Path::new("/media/a.png")), "ref0.png");
        assert_eq!(staged_name("ref0.png", Path::new("/media/a")), "ref0.png");
    }

    #[test]
    fn a_tool_result_path_is_taken_and_a_note_is_not() {
        let line = r#"{"type":"tool_call","tool_call":{"function":{"name":"image_gen","result":{"success":{"path":"/Users/me/.grok/sessions/x/images/1.jpg"}}}}}"#;
        assert_eq!(first_media_path(line).as_deref(), Some("/Users/me/.grok/sessions/x/images/1.jpg"));
        assert!(first_media_path(r#"{"path":"/etc/passwd"}"#).is_none());
    }
}
