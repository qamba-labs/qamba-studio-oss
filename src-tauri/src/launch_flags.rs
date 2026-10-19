//! ComfyUI's memory flags for THIS machine, chosen automatically and
//! REVISIONED so the rule can change later without surprising an install.
//!
//! `start_engine` used to pass `--port` and `--listen` and nothing else, so a
//! Windows laptop whose display lives on the same card, and a 16GB Mac whose
//! "VRAM" is the memory everything else is using too, both ran ComfyUI with
//! the whole card to itself on paper. The flags are a small set, and the
//! reasoning per machine class is in `recommend`.
//!
//! THE REVISION IS THE POINT. A rule that is wrong for some class of machine
//! has to be changeable, and changing it must not flip an install whose owner
//! chose something else. So the file records the revision its automatic values
//! were computed at, and `migrate` refreshes an install only when it is on
//! Auto AND on an older revision — and even then keeps every value that
//! differs from what the OLD revision would have chosen, because a value that
//! is not the old default is a value somebody set. A failed hardware probe
//! leaves the migration pending rather than consuming it on a guess.
//!
//! The file is `engine.json` in the app data dir (the `update.json`
//! convention: pretty JSON, written atomically). A restart is what applies a
//! change, and the UI offers one only while nothing is rendering — killing
//! the engine kills the render in it.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

use crate::hardware::HardwareProfile;

/// Bump when `recommend` changes, and add the previous rule to `rule_at` so
/// an older install's untouched values can be told from chosen ones.
pub const AUTO_REVISION: u32 = 1;
/// The most the out-of-memory remedy may add on top of the rule, in GB.
pub const MAX_EXTRA_RESERVE_GB: f64 = 4.0;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Flags {
    /// GB of the card ComfyUI keeps free (`--reserve-vram`); None is ComfyUI's
    /// own default.
    #[serde(default)]
    pub reserve_vram_gb: Option<f64>,
    /// `lowvram` streams weights aggressively (`--lowvram`); None lets ComfyUI
    /// choose, which is right for most cards.
    #[serde(default)]
    pub vram_mode: Option<String>,
    /// `--use-sage-attention`, only ever set when the engine's own Python can
    /// import the kernel — the flag with the package absent is a crash at start.
    #[serde(default)]
    pub sage_attention: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LaunchSettings {
    /// On by default: the flags follow the rule for this machine.
    #[serde(default = "yes")]
    pub auto: bool,
    /// The AUTO_REVISION `applied` was computed at; 0 means never (pending).
    #[serde(default)]
    pub revision: u32,
    /// What `start_engine` passes (Auto's result, or the person's own choice).
    #[serde(default)]
    pub applied: Flags,
    /// Added to the reserve by the out-of-memory remedy, on top of Auto.
    #[serde(default)]
    pub reserve_extra_gb: f64,
    /// Whether the engine's Python imported `sageattention`, probed once per
    /// engine (keyed by the interpreter path) so a start never pays for it.
    #[serde(default)]
    pub sage_ok: bool,
    #[serde(default)]
    pub sage_probed_for: Option<String>,
}

fn yes() -> bool {
    true
}

impl Default for LaunchSettings {
    fn default() -> Self {
        LaunchSettings { auto: true, revision: 0, applied: Flags::default(),
                         reserve_extra_gb: 0.0, sage_ok: false, sage_probed_for: None }
    }
}

/// The rule at a given revision. Revision 0 is "nothing was ever chosen".
///
/// Revision 1:
///   - A DISCRETE card on Windows keeps 1GB back: WDDM and the display share
///     it, and ComfyUI's own estimate does not know.
///   - Linux keeps 0.5GB (a desktop session, usually).
///   - UNIFIED memory keeps 40%: the same share `machineBudgetGb` already
///     withholds for the OS and everything else, so the engine and the
///     studio's own estimates agree on what the model may have.
///   - Under 8GB on a discrete card, `--lowvram`. ComfyUI's normal mode
///     already offloads weights that do not fit, but it keeps the TEXT
///     ENCODER on the card, and the encoders these models ship (6-8GB) are
///     most of a card that size; low-VRAM mode runs the encoder on the CPU.
///   - Sage attention only when importable.
pub fn rule_at(rev: u32, hw: &HardwareProfile, sage_ok: bool) -> Flags {
    if rev == 0 {
        return Flags::default();
    }
    let gpu = hw.gpus.first();
    let mut f = Flags { sage_attention: sage_ok, ..Flags::default() };
    match gpu {
        Some(g) if g.unified => {
            let total_gb = g.vram_mb as f64 / 1024.0;
            f.reserve_vram_gb = Some(round1(total_gb * 0.4));
        }
        Some(g) => {
            let vram_gb = g.vram_mb as f64 / 1024.0;
            f.reserve_vram_gb = match os_family(&hw.os) {
                "windows" => Some(1.0),
                "linux" => Some(0.5),
                _ => None,
            };
            if vram_gb < 8.0 {
                f.vram_mode = Some("lowvram".into());
            }
        }
        None => {}
    }
    f
}

/// `HardwareProfile.os` is sysinfo's NAME plus version — "Windows 11",
/// "Darwin 26.5.1", "Ubuntu 24.04" — not a platform id, so the family is read
/// out of it. Anything that is neither Windows nor a Mac is a Linux here.
pub fn os_family(os: &str) -> &'static str {
    let o = os.to_ascii_lowercase();
    if o.contains("windows") {
        "windows"
    } else if o.contains("darwin") || o.contains("mac") {
        "macos"
    } else {
        "linux"
    }
}

