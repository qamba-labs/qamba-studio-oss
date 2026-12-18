//! The user's own S3 bucket, reached with a profile from `~/.aws/credentials`.
//!
//! THE CREDENTIAL NEVER ENTERS THE WEBVIEW. The page names a profile. This
//! file reads the key pair, signs the request, and drops the bytes. That is
//! the same rule the keychain path has: a secret used in Rust is not a secret
//! handed to JavaScript.
//!
//! THE KEY ON A ROW DOES NOT CHANGE. `b2_key` stays `images/<id>.png`. The
//! object in the bucket is `<project-id>/<b2_key>`. Rewriting the row to an
//! `s3://` URL would make `safe_key` refuse it and the pipeline unable to
//! open it. Playback still goes through the loopback media server, which
//! reads the bucket, so a `<video>` never has to speak S3 or survive CORS.
//!
//! ONCE THIS IS ON, A RENDER IS NOT KEPT IN THE PROJECT FOLDER. `b2_put` in
//! the pipeline and `local_media_write` here upload and then remove the local
//! file. A copy that is still on disk (a sync that stopped halfway, a file
//! written before the switch) is preferred on read, so the half-moved state
//! still plays.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_http::reqwest::{self, redirect::Policy};

use crate::localstore::{self, safe_key};

type HmacSha256 = Hmac<Sha256>;

const EMPTY_SHA: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const PART: usize = 8 * 1024 * 1024;

static SYNCING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug)]
struct Creds {
    access_key: String,
    secret_key: String,
    session_token: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Ready {
    pub profile: String,
    pub bucket: String,
    pub region: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    mode: String,
    #[serde(default)]
    profile: String,
    #[serde(default)]
    bucket: String,
    #[serde(default)]
    region: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageView {
    pub mode: String,
    pub profile: String,
    pub bucket: String,
    pub region: String,
    pub local_files: u64,
    pub local_bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwsProfile {
    pub name: String,
    pub region: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoragePreview {
    pub region: String,
    pub account: Option<String>,
    pub bucket: String,
    pub exists: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub direction: String,
    pub phase: String,
    pub done: u64,
    pub total: u64,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub current: String,
    pub error: Option<String>,
}

pub struct Opened {
    pub status: u16,
    pub content_type: String,
    pub content_length: Option<u64>,
    pub content_range: Option<String>,
    pub response: reqwest::Response,
}

fn http() -> reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        // No redirect and no transparent gzip. A redirect would be fetched
        // with a signature for the first host, and gzip would change the
        // length a Range response promised the player.
        reqwest::Client::builder()
            .redirect(Policy::none())
            .timeout(std::time::Duration::from_secs(30 * 60))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
    .clone()
}

fn now_unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// UTC calendar fields for a unix second. SigV4's date is this and nothing
/// else, and a wrong day is a signature AWS will not explain usefully.
pub(crate) fn civil_utc(unix: i64) -> (i32, u32, u32, u32, u32, u32) {
    let days = unix.div_euclid(86400);
    let tod = unix.rem_euclid(86400) as u32;
    let hour = tod / 3600;
    let min = (tod % 3600) / 60;
    let sec = tod % 60;
    // Howard Hinnant's `civil_from_days`.
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    (y as i32, m as u32, d as u32, hour, min, sec)
}

fn amz_dates(unix: i64) -> (String, String) {
    let (y, m, d, hh, mm, ss) = civil_utc(unix);
    let stamp = format!("{y:04}{m:02}{d:02}");
    (format!("{stamp}T{hh:02}{mm:02}{ss:02}Z"), stamp)
}

fn sha256_hex(data: &[u8]) -> String {
    hex_encode(&Sha256::digest(data))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0xf) as usize] as char);
    }
    s
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn aws_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn canonical_uri(object_key: &str) -> String {
    if object_key.is_empty() {
        return "/".into();
    }
    let mut out = String::new();
    for part in object_key.split('/') {
        out.push('/');
        out.push_str(&aws_encode(part));
    }
    out
}

fn canonical_query(pairs: &[(String, String)]) -> String {
    let mut items: Vec<(String, String)> =
        pairs.iter().map(|(k, v)| (aws_encode(k), aws_encode(v))).collect();
    items.sort();
    items.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

fn authorization(
    method: &str,
    uri: &str,
    query: &str,
    headers: &[(String, String)],
    payload_hash: &str,
    region: &str,
    service: &str,
    creds: &Creds,
    amz_date: &str,
    date_stamp: &str,
) -> String {
    let mut hs: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .filter(|(k, _)| k != "authorization")
        .collect();
    hs.sort_by(|a, b| a.0.cmp(&b.0));
    hs.dedup_by(|a, b| a.0 == b.0);
    let canon_headers = hs.iter().map(|(k, v)| format!("{k}:{v}\n")).collect::<String>();
    let signed = hs.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(";");
    let canonical = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        uri,
        query,
        canon_headers,
        signed,
        payload_hash
    );
    let scope = format!("{date_stamp}/{region}/{service}/aws4_request");
    let to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical.as_bytes())
    );
    let key = signing_key(&creds.secret_key, date_stamp, region, service);
    let sig = hex_encode(&hmac_sha256(&key, to_sign.as_bytes()));
    format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed}, Signature={sig}",
        creds.access_key
    )
}

fn signing_key(secret: &str, date: &str, region: &str, service: &str) -> Vec<u8> {
    let k = hmac_sha256(format!("AWS4{secret}").as_bytes(), date.as_bytes());
    let k = hmac_sha256(&k, region.as_bytes());
    let k = hmac_sha256(&k, service.as_bytes());
    hmac_sha256(&k, b"aws4_request")
}

fn host_for(bucket: &str, region: &str) -> String {
    if region == "us-east-1" {
        format!("{bucket}.s3.amazonaws.com")
    } else {
        format!("{bucket}.s3.{region}.amazonaws.com")
    }
}

