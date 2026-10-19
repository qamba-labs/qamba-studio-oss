//! LoRA files on this machine: what one is, and getting a pack into shape.
//!
//! Three things the webview cannot do for itself, each small:
//!
//! * `lora_header` — read a `.safetensors` HEADER and nothing else. Tensor
//!   names, dtypes and shapes are how an adapter's compatibility is decided
//!   (DoRA, LoKr, which AdaLN layout it was trained on, how many blocks it
//!   addresses); the studio did that by hand with ranged reads before, and
//!   `src/lib/loraProbe.ts` now reads the answer off this at download time.
//!   A header is a few hundred KB even on a multi-GB adapter.
//! * `extract_lora_pack` — a LoRA published as a `.zip` lands in
//!   `models/loras` unusable. Extraction is zip-slip safe (every member is
//!   flattened to its basename and a name with `..`, a drive, a backslash or an
//!   absolute root is refused), bounded (per member, in total, and by a
//!   compression-ratio guard), CRC-checked, keeps only `.safetensors` members
//!   whose header parses, and is all-or-nothing: members are written beside
//!   their final names and renamed only after every one has passed.
//! * `lora_adaln_fit` — an H3 adapter trained on the other AdaLN layout than
//!   the rung it is picked on loses its whole AdaLN part to ComfyUI's shape
//!   check. The conversion is `worker/lora_adaln.py`, run by the engine's own
//!   Python (which has numpy with ComfyUI), so the math exists once.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::AppHandle;

/// A header larger than this is not an adapter's header.
const MAX_HEADER: u64 = 64 << 20;
/// One member, and a whole pack, uncompressed. Generous: the largest H3
/// adapter in the catalogue is 2.3GB, and a pack of several of them is the
/// case this exists for.
const MAX_MEMBER: u64 = 40 << 30;
const MAX_TOTAL: u64 = 80 << 30;
/// A zip bomb inflates by orders of magnitude (deflate tops out near 1000:1);
/// adapter weights barely compress (1.1-1.5x measured on bf16), so 50x with a
/// small fixed slack for a header-heavy tiny member leaves real packs alone.
const MAX_RATIO: u64 = 50;
const RATIO_SLACK: u64 = 64 << 10;
const MIN_MEMBER: u64 = 1024;

#[derive(Serialize, Debug)]
pub struct TensorInfo {
    pub name: String,
    pub dtype: String,
    pub shape: Vec<u64>,
}

#[derive(Serialize, Debug)]
pub struct LoraHeader {
    pub size: u64,
    pub tensors: Vec<TensorInfo>,
    pub metadata: serde_json::Map<String, serde_json::Value>,
}

/// The file's own name, never a path: the name came from a Civitai listing.
fn basename(name: &str) -> Result<String, String> {
    let b = Path::new(name)
        .file_name()
        .ok_or_else(|| format!("'{name}' is not a filename"))?
        .to_string_lossy()
        .into_owned();
    if b.is_empty() || b.starts_with('.') {
        return Err(format!("'{name}' is not a filename"));
    }
    Ok(b)
}

fn loras_dir(app: &AppHandle) -> PathBuf {
    crate::engine::comfy_home(app).join("models").join("loras")
}

/// Parse a safetensors header: an 8-byte little-endian length, then that many
/// bytes of JSON. Only the header is read.
pub fn read_header(path: &Path) -> Result<LoraHeader, String> {
    let mut f = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let size = f.metadata().map_err(|e| e.to_string())?.len();
    let mut len = [0u8; 8];
    f.read_exact(&mut len).map_err(|_| "too short to be a safetensors file".to_string())?;
    let n = u64::from_le_bytes(len);
    if n < 2 || n > MAX_HEADER || 8 + n > size {
        return Err(format!("not a safetensors file (header length {n} in a {size}-byte file)"));
    }
    let mut buf = vec![0u8; n as usize];
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let v: serde_json::Value =
        serde_json::from_slice(&buf).map_err(|e| format!("the header is not JSON: {e}"))?;
    let obj = v.as_object().ok_or("the header is not a JSON object")?;
    let mut tensors = Vec::with_capacity(obj.len());
    let mut metadata = serde_json::Map::new();
    for (k, t) in obj {
        if k == "__metadata__" {
            if let Some(m) = t.as_object() {
                metadata = m.clone();
            }
            continue;
        }
        let dtype = t.get("dtype").and_then(|d| d.as_str()).unwrap_or("").to_string();
        let shape = t
            .get("shape")
            .and_then(|s| s.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_u64()).collect())
            .unwrap_or_default();
        tensors.push(TensorInfo { name: k.clone(), dtype, shape });
    }
    tensors.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(LoraHeader { size, tensors, metadata })
}