pub fn recommend(hw: &HardwareProfile, sage_ok: bool) -> Flags {
    rule_at(AUTO_REVISION, hw, sage_ok)
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// Bring a stored setting up to the current rule. Pure.
pub fn migrate(stored: Option<LaunchSettings>, hw: Option<&HardwareProfile>) -> LaunchSettings {
    let mut s = stored.unwrap_or_default();
    if !s.auto || s.revision >= AUTO_REVISION {
        return s;
    }
    // A failed probe does not consume the migration: it stays pending and is
    // tried again at the next start, rather than applying a rule to a machine
    // it could not see.
    let Some(hw) = hw else { return s };
    let old = rule_at(s.revision, hw, s.sage_ok);
    let new = recommend(hw, s.sage_ok);
    let keep = |mine: &Flags, o: &Flags| -> Flags {
        Flags {
            reserve_vram_gb: if mine.reserve_vram_gb == o.reserve_vram_gb {
                new.reserve_vram_gb } else { mine.reserve_vram_gb },
            vram_mode: if mine.vram_mode == o.vram_mode {
                new.vram_mode.clone() } else { mine.vram_mode.clone() },
            sage_attention: if mine.sage_attention == o.sage_attention {
                new.sage_attention } else { mine.sage_attention },
        }
    };
    s.applied = keep(&s.applied, &old);
    s.revision = AUTO_REVISION;
    s
}

/// The command-line flags for a setting. Pure.
pub fn args(s: &LaunchSettings) -> Vec<String> {
    let mut out = Vec::new();
    let extra = s.reserve_extra_gb.clamp(0.0, MAX_EXTRA_RESERVE_GB);
    let reserve = s.applied.reserve_vram_gb.map(|r| r + extra)
        .or(if extra > 0.0 { Some(extra) } else { None });
    if let Some(r) = reserve {
        if r > 0.0 {
            out.push("--reserve-vram".into());
            out.push(format!("{}", round1(r)));
        }
    }
    if let Some(m) = &s.applied.vram_mode {
        match m.as_str() {
            "lowvram" => out.push("--lowvram".into()),
            "novram" => out.push("--novram".into()),
            "highvram" => out.push("--highvram".into()),
            _ => {}
        }
    }
    if s.applied.sage_attention && s.sage_ok {
        out.push("--use-sage-attention".into());
    }
    out
}

// ------------------------------------------------------------ the file ----
fn path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("engine.json"))
}

pub fn read(app: &AppHandle) -> Option<LaunchSettings> {
    path(app).ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
}