async fn send(
    method: &str,
    host: &str,
    uri: &str,
    query: &[(String, String)],
    region: &str,
    service: &str,
    creds: &Creds,
    extra: Vec<(String, String)>,
    body: Option<Vec<u8>>,
) -> Result<reqwest::Response, String> {
    let payload = body.as_deref().unwrap_or(b"");
    let hash = sha256_hex(payload);
    let (amz, stamp) = amz_dates(now_unix());
    let mut headers = extra;
    headers.push(("host".into(), host.to_string()));
    headers.push(("x-amz-date".into(), amz.clone()));
    headers.push(("x-amz-content-sha256".into(), hash.clone()));
    headers.push(("accept-encoding".into(), "identity".into()));
    if let Some(t) = &creds.session_token {
        if !t.is_empty() {
            headers.push(("x-amz-security-token".into(), t.clone()));
        }
    }
    let qs = canonical_query(query);
    let auth = authorization(
        method, uri, &qs, &headers, &hash, region, service, creds, &amz, &stamp,
    );
    headers.push(("authorization".into(), auth));
    let url = if qs.is_empty() {
        format!("https://{host}{uri}")
    } else {
        format!("https://{host}{uri}?{qs}")
    };
    let m = method.to_ascii_uppercase();
    let mut req = http().request(
        m.parse().map_err(|_| format!("bad method {method}"))?,
        &url,
    );
    for (k, v) in &headers {
        if k == "host" {
            continue; // reqwest sets Host from the URL; signing used the same value
        }
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(b) = body {
        req = req.body(b);
    }
    req.send().await.map_err(|e| format!("could not reach S3: {e}"))
}

fn xml_all<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(i) = rest.find(&open) {
        let start = i + open.len();
        let Some(j) = rest[start..].find(&close) else { break };
        out.push(&rest[start..start + j]);
        rest = &rest[start + j + close.len()..];
    }
    out
}

fn xml_first<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    xml_all(xml, tag).into_iter().next()
}

fn xml_unescape(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

async fn error_of(res: reqwest::Response) -> String {
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    let cut = text.chars().take(400).collect::<String>();
    let code = xml_first(&cut, "Code").unwrap_or("");
    let msg = xml_first(&cut, "Message").unwrap_or("");
    let line = format!("{status} {code} {msg}").split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() { status.to_string() } else { line }
}

/// `<owner>/<b2_key>`. `owner` is a project uuid or the reserved `_studio`
/// prefix. Anything else is refused, so a crafted id cannot name a key.
pub(crate) fn object_key(project: &str, key: &str) -> Result<String, String> {
    let owner = crate::localstore::storage_owner(project)?;
    let _ = safe_key(key)?;
    Ok(format!("{owner}/{key}"))
}

/// `s3://bucket/<project>/<key>`. The key is the row's own `b2_key`.
pub(crate) fn object_uri(bucket: &str, project: &str, key: &str) -> Result<String, String> {
    Ok(format!("s3://{bucket}/{}", object_key(project, key)?))
}

fn mime_of(key: &str) -> String {
    let ext = key.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "json" => "application/json",
        "txt" | "md" => "text/plain",
        _ => "application/octet-stream",
    }
    .to_string()
}

/* ── ini + settings ─────────────────────────────────────────────────────── */

fn parse_ini(text: &str) -> BTreeMap<String, BTreeMap<String, String>> {
    let mut out: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut cur = String::new();
    for raw in text.split('\n') {
        let line = raw.trim().trim_start_matches('\u{feff}');
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            cur = line[1..line.len() - 1].trim().to_string();
            out.entry(cur.clone()).or_default();
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        if cur.is_empty() {
            continue;
        }
        // Quotes are decoration. A matched pair is how the file quotes a
        // value, and a single leftover quote is what a copy from a JSON
        // string leaves on the key. Either one makes AWS say the key does
        // not exist, which is a 403 rather than a signature error.
        let val = v.trim().trim_matches(['"', '\'']).trim().to_string();
        if val.contains(['\n', '\r']) {
            continue;
        }
        out.entry(cur.clone()).or_default().insert(k.trim().to_ascii_lowercase(), val);
    }
    out
}

fn region_of(
    config: &BTreeMap<String, BTreeMap<String, String>>,
    creds: &BTreeMap<String, BTreeMap<String, String>>,
    profile: &str,
) -> String {
    let names = if profile == "default" {
        vec!["default".to_string()]
    } else {
        vec![format!("profile {profile}"), profile.to_string()]
    };
    for n in &names {
        if let Some(r) = config.get(n).and_then(|s| s.get("region")) {
            if !r.is_empty() {
                return r.clone();
            }
        }
    }
    creds
        .get(profile)
        .and_then(|s| s.get("region"))
        .cloned()
        .filter(|r| !r.is_empty())
        .unwrap_or_default()
}

fn profiles_in(
    creds: &BTreeMap<String, BTreeMap<String, String>>,
    config: &BTreeMap<String, BTreeMap<String, String>>,
) -> Vec<AwsProfile> {
    let mut out = Vec::new();
    for (name, vals) in creds {
        if name.contains(' ') {
            continue;
        }
        let id = vals.get("aws_access_key_id").map(|s| !s.is_empty()).unwrap_or(false);
        let secret = vals.get("aws_secret_access_key").map(|s| !s.is_empty()).unwrap_or(false);
        if id && secret {
            out.push(AwsProfile {
                region: region_of(config, creds, name),
                name: name.clone(),
            });
        }
    }
    out
}

fn credentials_path() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("AWS_SHARED_CREDENTIALS_FILE") {
        if !p.is_empty() {
            return Ok(PathBuf::from(p));
        }
    }
    Ok(dirs::home_dir().ok_or("could not find the home directory")?.join(".aws/credentials"))
}