#[tauri::command]
pub fn lora_header(app: AppHandle, filename: String) -> Result<LoraHeader, String> {
    read_header(&loras_dir(&app).join(basename(&filename)?))
}

// ── ZIP ────────────────────────────────────────────────────────────────────

#[derive(Serialize, Debug, Default)]
pub struct PackReport {
    /// members written into `models/loras`
    pub extracted: Vec<String>,
    /// members whose name was already on disk — left alone, never overwritten
    pub existing: Vec<String>,
    /// everything else in the archive, and why it was not kept
    pub skipped: Vec<(String, String)>,
}

struct Entry {
    name: String,
    method: u16,
    flags: u16,
    crc: u32,
    comp: u64,
    size: u64,
    local: u64,
}

fn le16(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn le32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}
fn le64(b: &[u8], at: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[at..at + 8]);
    u64::from_le_bytes(a)
}

/// The central directory, ZIP64 included (a pack of two 2.3GB adapters is
/// already past the 4GB the classic record can express).
fn central_directory(f: &mut File) -> Result<Vec<Entry>, String> {
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let tail = len.min(22 + 65535);
    let mut buf = vec![0u8; tail as usize];
    f.seek(SeekFrom::Start(len - tail)).map_err(|e| e.to_string())?;
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let eocd = (0..buf.len().saturating_sub(21))
        .rev()
        .find(|&i| le32(&buf, i) == 0x0605_4b50)
        .ok_or("not a zip archive (no end-of-directory record)")?;
    let mut count = le16(&buf, eocd + 10) as u64;
    let mut cd_size = le32(&buf, eocd + 12) as u64;
    let mut cd_off = le32(&buf, eocd + 16) as u64;
    if count == 0xFFFF || cd_size == 0xFFFF_FFFF || cd_off == 0xFFFF_FFFF {
        let loc = eocd.checked_sub(20).ok_or("truncated ZIP64 locator")?;
        if le32(&buf, loc) != 0x0706_4b50 {
            return Err("a ZIP64 archive without its locator".into());
        }
        let rec = le64(&buf, loc + 8);
        let mut r = [0u8; 56];
        f.seek(SeekFrom::Start(rec)).map_err(|e| e.to_string())?;
        f.read_exact(&mut r).map_err(|e| e.to_string())?;
        if le32(&r, 0) != 0x0606_4b50 {
            return Err("a ZIP64 archive without its directory record".into());
        }
        count = le64(&r, 32);
        cd_size = le64(&r, 40);
        cd_off = le64(&r, 48);
    }
    if cd_off + cd_size > len || count > 100_000 {
        return Err("the archive's directory points outside the file".into());
    }
    let mut cd = vec![0u8; cd_size as usize];
    f.seek(SeekFrom::Start(cd_off)).map_err(|e| e.to_string())?;
    f.read_exact(&mut cd).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let mut p = 0usize;
    for _ in 0..count {
        if p + 46 > cd.len() || le32(&cd, p) != 0x0201_4b50 {
            return Err("the archive's directory is corrupt".into());
        }
        let flags = le16(&cd, p + 8);
        let method = le16(&cd, p + 10);
        let crc = le32(&cd, p + 16);
        let mut comp = le32(&cd, p + 20) as u64;
        let mut size = le32(&cd, p + 24) as u64;
        let nlen = le16(&cd, p + 28) as usize;
        let xlen = le16(&cd, p + 30) as usize;
        let clen = le16(&cd, p + 32) as usize;
        let mut local = le32(&cd, p + 42) as u64;
        let end = p + 46 + nlen + xlen + clen;
        if end > cd.len() {
            return Err("the archive's directory is corrupt".into());
        }
        let name = String::from_utf8_lossy(&cd[p + 46..p + 46 + nlen]).into_owned();
        // ZIP64 extra: only the fields that overflowed, in this order.
        let mut x = p + 46 + nlen;
        while x + 4 <= p + 46 + nlen + xlen {
            let id = le16(&cd, x);
            let sz = le16(&cd, x + 2) as usize;
            if id == 0x0001 {
                let mut q = x + 4;
                if size == 0xFFFF_FFFF && q + 8 <= x + 4 + sz {
                    size = le64(&cd, q);
                    q += 8;
                }
                if comp == 0xFFFF_FFFF && q + 8 <= x + 4 + sz {
                    comp = le64(&cd, q);
                    q += 8;
                }
                if local == 0xFFFF_FFFF && q + 8 <= x + 4 + sz {
                    local = le64(&cd, q);
                }
            }
            x += 4 + sz;
        }
        out.push(Entry { name, method, flags, crc, comp, size, local });
        p = end;
    }
    Ok(out)
}