pub fn write(app: &AppHandle, s: &LaunchSettings) -> Result<(), String> {
    let p = path(app)?;
    let body = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// This machine's profile, probed once per run: `start_engine` is a command on
/// the main thread, and the probe shells out to the GPU tooling. The engine
/// window's settings call (off the main thread) usually pays for it first.
static HW: OnceLock<HardwareProfile> = OnceLock::new();

fn hw() -> HardwareProfile {
    HW.get_or_init(crate::hardware::detect).clone()
}

/// Hand over a profile the app already probed (`detect_hardware`), so the
/// first engine start does not probe the GPU tooling a second time on the
/// main thread. The first one in wins; the machine does not change mid-run.
pub fn prime(h: &HardwareProfile) {
    let _ = HW.set(h.clone());
}

/// The settings a start uses: read, migrated with this machine's profile, and
/// written back when the migration moved anything.
pub fn current(app: &AppHandle) -> LaunchSettings {
    let stored = read(app);
    let hw = hw();
    let probed = if hw.gpus.is_empty() && hw.ram_mb == 0 { None } else { Some(&hw) };
    let s = migrate(stored.clone(), probed);
    if Some(&s) != stored.as_ref() {
        let _ = write(app, &s);
    }
    s
}

/// The flags the RUNNING engine was started with, so the window can say a
/// changed setting needs a restart rather than implying it already applied.
pub static STARTED_WITH: Mutex<Option<Vec<String>>> = Mutex::new(None);

#[derive(Serialize, Clone)]
pub struct LaunchView {
    pub settings: LaunchSettings,
    /// The flags the next start will pass.
    pub args: Vec<String>,
    /// What Auto would choose on this machine now.
    pub recommended: Flags,
    pub revision_current: u32,
    /// The running engine was started with different flags.
    pub restart_needed: bool,
}

fn view(s: LaunchSettings) -> LaunchView {
    let hw = hw();
    let a = args(&s);
    let restart_needed = STARTED_WITH.lock().unwrap().as_ref().map(|r| r != &a).unwrap_or(false);
    LaunchView { recommended: recommend(&hw, s.sage_ok), settings: s, args: a,
                 revision_current: AUTO_REVISION, restart_needed }
}

/// Probe `import sageattention` in the engine's own Python, once per
/// interpreter. Runs off the main thread: it is a Python start.
fn probe_sage(app: &AppHandle, mut s: LaunchSettings) -> LaunchSettings {
    let bin = crate::engine::python_bin(&crate::engine::engine_root(app));
    let py = if bin.is_file() { Some(bin) } else { None };
    let key = py.as_ref().map(|p| p.to_string_lossy().to_string());
    if key.is_none() || key == s.sage_probed_for {
        return s;
    }
    let ok = py.map(|p| {
        let mut cmd = std::process::Command::new(p);
        cmd.args(["-c", "import sageattention"]);
        crate::hardware::no_window(&mut cmd).output().map(|o| o.status.success()).unwrap_or(false)
    }).unwrap_or(false);
    s.sage_ok = ok;
    s.sage_probed_for = key;
    if !ok {
        s.applied.sage_attention = false;
    } else if s.auto {
        s.applied.sage_attention = true;
    }
    s
}

#[tauri::command]
pub async fn engine_launch_settings(app: AppHandle) -> Result<LaunchView, String> {
    let a = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let s = probe_sage(&a, current(&a));
        let _ = write(&a, &s);
        view(s)
    }).await.map_err(|e| e.to_string())
}