fn config_path() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("AWS_CONFIG_FILE") {
        if !p.is_empty() {
            return Ok(PathBuf::from(p));
        }
    }
    Ok(dirs::home_dir().ok_or("could not find the home directory")?.join(".aws/config"))
}

fn read_aws_files() -> Result<(BTreeMap<String, BTreeMap<String, String>>, BTreeMap<String, BTreeMap<String, String>>), String> {
    let cred_path = credentials_path()?;
    let cred_text = std::fs::read_to_string(&cred_path).map_err(|_| {
        "No ~/.aws/credentials file. Add a profile there, then choose it here.".to_string()
    })?;
    let config_text = std::fs::read_to_string(config_path()?).unwrap_or_default();
    Ok((parse_ini(&cred_text), parse_ini(&config_text)))
}

fn load_profile(name: &str) -> Result<Creds, String> {
    if name.is_empty() || name.len() > 128 || name.chars().any(|c| matches!(c, '/' | '\\' | '\n' | '\0')) {
        return Err("that profile name cannot be used".into());
    }
    let (creds, _) = read_aws_files()?;
    let sect = creds.get(name).ok_or_else(|| {
        format!("{name} is not a profile in ~/.aws/credentials")
    })?;
    let access_key = sect.get("aws_access_key_id").cloned().unwrap_or_default();
    let secret_key = sect.get("aws_secret_access_key").cloned().unwrap_or_default();
    if access_key.is_empty() || secret_key.is_empty() {
        return Err(format!("{name} has no access key in ~/.aws/credentials"));
    }
    let session_token = sect.get("aws_session_token").cloned().filter(|s| !s.is_empty());
    Ok(Creds { access_key, secret_key, session_token })
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(settings_file(&app.path().app_data_dir().map_err(|e| e.to_string())?))
}

pub(crate) fn settings_file(app_data: &Path) -> PathBuf {
    app_data.join("asset-storage.json")
}

fn load_stored(app: &AppHandle) -> Result<Stored, String> {
    load_stored_from(&app.path().app_data_dir().map_err(|e| e.to_string())?)
}

/// Settings, read from a data directory rather than an `AppHandle`, so
/// `qamba-mcp` can follow the same local/S3 switch with the app closed.
pub(crate) fn load_stored_from(app_data: &Path) -> Result<Stored, String> {
    let path = settings_file(app_data);
    if !path.exists() {
        return Ok(Stored { mode: "local".into(), profile: String::new(), bucket: String::new(), region: String::new() });
    }
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("asset storage settings are unreadable: {e}"))
}

pub(crate) fn active_at(app_data: &Path) -> Result<Option<Ready>, String> {
    let s = load_stored_from(app_data)?;
    ready_of(&s)
}