/// Why a member's NAME is unsafe to write anywhere, or None when it is fine.
/// Every kept member is flattened to its basename, so this only has to refuse
/// what could never be a legitimate name: traversal, roots and drives.
fn unsafe_name(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("an empty name");
    }
    if name.contains('\\') || name.contains(':') {
        return Some("a Windows path or drive");
    }
    if name.starts_with('/') {
        return Some("an absolute path");
    }
    if name.split('/').any(|seg| seg == "..") {
        return Some("a path that climbs out of the folder");
    }
    None
}

fn is_model(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    l.ends_with(".safetensors") || l.ends_with(".sft")
}

/// Copy one member's DATA into `out`, returning (bytes written, crc32).
fn copy_member(f: &mut File, e: &Entry, out: &mut dyn Write) -> Result<(u64, u32), String> {
    let mut lh = [0u8; 30];
    f.seek(SeekFrom::Start(e.local)).map_err(|e| e.to_string())?;
    f.read_exact(&mut lh).map_err(|e| e.to_string())?;
    if le32(&lh, 0) != 0x0403_4b50 {
        return Err("its local header is missing".into());
    }
    // The LOCAL name/extra lengths decide where the data starts; they may
    // differ from the directory's.
    let start = e.local + 30 + le16(&lh, 26) as u64 + le16(&lh, 28) as u64;
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let raw = (&mut *f).take(e.comp);
    let mut crc = flate2::Crc::new();
    let mut written = 0u64;
    let mut buf = vec![0u8; 1 << 20];
    let mut sink = |chunk: &[u8]| -> Result<(), String> {
        written += chunk.len() as u64;
        if written > e.size {
            return Err("it inflates past its declared size".into());
        }
        crc.update(chunk);
        out.write_all(chunk).map_err(|e| e.to_string())
    };
    match e.method {
        0 => {
            let mut r = raw;
            loop {
                let n = r.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                sink(&buf[..n])?;
            }
        }
        8 => {
            let mut r = flate2::read::DeflateDecoder::new(raw);
            loop {
                let n = r.read(&mut buf).map_err(|e| format!("it does not inflate: {e}"))?;
                if n == 0 {
                    break;
                }
                sink(&buf[..n])?;
            }
        }
        m => return Err(format!("compression method {m} is not stored or deflate")),
    }
    Ok((written, crc.sum()))
}