/// Change the setting. `auto: true` re-applies the current rule (keeping the
/// out-of-memory remedy's extra reserve); `manual` is the person's own set;
/// `reserve_extra_gb` is what the remedy adds.
#[tauri::command]
pub async fn set_engine_launch(
    app: AppHandle, auto: Option<bool>, manual: Option<Flags>, reserve_extra_gb: Option<f64>,
) -> Result<LaunchView, String> {
    let a = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut s = current(&a);
        if let Some(on) = auto {
            s.auto = on;
            if on {
                s.applied = recommend(&hw(), s.sage_ok);
                s.revision = AUTO_REVISION;
            }
        }
        if let Some(m) = manual {
            s.auto = false;
            s.applied = Flags { sage_attention: m.sage_attention && s.sage_ok, ..m };
        }
        if let Some(x) = reserve_extra_gb {
            s.reserve_extra_gb = x.clamp(0.0, MAX_EXTRA_RESERVE_GB);
        }
        write(&a, &s)?;
        Ok(view(s))
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hardware::GpuInfo;

    fn hw(os: &str, vram_mb: u64, unified: bool) -> HardwareProfile {
        HardwareProfile {
            os: os.into(), arch: "x86_64".into(), cpu: "c".into(), cores: 8, ram_mb: 32768,
            free_disk_mb: 1, comfy_paths: vec![],
            gpus: vec![GpuInfo { name: "g".into(), vendor: "nvidia".into(), vram_mb, unified }],
        }
    }

    #[test]
    fn the_rule_per_machine_class() {
        assert_eq!(recommend(&hw("Windows 11", 12288, false), false).reserve_vram_gb, Some(1.0));
        assert_eq!(recommend(&hw("Ubuntu 24.04", 24576, false), false).reserve_vram_gb, Some(0.5));
        let mac = recommend(&hw("Darwin 26.5.1", 16384, true), false);
        assert_eq!(mac.reserve_vram_gb, Some(6.4));
        assert_eq!(mac.vram_mode, None);
        assert_eq!(recommend(&hw("Windows 11", 6144, false), false).vram_mode.as_deref(), Some("lowvram"));
        assert_eq!(recommend(&hw("Windows 11", 12288, false), false).vram_mode, None);
    }

    #[test]
    fn the_os_is_read_out_of_sysinfos_name_and_version() {
        // What hardware::detect actually writes, not a platform id: a rule
        // keyed on "windows" matched nothing until this.
        assert_eq!(os_family("Windows 11"), "windows");
        assert_eq!(os_family("Darwin 26.5.1"), "macos");
        assert_eq!(os_family("Ubuntu 24.04"), "linux");
        assert_eq!(os_family("Fedora Linux 40"), "linux");
    }

    #[test]
    fn a_fresh_install_takes_the_rule_and_records_its_revision() {
        let s = migrate(None, Some(&hw("Windows 11", 12288, false)));
        assert!(s.auto);
        assert_eq!(s.revision, AUTO_REVISION);
        assert_eq!(s.applied.reserve_vram_gb, Some(1.0));
    }

    #[test]
    fn a_failed_detection_does_not_consume_the_migration() {
        let s = migrate(None, None);
        assert_eq!(s.revision, 0, "still pending");
        assert_eq!(s.applied, Flags::default());
        let later = migrate(Some(s), Some(&hw("Windows 11", 12288, false)));
        assert_eq!(later.revision, AUTO_REVISION);
    }

    #[test]
    fn a_value_the_person_chose_survives_a_revision() {
        // Revision 0 chose nothing, so a reserve that is set was set by hand.
        let mine = LaunchSettings {
            applied: Flags { reserve_vram_gb: Some(3.0), ..Flags::default() },
            ..LaunchSettings::default()
        };
        let s = migrate(Some(mine), Some(&hw("Windows 11", 6144, false)));
        assert_eq!(s.applied.reserve_vram_gb, Some(3.0), "manual value preserved");
        assert_eq!(s.applied.vram_mode.as_deref(), Some("lowvram"), "untouched value refreshed");
    }

    #[test]
    fn manual_mode_is_never_migrated() {
        let mine = LaunchSettings { auto: false, ..LaunchSettings::default() };
        let s = migrate(Some(mine.clone()), Some(&hw("Windows 11", 6144, false)));
        assert_eq!(s, mine);
    }

    #[test]
    fn args_add_the_remedys_extra_and_never_pass_sage_unimportable() {
        let mut s = migrate(None, Some(&hw("Windows 11", 6144, false)));
        s.reserve_extra_gb = 1.0;
        s.applied.sage_attention = true;
        let a = args(&s);
        assert_eq!(a, vec!["--reserve-vram", "2", "--lowvram"]);
        s.sage_ok = true;
        assert!(args(&s).contains(&"--use-sage-attention".to_string()));
        s.reserve_extra_gb = 99.0;
        assert_eq!(args(&s)[1], "5", "the extra is capped");
    }

    #[test]
    fn an_old_file_without_new_fields_still_reads() {
        let s: LaunchSettings = serde_json::from_str(r#"{"auto":false}"#).unwrap();
        assert!(!s.auto);
        assert_eq!(s.revision, 0);
        assert_eq!(s.reserve_extra_gb, 0.0);
    }
}