fn write_stored(app: &AppHandle, s: &Stored) -> Result<(), String> {
    let path = settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// The bucket this machine is writing to, or `None` when assets stay local.
fn ready_of(s: &Stored) -> Result<Option<Ready>, String> {
    if s.mode != "s3" {
        return Ok(None);
    }
    if s.profile.is_empty() || s.bucket.is_empty() || s.region.is_empty() {
        return Err("S3 is on, but the profile, bucket, or region was not saved".into());
    }
    Ok(Some(Ready { profile: s.profile.clone(), bucket: s.bucket.clone(), region: s.region.clone() }))
}

pub(crate) fn active(app: &AppHandle) -> Result<Option<Ready>, String> {
    ready_of(&load_stored(app)?)
}

fn view_of(app: &AppHandle, s: &Stored) -> Result<StorageView, String> {
    let (files, bytes) = match localstore::list_disk_assets(app) {
        Ok(all) => (all.len() as u64, all.iter().map(|a| a.bytes).sum()),
        Err(_) => (0, 0),
    };
    Ok(StorageView {
        mode: if s.mode == "s3" { "s3".into() } else { "local".into() },
        profile: s.profile.clone(),
        bucket: s.bucket.clone(),
        region: s.region.clone(),
        local_files: files,
        local_bytes: bytes,
    })
}

/// Environment for one pipeline child. Empty when assets stay on disk.
///
/// The key pair is placed here and nowhere the page can read. An inherited
/// session token from the parent shell is cleared by the spawner, because a
/// token that belongs to a different key makes every request fail and looks
/// like a bad profile.
pub(crate) fn child_env(app: &AppHandle, project_id: &str) -> Result<Vec<(String, String)>, String> {
    let Some(s3) = active(app)? else { return Ok(Vec::new()) };
    let creds = load_profile(&s3.profile)?;
    let mut v = vec![
        ("QAMBA_S3_BUCKET".into(), s3.bucket),
        ("QAMBA_S3_REGION".into(), s3.region.clone()),
        ("QAMBA_S3_PREFIX".into(), project_id.to_string()),
        ("AWS_ACCESS_KEY_ID".into(), creds.access_key),
        ("AWS_SECRET_ACCESS_KEY".into(), creds.secret_key),
        ("AWS_DEFAULT_REGION".into(), s3.region),
    ];
    if let Some(t) = creds.session_token {
        v.push(("AWS_SESSION_TOKEN".into(), t));
    }
    Ok(v)
}

fn bucket_ok(name: &str) -> Result<(), String> {
    let ok = (3..=63).contains(&name.len())
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')
        && name.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name.chars().last().is_some_and(|c| c.is_ascii_alphanumeric())
        && !name.contains("..");
    if ok { Ok(()) } else { Err(format!("{name} is not a usable bucket name")) }
}

fn region_ok(region: &str) -> Result<(), String> {
    let ok = (1..32).contains(&region.len())
        && region.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if ok { Ok(()) } else { Err(format!("{region} is not an AWS region")) }
}

/* ── S3 calls ───────────────────────────────────────────────────────────── */

async fn account_id(creds: &Creds, region: &str) -> Result<String, String> {
    // A temporary key is only valid at the regional STS endpoint it was
    // issued for. The global endpoint answers InvalidClientTokenId for one
    // that is perfectly good in ap-southeast-1.
    let region = if region.is_empty() { "us-east-1" } else { region };
    let host = if region == "us-east-1" {
        "sts.amazonaws.com".to_string()
    } else {
        format!("sts.{region}.amazonaws.com")
    };
    let body = b"Action=GetCallerIdentity&Version=2011-06-15".to_vec();
    let res = send(
        "POST",
        &host,
        "/",
        &[],
        region,
        "sts",
        creds,
        vec![("content-type".into(), "application/x-www-form-urlencoded".into())],
        Some(body),
    ).await?;
    if !res.status().is_success() {
        let err = error_of(res).await;
        if err.contains("InvalidClientTokenId") && (creds.access_key.starts_with("ASIA") || creds.session_token.is_some()) {
            return Err(format!(
                "AWS rejected the session token in this profile. Temporary keys expire — refresh that profile in ~/.aws/credentials and choose it again. ({err})"
            ));
        }
        if err.contains("InvalidClientTokenId") {
            return Err(format!(
                "AWS rejected the access key in this profile. Check ~/.aws/credentials for a stray character on that key. ({err})"
            ));
        }
        return Err(format!("could not read the AWS account for this profile ({err})"));
    }
    let text = res.text().await.map_err(|e| e.to_string())?;
    xml_first(&text, "Account")
        .map(|s| s.to_string())
        .filter(|s| s.len() == 12 && s.chars().all(|c| c.is_ascii_digit()))
        .ok_or_else(|| "AWS did not return an account id for this profile".into())
}

async fn head_bucket(ready: &Ready, creds: &Creds) -> Result<u16, String> {
    let host = host_for(&ready.bucket, &ready.region);
    let res = send("HEAD", &host, "/", &[], &ready.region, "s3", creds, vec![], None).await?;
    Ok(res.status().as_u16())
}

async fn create_bucket(ready: &Ready, creds: &Creds) -> Result<(), String> {
    let host = host_for(&ready.bucket, &ready.region);
    let body = if ready.region == "us-east-1" {
        Vec::new()
    } else {
        format!(
            "<CreateBucketConfiguration xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><LocationConstraint>{}</LocationConstraint></CreateBucketConfiguration>",
            ready.region
        ).into_bytes()
    };
    let res = send("PUT", &host, "/", &[], &ready.region, "s3", creds, vec![], Some(body)).await?;
    let status = res.status().as_u16();
    if status == 200 || status == 204 {
        return Ok(());
    }
    let err = error_of(res).await;
    if err.contains("BucketAlreadyOwnedByYou") {
        return Ok(());
    }
    Err(format!("could not create {} ({err})", ready.bucket))
}

async fn ensure_bucket(ready: &Ready, creds: &Creds) -> Result<(), String> {
    match head_bucket(ready, creds).await? {
        200 | 204 => Ok(()),
        404 => create_bucket(ready, creds).await,
        301 | 307 => Err(format!(
            "{} is not in {}. The region comes from the profile in ~/.aws/config.",
            ready.bucket, ready.region
        )),
        403 => Err(format!("the profile {} cannot use the bucket {}", ready.profile, ready.bucket)),
        other => Err(format!("could not check {} (HTTP {other})", ready.bucket)),
    }
}

async fn put_object(ready: &Ready, creds: &Creds, object: &str, bytes: &[u8], content_type: &str) -> Result<(), String> {
    let host = host_for(&ready.bucket, &ready.region);
    let uri = canonical_uri(object);
    let res = send(
        "PUT", &host, &uri, &[], &ready.region, "s3", creds,
        vec![("content-type".into(), content_type.into())],
        Some(bytes.to_vec()),
    ).await?;
    if res.status().is_success() { Ok(()) } else { Err(format!("upload of {object} failed ({})", error_of(res).await)) }
}

async fn put_path(ready: &Ready, creds: &Creds, object: &str, path: &Path, content_type: &str) -> Result<(), String> {
    let len = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if len <= PART as u64 {
        let bytes = tokio::fs::read(path).await.map_err(|e| e.to_string())?;
        return put_object(ready, creds, object, &bytes, content_type).await;
    }
    let host = host_for(&ready.bucket, &ready.region);
    let uri = canonical_uri(object);
    let created = send(
        "POST", &host, &uri, &[("uploads".into(), String::new())],
        &ready.region, "s3", creds,
        vec![("content-type".into(), content_type.into())],
        Some(Vec::new()),
    ).await?;
    if !created.status().is_success() {
        return Err(format!("could not start the upload of {object} ({})", error_of(created).await));
    }
    let created_xml = created.text().await.map_err(|e| e.to_string())?;
    let upload_id = xml_unescape(xml_first(&created_xml, "UploadId").unwrap_or(""));
    if upload_id.is_empty() {
        return Err(format!("S3 did not return an upload id for {object}"));
    }
    let abort = || async {
        let _ = send(
            "DELETE", &host, &uri, &[("uploadId".into(), upload_id.clone())],
            &ready.region, "s3", creds, vec![], None,
        ).await;
    };
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(e) => { abort().await; return Err(e.to_string()); }
    };
    use tokio::io::AsyncReadExt;
    let mut parts: Vec<(u32, String)> = Vec::new();
    let mut buf = vec![0u8; PART];
    let mut n: u32 = 1;
    loop {
        let mut filled = 0;
        while filled < buf.len() {
            let got = match file.read(&mut buf[filled..]).await {
                Ok(g) => g,
                Err(e) => { abort().await; return Err(e.to_string()); }
            };
            if got == 0 { break; }
            filled += got;
        }
        if filled == 0 { break; }
        let res = send(
            "PUT", &host, &uri,
            &[("partNumber".into(), n.to_string()), ("uploadId".into(), upload_id.clone())],
            &ready.region, "s3", creds, vec![],
            Some(buf[..filled].to_vec()),
        ).await;
        let res = match res {
            Ok(r) => r,
            Err(e) => { abort().await; return Err(e); }
        };
        if !res.status().is_success() {
            let err = error_of(res).await;
            abort().await;
            return Err(format!("upload of {object} failed on part {n} ({err})"));
        }
        let etag = res.headers().get("etag").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        if etag.is_empty() {
            abort().await;
            return Err(format!("S3 returned no etag for part {n} of {object}"));
        }
        parts.push((n, etag));
        n += 1;
    }
    if parts.is_empty() {
        abort().await;
        return Err(format!("{object} was empty"));
    }
    let mut xml = String::from("<CompleteMultipartUpload>");
    for (num, etag) in &parts {
        xml.push_str(&format!("<Part><PartNumber>{num}</PartNumber><ETag>{}</ETag></Part>", xml_escape(etag)));
    }
    xml.push_str("</CompleteMultipartUpload>");
    let done = send(
        "POST", &host, &uri, &[("uploadId".into(), upload_id.clone())],
        &ready.region, "s3", creds,
        vec![("content-type".into(), "application/xml".into())],
        Some(xml.into_bytes()),
    ).await;
    let done = match done {
        Ok(r) => r,
        Err(e) => { abort().await; return Err(e); }
    };
    if done.status().is_success() { Ok(()) } else {
        let err = error_of(done).await;
        abort().await;
        Err(format!("could not finish the upload of {object} ({err})"))
    }
}