/// Extract the model members of `zip` into `dest`. All-or-nothing; see the
/// module docs for every rule. The archive itself is left for the caller.
pub fn extract_pack(zip: &Path, dest: &Path) -> Result<PackReport, String> {
    let mut f = File::open(zip).map_err(|e| format!("{}: {e}", zip.display()))?;
    let entries = central_directory(&mut f)?;
    let mut report = PackReport::default();
    let mut keep: Vec<(String, &Entry)> = Vec::new();
    let mut names = HashSet::new();
    let mut total = 0u64;
    for e in &entries {
        if e.name.ends_with('/') {
            continue; // a directory entry
        }
        if let Some(why) = unsafe_name(&e.name) {
            return Err(format!("refused: the archive names '{}', {why}", e.name));
        }
        let base = e.name.rsplit('/').next().unwrap_or(&e.name).to_string();
        if !is_model(&base) {
            report.skipped.push((e.name.clone(), "not a .safetensors model file".into()));
            continue;
        }
        if base.starts_with('.') {
            report.skipped.push((e.name.clone(), "a hidden file".into()));
            continue;
        }
        if !names.insert(base.to_ascii_lowercase()) {
            return Err(format!("refused: two members are both called '{base}'"));
        }
        if e.flags & 1 != 0 {
            return Err(format!("refused: '{}' is encrypted", e.name));
        }
        if e.size > MAX_MEMBER || e.size < MIN_MEMBER {
            return Err(format!("refused: '{}' declares {} bytes", e.name, e.size));
        }
        if e.size > e.comp.saturating_mul(MAX_RATIO) + RATIO_SLACK {
            return Err(format!("refused: '{}' would inflate {}x — not a model file", e.name,
                               e.size / e.comp.max(1)));
        }
        total += e.size;
        if total > MAX_TOTAL {
            return Err("refused: the pack is larger than any set of adapters".into());
        }
        if dest.join(&base).exists() {
            report.existing.push(base);
            continue;
        }
        keep.push((base, e));
    }
    if keep.is_empty() && report.existing.is_empty() {
        return Err("the archive holds no .safetensors adapter".into());
    }
    let mut written: Vec<(PathBuf, PathBuf)> = Vec::new();
    let result = (|| -> Result<(), String> {
        for (base, e) in &keep {
            let tmp = dest.join(format!(".{base}.qamba-part"));
            let out = File::create(&tmp).map_err(|e| e.to_string())?;
            written.push((tmp.clone(), dest.join(base)));
            let mut w = BufWriter::new(out);
            let (n, crc) = copy_member(&mut f, e, &mut w)
                .map_err(|why| format!("'{}': {why}", e.name))?;
            w.flush().map_err(|e| e.to_string())?;
            if n != e.size {
                return Err(format!("'{}' came out {n} bytes, not {}", e.name, e.size));
            }
            if crc != e.crc {
                return Err(format!("'{}' failed its CRC check — the archive is damaged", e.name));
            }
            read_header(&tmp).map_err(|why| format!("'{}' is not a usable adapter: {why}", e.name))?;
        }
        Ok(())
    })();
    if let Err(e) = result {
        for (tmp, _) in &written {
            let _ = std::fs::remove_file(tmp);
        }
        return Err(e);
    }
    for (tmp, final_path) in written {
        std::fs::rename(&tmp, &final_path).map_err(|e| e.to_string())?;
        report.extracted.push(final_path.file_name().unwrap().to_string_lossy().into_owned());
    }
    Ok(report)
}

static EXTRACTING: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