/// Copy one object between a project and the studio library, in either direction.
///
/// The source is the local file when it is still on disk, otherwise the bucket.
/// The destination follows Preferences: a file under `local/<owner>/media` when
/// storage is local, or an upload to `<owner>/<b2_key>` (and no local copy)
/// when S3 is on. `from` and `to` are a project id or `_studio`.
pub async fn copy_owner_media(
    app_data: &Path,
    from: &str,
    to: &str,
    key: &str,
    new_key: &str,
) -> Result<(), String> {
    let _ = crate::localstore::storage_owner(from)?;
    let _ = crate::localstore::storage_owner(to)?;
    let _ = safe_key(key)?;
    let _ = safe_key(new_key)?;
    if from == to && key == new_key {
        return Ok(());
    }
    let local = app_data.join("local");
    let src = crate::localstore::owner_media_dir(&local, from)?.join(safe_key(key)?);
    let dest = crate::localstore::owner_media_dir(&local, to)?.join(safe_key(new_key)?);
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }
    if src.is_file() {
        tokio::fs::copy(&src, &dest).await.map_err(|e| format!("could not copy {key}: {e}"))?;
    } else if let Some(ready) = active_at(app_data)? {
        let creds = load_profile(&ready.profile)?;
        download_to(&ready, &creds, from, key, &dest).await?;
    } else {
        return Err(format!("no media at {from}/{key}"));
    }
    if let Some(ready) = active_at(app_data)? {
        let creds = load_profile(&ready.profile)?;
        let object = object_key(to, new_key)?;
        put_path(&ready, &creds, &object, &dest, &mime_of(new_key)).await?;
        let _ = tokio::fs::remove_file(&dest).await;
    }
    Ok(())
}

pub fn block_on_copy(app_data: &Path, from: &str, to: &str, key: &str, new_key: &str) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    rt.block_on(copy_owner_media(app_data, from, to, key, new_key))
}

pub fn block_on_publish(app_data: &Path, owner: &str, key: &str, path: &Path) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    rt.block_on(async {
        let ready = active_at(app_data)?.ok_or_else(|| "S3 is off".to_string())?;
        let creds = load_profile(&ready.profile)?;
        let object = object_key(owner, key)?;
        put_path(&ready, &creds, &object, path, &mime_of(key)).await
    })
}

pub fn block_on_delete(app_data: &Path, owner: &str, key: &str) -> Result<(), String> {
    if active_at(app_data)?.is_none() {
        return Ok(());
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    rt.block_on(delete_owner_at(app_data, owner, key))
}

#[tauri::command]
pub async fn studio_media_copy(
    app: AppHandle,
    from: String,
    to: String,
    key: String,
    new_key: String,
) -> Result<(), String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    copy_owner_media(&data, &from, &to, &key, &new_key).await
}

/// Upload one project file and leave the local path for the caller to remove.
pub(crate) async fn publish_file(app: &AppHandle, project_id: &str, key: &str, path: &Path) -> Result<(), String> {
    let ready = active(app)?.ok_or_else(|| "S3 is off".to_string())?;
    let creds = load_profile(&ready.profile)?;
    let object = object_key(project_id, key)?;
    put_path(&ready, &creds, &object, path, &mime_of(key)).await
}

pub(crate) async fn delete_key(app: &AppHandle, project_id: &str, key: &str) -> Result<bool, String> {
    let Some(ready) = active(app)? else { return Ok(false) };
    let creds = load_profile(&ready.profile)?;
    delete_object(&ready, &creds, project_id, key).await
}

pub(crate) async fn delete_owner_at(app_data: &Path, owner: &str, key: &str) -> Result<(), String> {
    let Some(ready) = active_at(app_data)? else { return Ok(()) };
    let creds = load_profile(&ready.profile)?;
    delete_object(&ready, &creds, owner, key).await.map(|_| ())
}

async fn delete_object(ready: &Ready, creds: &Creds, owner: &str, key: &str) -> Result<bool, String> {
    let object = object_key(owner, key)?;
    let host = host_for(&ready.bucket, &ready.region);
    let res = send("DELETE", &host, &canonical_uri(&object), &[], &ready.region, "s3", creds, vec![], None).await?;
    let status = res.status().as_u16();
    if status == 204 || status == 200 || status == 404 {
        Ok(status != 404)
    } else {
        Err(format!("could not delete {key} ({})", error_of(res).await))
    }
}

pub(crate) async fn exists_key(app: &AppHandle, project_id: &str, key: &str) -> Result<bool, String> {
    let Some(ready) = active(app)? else { return Ok(false) };
    let creds = load_profile(&ready.profile)?;
    let object = object_key(project_id, key)?;
    let host = host_for(&ready.bucket, &ready.region);
    let res = send("HEAD", &host, &canonical_uri(&object), &[], &ready.region, "s3", &creds, vec![], None).await?;
    Ok(res.status().is_success())
}

pub(crate) async fn list_project(app: &AppHandle, project_id: &str) -> Result<Vec<(String, u64)>, String> {
    let Some(ready) = active(app)? else { return Ok(Vec::new()) };
    let creds = load_profile(&ready.profile)?;
    list_prefix(&ready, &creds, project_id).await
}

async fn list_prefix(ready: &Ready, creds: &Creds, project_id: &str) -> Result<Vec<(String, u64)>, String> {
    let owner = crate::localstore::storage_owner(project_id)?;
    let host = host_for(&ready.bucket, &ready.region);
    let prefix = format!("{owner}/");
    let mut token = String::new();
    let mut out = Vec::new();
    loop {
        let mut q = vec![
            ("list-type".into(), "2".into()),
            ("prefix".into(), prefix.clone()),
        ];
        if !token.is_empty() {
            q.push(("continuation-token".into(), token.clone()));
        }
        let res = send("GET", &host, "/", &q, &ready.region, "s3", creds, vec![], None).await?;
        if !res.status().is_success() {
            return Err(format!("could not list {} ({})", ready.bucket, error_of(res).await));
        }
        let xml = res.text().await.map_err(|e| e.to_string())?;
        let keys = xml_all(&xml, "Key");
        let sizes = xml_all(&xml, "Size");
        for (i, k) in keys.iter().enumerate() {
            let k = xml_unescape(k);
            let Some(rel) = k.strip_prefix(&prefix) else { continue };
            if safe_key(rel).is_err() {
                continue;
            }
            let sz = sizes.get(i).and_then(|s| s.parse().ok()).unwrap_or(0);
            out.push((rel.to_string(), sz));
        }
        if xml_first(&xml, "IsTruncated") != Some("true") {
            break;
        }
        token = xml_unescape(xml_first(&xml, "NextContinuationToken").unwrap_or(""));
        if token.is_empty() {
            break;
        }
    }
    Ok(out)
}

pub(crate) async fn open_object(
    app: &AppHandle,
    project_id: &str,
    key: &str,
    method: &str,
    range: Option<&str>,
) -> Result<Opened, String> {
    let ready = active(app)?.ok_or_else(|| "S3 is off".to_string())?;
    let creds = load_profile(&ready.profile)?;
    let object = object_key(project_id, key)?;
    let host = host_for(&ready.bucket, &ready.region);
    let mut extra = Vec::new();
    if let Some(r) = range {
        if !r.is_empty() && r.len() < 128 && r.bytes().all(|b| b.is_ascii() && b != b'\n' && b != b'\r') {
            extra.push(("range".into(), r.to_string()));
        }
    }
    let res = send(method, &host, &canonical_uri(&object), &[], &ready.region, "s3", &creds, extra, None).await?;
    let status = res.status().as_u16();
    let content_type = res.headers().get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let content_length = res.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|s| s.parse().ok());
    let content_range = res.headers().get("content-range").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
    Ok(Opened {
        status,
        content_type: if content_type.is_empty() { mime_of(key) } else { content_type },
        content_length,
        content_range,
        response: res,
    })
}

async fn download_to(ready: &Ready, creds: &Creds, project_id: &str, key: &str, dest: &Path) -> Result<u64, String> {
    let object = object_key(project_id, key)?;
    let host = host_for(&ready.bucket, &ready.region);
    let res = send("GET", &host, &canonical_uri(&object), &[], &ready.region, "s3", creds, vec![], None).await?;
    if !res.status().is_success() {
        return Err(format!("download of {key} failed ({})", error_of(res).await));
    }
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }
    let tmp = PathBuf::from(format!("{}.part", dest.to_string_lossy()));
    let mut f = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
    use tokio::io::AsyncWriteExt;
    let mut res = res;
    let mut n = 0u64;
    while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
        f.write_all(&chunk).await.map_err(|e| e.to_string())?;
        n += chunk.len() as u64;
    }
    f.flush().await.map_err(|e| e.to_string())?;
    drop(f);
    tokio::fs::rename(&tmp, dest).await.map_err(|e| e.to_string())?;
    Ok(n)
}

fn emit(app: &AppHandle, p: &SyncProgress) {
    let _ = app.emit("asset-storage://progress", p);
}

struct SyncGuard;
impl Drop for SyncGuard {
    fn drop(&mut self) {
        SYNCING.store(false, Ordering::SeqCst);
    }
}