/// Extract a pack sitting in `models/loras`, then remove the archive — a zip of
/// several adapters beside the adapters themselves is the same gigabytes
/// twice. On any refusal the archive stays, so the reason can be looked into.
#[tauri::command]
pub async fn extract_lora_pack(app: AppHandle, filename: String) -> Result<PackReport, String> {
    let name = basename(&filename)?;
    if !name.to_ascii_lowercase().ends_with(".zip") {
        return Err(format!("{name} is not a .zip"));
    }
    let dir = loras_dir(&app);
    let zip = dir.join(&name);
    {
        let mut g = EXTRACTING.lock().map_err(|_| "busy")?;
        let set = g.get_or_insert_with(HashSet::new);
        if !set.insert(zip.clone()) {
            return Err(format!("{name} is already being extracted"));
        }
    }
    let z = zip.clone();
    let res = tokio::task::spawn_blocking(move || {
        let r = extract_pack(&z, &dir)?;
        let _ = std::fs::remove_file(&z);
        Ok::<_, String>(r)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    if let Ok(mut g) = EXTRACTING.lock() {
        if let Some(set) = g.as_mut() {
            set.remove(&zip);
        }
    }
    res
}

// ── the AdaLN layout, through the engine's own Python ─────────────────────

#[derive(Serialize, Debug)]
pub struct AdalnFit {
    /// the file the render should load — the pick itself, or its sibling
    pub file: String,
    /// what the converter said, for the job's progress note
    pub log: String,
}

/// Pick (and on first use, write) the adapter file an H3 render on
/// `checkpoint` should load for `filename`. The rules are
/// `lora_adaln.fit_to_checkpoint`'s, run by the engine's Python; this only
/// finds the files and relays the answer.
#[tauri::command]
pub async fn lora_adaln_fit(
    app: AppHandle,
    filename: String,
    checkpoint: String,
    mode: String,
) -> Result<AdalnFit, String> {
    let lora = basename(&filename)?;
    let ckpt_name = basename(&checkpoint)?;
    let py = crate::engine::python_bin(&crate::engine::engine_root(&app));
    if !py.exists() {
        return Err("the local engine's Python is not installed, so an AdaLN conversion cannot run".into());
    }
    let script = crate::planner::worker_dir(&app)?.join("lora_adaln.py");
    let comfy = crate::engine::comfy_home(&app);
    let models = comfy.join("models");
    let ckpt = ["diffusion_models", "unet", "checkpoints"]
        .iter()
        .map(|d| models.join(d).join(&ckpt_name))
        .find(|p| p.exists())
        .ok_or_else(|| format!("{ckpt_name} is not in this engine's model folders"))?;
    let loras = models.join("loras");
    tokio::task::spawn_blocking(move || {
        let mut cmd = std::process::Command::new(&py);
        cmd.arg(&script)
            .arg("fit")
            .arg("--lora-dir").arg(&loras)
            .arg("--lora").arg(&lora)
            .arg("--checkpoint").arg(&ckpt)
            .arg("--mode").arg(&mode)
            .arg("--comfy-root").arg(&comfy)
            .env("COMFY_ROOT", &comfy);
        crate::hardware::no_window(&mut cmd);
        let out = cmd.output().map_err(|e| format!("could not run the engine's Python: {e}"))?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let log = String::from_utf8_lossy(&out.stderr).into_owned();
        let answer = stdout
            .lines()
            .rev()
            .find_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .and_then(|v| v.get("file").and_then(|f| f.as_str()).map(String::from));
        match answer {
            Some(file) if basename(&file).is_ok() => Ok(AdalnFit { file, log }),
            _ => Err(format!("the AdaLN check gave no answer: {}", log.trim()
                .lines().last().unwrap_or("no output"))),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st_bytes(shape: &[u64], pad: usize) -> Vec<u8> {
        let h = format!(
            "{{\"a.lora_A.weight\":{{\"dtype\":\"F32\",\"shape\":{:?},\"data_offsets\":[0,{}]}},\
             \"__metadata__\":{{\"k\":\"v\"}}}}",
            shape, 4 * shape.iter().product::<u64>());
        let mut b = (h.len() as u64).to_le_bytes().to_vec();
        b.extend(h.as_bytes());
        b.extend(vec![0u8; 4 * shape.iter().product::<u64>() as usize + pad]);
        b
    }

    /// A zip written by hand: stored or deflated members, a central directory
    /// and the end record — enough of the format to exercise the reader.
    fn zip_bytes(members: &[(&str, Vec<u8>, bool)], corrupt_crc: bool) -> Vec<u8> {
        let mut out = Vec::new();
        let mut cd = Vec::new();
        for (name, data, deflate) in members {
            let mut crc = flate2::Crc::new();
            crc.update(data);
            let crc = if corrupt_crc { crc.sum() ^ 1 } else { crc.sum() };
            let body = if *deflate {
                let mut e = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
                e.write_all(data).unwrap();
                e.finish().unwrap()
            } else {
                data.clone()
            };
            let method: u16 = if *deflate { 8 } else { 0 };
            let off = out.len() as u32;
            out.extend(0x0403_4b50u32.to_le_bytes());
            out.extend([20, 0, 0, 0]);
            out.extend(method.to_le_bytes());
            out.extend([0; 4]);
            out.extend(crc.to_le_bytes());
            out.extend((body.len() as u32).to_le_bytes());
            out.extend((data.len() as u32).to_le_bytes());
            out.extend((name.len() as u16).to_le_bytes());
            out.extend(0u16.to_le_bytes());
            out.extend(name.as_bytes());
            out.extend(&body);
            cd.extend(0x0201_4b50u32.to_le_bytes());
            cd.extend([20, 0, 20, 0, 0, 0]);
            cd.extend(method.to_le_bytes());
            cd.extend([0; 4]);
            cd.extend(crc.to_le_bytes());
            cd.extend((body.len() as u32).to_le_bytes());
            cd.extend((data.len() as u32).to_le_bytes());
            cd.extend((name.len() as u16).to_le_bytes());
            cd.extend([0; 12]);
            cd.extend(off.to_le_bytes());
            cd.extend(name.as_bytes());
        }
        let cd_off = out.len() as u32;
        out.extend(&cd);
        out.extend(0x0605_4b50u32.to_le_bytes());
        out.extend([0; 4]);
        out.extend((members.len() as u16).to_le_bytes());
        out.extend((members.len() as u16).to_le_bytes());
        out.extend((cd.len() as u32).to_le_bytes());
        out.extend(cd_off.to_le_bytes());
        out.extend([0; 2]);
        out
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("qamba-lorafile-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_header_reads_names_shapes_and_metadata_only() {
        let d = tmpdir("hdr");
        let p = d.join("x.safetensors");
        std::fs::write(&p, st_bytes(&[4, 8], 0)).unwrap();
        let h = read_header(&p).unwrap();
        assert_eq!(h.tensors.len(), 1);
        assert_eq!(h.tensors[0].shape, vec![4, 8]);
        assert_eq!(h.metadata.get("k").and_then(|v| v.as_str()), Some("v"));
        std::fs::write(&p, b"<html>gated</html>").unwrap();
        assert!(read_header(&p).is_err());
    }

    #[test]
    fn a_pack_extracts_its_adapters_and_skips_the_rest() {
        let d = tmpdir("ok");
        let z = d.join("pack.zip");
        std::fs::write(&z, zip_bytes(&[
            ("pack/one.safetensors", st_bytes(&[64, 8], 0), true),
            ("two.safetensors", st_bytes(&[16, 16], 0), false),
            ("README.txt", b"read me".to_vec(), false),
            ("pack/", Vec::new(), false),
        ], false)).unwrap();
        let r = extract_pack(&z, &d).unwrap();
        let mut got = r.extracted.clone();
        got.sort();
        assert_eq!(got, vec!["one.safetensors", "two.safetensors"]);
        assert_eq!(r.skipped.len(), 1);
        assert!(read_header(&d.join("one.safetensors")).is_ok());
        // a second run leaves what is there alone
        let again = extract_pack(&z, &d).unwrap();
        assert!(again.extracted.is_empty());
        assert_eq!(again.existing.len(), 2);
    }

    #[test]
    fn a_path_that_climbs_out_is_refused_and_nothing_is_written() {
        for bad in ["../evil.safetensors", "/abs.safetensors", "c:\\x.safetensors", "a/../../b.safetensors"] {
            let d = tmpdir("slip");
            let z = d.join("p.zip");
            std::fs::write(&z, zip_bytes(&[
                ("fine.safetensors", st_bytes(&[64, 8], 0), false),
                (bad, st_bytes(&[64, 8], 0), false),
            ], false)).unwrap();
            let e = extract_pack(&z, &d).unwrap_err();
            assert!(e.starts_with("refused"), "{bad}: {e}");
            assert!(!d.join("fine.safetensors").exists(), "{bad}: a partial extraction");
        }
    }

    #[test]
    fn a_damaged_or_ambiguous_pack_is_refused_whole() {
        let d = tmpdir("crc");
        let z = d.join("p.zip");
        std::fs::write(&z, zip_bytes(&[("a.safetensors", st_bytes(&[64, 8], 0), true)], true)).unwrap();
        assert!(extract_pack(&z, &d).unwrap_err().contains("CRC"));
        assert!(std::fs::read_dir(&d).unwrap().count() == 1, "temp files left behind");

        std::fs::write(&z, zip_bytes(&[
            ("x/a.safetensors", st_bytes(&[64, 8], 0), false),
            ("y/A.safetensors", st_bytes(&[64, 8], 0), false),
        ], false)).unwrap();
        assert!(extract_pack(&z, &d).unwrap_err().contains("both called"));

        std::fs::write(&z, zip_bytes(&[("bad.safetensors", vec![7u8; 4096], false)], false)).unwrap();
        assert!(extract_pack(&z, &d).unwrap_err().contains("not a usable adapter"));
        assert!(!d.join("bad.safetensors").exists());

        std::fs::write(&z, zip_bytes(&[("notes.txt", b"hello".to_vec(), false)], false)).unwrap();
        assert!(extract_pack(&z, &d).unwrap_err().contains("no .safetensors"));
    }

    #[test]
    fn a_zip_bomb_is_refused_before_it_is_inflated() {
        let d = tmpdir("bomb");
        let z = d.join("p.zip");
        // 4MB of zeros deflates to a few KB: far past the ratio guard
        let mut big = st_bytes(&[64, 8], 0);
        big.extend(vec![0u8; 4 << 20]);
        std::fs::write(&z, zip_bytes(&[("b.safetensors", big, true)], false)).unwrap();
        assert!(extract_pack(&z, &d).unwrap_err().contains("inflate"));
    }

    #[test]
    fn a_filename_is_reduced_to_its_basename() {
        assert_eq!(basename("../../etc/passwd").unwrap(), "passwd");
        assert!(basename(".hidden").is_err());
    }
}