async fn sync_up(app: &AppHandle) -> Result<SyncProgress, String> {
    let ready = active(app)?.ok_or_else(|| "Turn S3 on before copying assets up.".to_string())?;
    let creds = load_profile(&ready.profile)?;
    let files = localstore::list_disk_assets(app)?;
    let total = files.len() as u64;
    let bytes_total: u64 = files.iter().map(|f| f.bytes).sum();
    let mut done = 0u64;
    let mut bytes_done = 0u64;
    emit(app, &SyncProgress {
        direction: "up".into(), phase: "running".into(), done, total, bytes_done, bytes_total,
        current: String::new(), error: None,
    });
    for f in &files {
        emit(app, &SyncProgress {
            direction: "up".into(), phase: "running".into(), done, total, bytes_done, bytes_total,
            current: f.key.clone(), error: None,
        });
        let object = object_key(&f.project_id, &f.key)?;
        if let Err(e) = put_path(&ready, &creds, &object, &f.path, &mime_of(&f.key)).await {
            let progress = SyncProgress {
                direction: "up".into(), phase: "error".into(), done, total, bytes_done, bytes_total,
                current: f.key.clone(), error: Some(e.clone()),
            };
            emit(app, &progress);
            return Err(e);
        }
        let _ = tokio::fs::remove_file(&f.path).await;
        done += 1;
        bytes_done += f.bytes;
        emit(app, &SyncProgress {
            direction: "up".into(), phase: "running".into(), done, total, bytes_done, bytes_total,
            current: f.key.clone(), error: None,
        });
    }
    let progress = SyncProgress {
        direction: "up".into(), phase: "done".into(), done, total, bytes_done, bytes_total,
        current: String::new(), error: None,
    };
    emit(app, &progress);
    Ok(progress)
}

async fn sync_down(app: &AppHandle) -> Result<SyncProgress, String> {
    let ready = active(app)?.ok_or_else(|| "S3 is already off, so there is nothing to copy back.".to_string())?;
    let creds = load_profile(&ready.profile)?;
    let mut ids = localstore::project_ids(app)?;
    // Studio library media lives under the same bucket, at `_studio/<b2_key>`.
    ids.push("_studio".into());
    let mut plan: Vec<(String, String, u64)> = Vec::new();
    for id in &ids {
        for (key, sz) in list_prefix(&ready, &creds, id).await? {
            plan.push((id.clone(), key, sz));
        }
    }
    let total = plan.len() as u64;
    let bytes_total: u64 = plan.iter().map(|p| p.2).sum();
    let mut done = 0u64;
    let mut bytes_done = 0u64;
    emit(app, &SyncProgress {
        direction: "down".into(), phase: "running".into(), done, total, bytes_done, bytes_total,
        current: String::new(), error: None,
    });
    for (project, key, sz) in &plan {
        emit(app, &SyncProgress {
            direction: "down".into(), phase: "running".into(), done, total, bytes_done, bytes_total,
            current: key.clone(), error: None,
        });
        let dest = localstore::media_file(app, project, key)?;
        if let Err(e) = download_to(&ready, &creds, project, key, &dest).await {
            let progress = SyncProgress {
                direction: "down".into(), phase: "error".into(), done, total, bytes_done, bytes_total,
                current: key.clone(), error: Some(e.clone()),
            };
            emit(app, &progress);
            return Err(format!("{key}: {e}"));
        }
        done += 1;
        bytes_done += sz;
    }
    // Only after every file is on disk. A failure here leaves both copies,
    // which is the direction that does not lose a render.
    for (project, key, _) in &plan {
        delete_key(app, project, key).await?;
    }
    let progress = SyncProgress {
        direction: "down".into(), phase: "done".into(), done, total, bytes_done, bytes_total,
        current: String::new(), error: None,
    };
    emit(app, &progress);
    Ok(progress)
}

/* ── commands ───────────────────────────────────────────────────────────── */

#[tauri::command]
pub fn asset_storage_get(app: AppHandle) -> Result<StorageView, String> {
    view_of(&app, &load_stored(&app)?)
}

#[tauri::command]
pub fn asset_storage_profiles() -> Result<Vec<AwsProfile>, String> {
    let (creds, config) = read_aws_files()?;
    let list = profiles_in(&creds, &config);
    if list.is_empty() {
        return Err("No access keys in ~/.aws/credentials. Add a profile there first.".into());
    }
    Ok(list)
}

#[tauri::command]
pub async fn asset_storage_preview(profile: String, bucket: Option<String>) -> Result<StoragePreview, String> {
    let (creds_map, config) = read_aws_files()?;
    if !profiles_in(&creds_map, &config).iter().any(|p| p.name == profile) {
        return Err(format!("{profile} is not a profile in ~/.aws/credentials"));
    }
    let region = region_of(&config, &creds_map, &profile);
    if region.is_empty() {
        return Err(format!(
            "{profile} has no region. Add a `region = …` line under it in ~/.aws/credentials or ~/.aws/config."
        ));
    }
    region_ok(&region)?;
    let creds = load_profile(&profile)?;
    let named = bucket.unwrap_or_default();
    let (bucket, account) = if named.trim().is_empty() {
        let account = account_id(&creds, &region).await?;
        (format!("qamba-studio-{account}"), Some(account))
    } else {
        (named.trim().to_string(), None)
    };
    bucket_ok(&bucket)?;
    let ready = Ready { profile, bucket: bucket.clone(), region: region.clone() };
    let exists = match head_bucket(&ready, &creds).await? {
        200 | 204 => true,
        404 => false,
        301 | 307 => return Err(format!("{bucket} is not in {region}")),
        403 => return Err(format!("this profile cannot use {bucket}")),
        other => return Err(format!("could not check {bucket} (HTTP {other})")),
    };
    Ok(StoragePreview { region, account, bucket, exists })
}

#[tauri::command]
pub async fn asset_storage_save(
    app: AppHandle,
    mode: String,
    profile: Option<String>,
    bucket: Option<String>,
    region: Option<String>,
) -> Result<StorageView, String> {
    if mode == "local" {
        let s = Stored { mode: "local".into(), profile: String::new(), bucket: String::new(), region: String::new() };
        write_stored(&app, &s)?;
        return view_of(&app, &s);
    }
    if mode != "s3" {
        return Err("storage is either local or s3".into());
    }
    let profile = profile.unwrap_or_default();
    let bucket = bucket.unwrap_or_default();
    let region = region.unwrap_or_default();
    if profile.is_empty() || bucket.is_empty() || region.is_empty() {
        return Err("choose a profile. The bucket and region come from it.".into());
    }
    bucket_ok(&bucket)?;
    region_ok(&region)?;
    let creds = load_profile(&profile)?;
    let ready = Ready { profile: profile.clone(), bucket: bucket.clone(), region: region.clone() };
    ensure_bucket(&ready, &creds).await?;
    let s = Stored { mode: "s3".into(), profile, bucket, region };
    write_stored(&app, &s)?;
    view_of(&app, &s)
}

#[tauri::command]
pub async fn asset_storage_sync(app: AppHandle, direction: String) -> Result<SyncProgress, String> {
    if SYNCING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return Err("a sync is already running".into());
    }
    let _guard = SyncGuard;
    match direction.as_str() {
        "up" => sync_up(&app).await,
        "down" => sync_down(&app).await,
        _ => Err("sync is up or down".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_documented_sigv4_example_signs_to_the_published_value() {
        let creds = Creds {
            access_key: "AKIAIOSFODNN7EXAMPLE".into(),
            secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(),
            session_token: None,
        };
        let headers = vec![
            ("host".into(), "examplebucket.s3.amazonaws.com".into()),
            ("range".into(), "bytes=0-9".into()),
            ("x-amz-content-sha256".into(), EMPTY_SHA.into()),
            ("x-amz-date".into(), "20130524T000000Z".into()),
        ];
        let auth = authorization(
            "GET", "/test.txt", "", &headers, EMPTY_SHA, "us-east-1", "s3",
            &creds, "20130524T000000Z", "20130524",
        );
        assert!(
            auth.ends_with("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"),
            "{auth}"
        );
    }

    #[test]
    fn a_unix_second_becomes_the_utc_day_sigv4_signs() {
        assert_eq!(civil_utc(0), (1970, 1, 1, 0, 0, 0));
        assert_eq!(civil_utc(1369353600), (2013, 5, 24, 0, 0, 0));
        assert_eq!(amz_dates(1369353600).0, "20130524T000000Z");
    }

    #[test]
    fn an_ini_profile_keeps_its_key_and_drops_a_comment() {
        let text = "\
# comment
[default]
aws_access_key_id = AKIADEFAULT\"
aws_secret_access_key = secret

[profile ignored]
region = eu-west-1

[studio]
aws_access_key_id=\"AKIASTUDIO\"
aws_secret_access_key = 's3cret'
aws_session_token = tok
";
        let ini = parse_ini(text);
        assert_eq!(ini["default"]["aws_access_key_id"], "AKIADEFAULT");
        assert_eq!(ini["studio"]["aws_access_key_id"], "AKIASTUDIO");
        assert_eq!(ini["studio"]["aws_secret_access_key"], "s3cret");
        assert!(ini["studio"].get("aws_session_token").is_some());
        let config = parse_ini("[default]\nregion = us-east-1\n\n[profile studio]\nregion = ap-southeast-1\n");
        assert_eq!(region_of(&config, &ini, "studio"), "ap-southeast-1");
        assert_eq!(region_of(&config, &ini, "default"), "us-east-1");
        let names: Vec<_> = profiles_in(&ini, &config).into_iter().map(|p| p.name).collect();
        assert_eq!(names, vec!["default".to_string(), "studio".to_string()]);
    }

    #[test]
    fn the_studio_prefix_is_reserved_and_a_project_id_still_has_to_be_one() {
        assert_eq!(
            object_key("_studio", "images/a.png").unwrap(),
            "_studio/images/a.png"
        );
        assert_eq!(
            object_key("11111111-1111-4111-8111-111111111111", "images/a.png").unwrap(),
            "11111111-1111-4111-8111-111111111111/images/a.png"
        );
        assert!(object_key("not-a-project", "images/a.png").is_err());
        assert!(object_key("_studio", "../etc/passwd").is_err());
    }

    #[test]
    fn a_query_encodes_a_slash_and_sorts() {
        let q = canonical_query(&[
            ("prefix".into(), "abc/def".into()),
            ("list-type".into(), "2".into()),
        ]);
        assert_eq!(q, "list-type=2&prefix=abc%2Fdef");
    }

    #[test]
    fn an_object_key_is_the_project_then_the_same_relative_key() {
        let id = "11111111-1111-4111-8111-111111111111";
        assert_eq!(object_key(id, "images/a.png").unwrap(), format!("{id}/images/a.png"));
        assert!(object_key(id, "../x").is_err());
        assert!(object_key("../x", "images/a.png").is_err());
    }

    #[test]
    fn a_list_response_pairs_keys_with_sizes() {
        let xml = r#"<ListBucketResult>
          <Contents><Key>p/images/a.png</Key><Size>12</Size></Contents>
          <Contents><Key>p/video/b.mp4</Key><Size>99</Size></Contents>
          <IsTruncated>false</IsTruncated>
        </ListBucketResult>"#;
        assert_eq!(xml_all(xml, "Key"), vec!["p/images/a.png", "p/video/b.mp4"]);
        assert_eq!(xml_all(xml, "Size"), vec!["12", "99"]);
        assert_eq!(xml_first(xml, "IsTruncated"), Some("false"));
    }

    #[test]
    fn a_bucket_name_we_would_create_is_legal_and_a_path_is_not() {
        assert!(bucket_ok("qamba-studio-123456789012").is_ok());
        assert!(bucket_ok("A").is_err());
        assert!(bucket_ok("has/slash").is_err());
        assert!(bucket_ok("..hidden").is_err());
        assert!(region_ok("ap-southeast-1").is_ok());
        assert!(region_ok("US-EAST-1").is_err());
    }
}
