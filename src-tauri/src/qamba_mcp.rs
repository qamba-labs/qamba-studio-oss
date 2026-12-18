//! `qamba-mcp` — a stdio MCP server for the two studio libraries.
//!
//! It reads and writes `studio.json` and `project.json` itself, so Cursor and
//! T3 Code can use it whether or not Qamba Studio is open. Logs go to stderr.
//! stdout carries only protocol messages.
//!
//! The wire format follows the client. A `Content-Length` header (what the
//! MCP SDK writes) is answered the same way. A single JSON line is answered
//! with a single JSON line. Each JSON payload is one line either way.
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::studio_store::{self, StudioDoc};

pub const TOOLS: &[&str] = &[
    "list_prompt_presets",
    "get_prompt_preset",
    "save_prompt_preset",
    "attach_preset_sample",
    "delete_prompt_preset",
    "apply_prompt_preset",
    "list_library_bible_entries",
    "get_library_bible_entry",
    "save_library_bible_entry",
    "import_bible_entry_to_project",
];

const DISABLED: &str = "MCP is disabled in Qamba Studio Preferences.";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Framing {
    Lines,
    Headers,
}

pub struct Ctx {
    pub app_data: PathBuf,
}

impl Ctx {
    fn local(&self) -> PathBuf {
        self.app_data.join("local")
    }
}

pub fn run() -> Result<(), String> {
    let stdin = std::io::stdin();
    let mut stdin = stdin.lock();
    let stdout = std::io::stdout();
    let mut stdout = stdout.lock();
    let ctx = Ctx { app_data: studio_store::default_app_data_dir()? };
    loop {
        let Some((framing, raw)) = read_one(&mut stdin)? else { break };
        if raw.trim().is_empty() {
            continue;
        }
        if let Some(resp) = handle_message(&ctx, &raw) {
            write_one(&mut stdout, framing, &resp)?;
        }
    }
    Ok(())
}

pub fn encode(framing: Framing, json_line: &str) -> Vec<u8> {
    match framing {
        Framing::Lines => format!("{json_line}\n").into_bytes(),
        Framing::Headers => {
            let n = json_line.len();
            format!("Content-Length: {n}\r\n\r\n{json_line}").into_bytes()
        }
    }
}

fn write_one(out: &mut impl Write, framing: Framing, json_line: &str) -> Result<(), String> {
    out.write_all(&encode(framing, json_line)).map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())
}

fn read_one(input: &mut impl BufRead) -> Result<Option<(Framing, String)>, String> {
    let mut line = String::new();
    let n = input.read_line(&mut line).map_err(|e| e.to_string())?;
    if n == 0 {
        return Ok(None);
    }
    if line.to_ascii_lowercase().starts_with("content-length:") {
        let len: usize = line
            .split(':')
            .nth(1)
            .unwrap_or("")
            .trim()
            .parse()
            .map_err(|_| "bad Content-Length".to_string())?;
        loop {
            let mut extra = String::new();
            let n = input.read_line(&mut extra).map_err(|e| e.to_string())?;
            if n == 0 || extra == "\n" || extra == "\r\n" {
                break;
            }
        }
        let mut body = vec![0u8; len];
        input.read_exact(&mut body).map_err(|e| e.to_string())?;
        let text = String::from_utf8(body).map_err(|e| e.to_string())?;
        return Ok(Some((Framing::Headers, text)));
    }
    Ok(Some((Framing::Lines, line.trim_end_matches(['\r', '\n']).to_string())))
}

/// One JSON-RPC message in, one JSON line out (or nothing, for a notification).
pub fn handle_message(ctx: &Ctx, raw: &str) -> Option<String> {
    let msg: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => {
            return Some(json_line(&rpc_err(Value::Null, -32700, "parse error")));
        }
    };
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
    if msg.get("id").is_none() {
        return None;
    }
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2024-11-05",
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "qamba-studio", "version": "0.2.6" }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_defs() })),
        "tools/call" => {
            let params = msg.get("params").cloned().unwrap_or(json!({}));
            call_tool(ctx, &params)
        }
        "" => Err((-32600, "missing method".to_string())),
        _ => Err((-32601, format!("unknown method {method}"))),
    };
    let body = match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err((code, message)) => rpc_err(id, code, &message),
    };
    Some(json_line(&body))
}

fn json_line(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "{\"jsonrpc\":\"2.0\",\"error\":{\"code\":-32603,\"message\":\"encode\"}}".into())
}

fn rpc_err(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn tool_defs() -> Vec<Value> {
    TOOLS.iter().map(|name| {
        json!({
            "name": name,
            "description": tool_blurb(name),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": true}
        })
    }).collect()
}

fn tool_blurb(name: &str) -> &'static str {
    match name {
        "list_prompt_presets" => "Studio-wide prompt presets, plus a project's when project_id is set.",
        "get_prompt_preset" => "One preset, its recipe, and every image or video sample.",
        "save_prompt_preset" => "Create or update a prompt preset in the studio library.",
        "attach_preset_sample" => "Copy an image or video into studio storage and link it to a preset.",
        "delete_prompt_preset" => "Delete a preset and its sample links. Requires confirm: true.",
        "apply_prompt_preset" => "Apply a preset to a scene, or to the composer when Qamba Studio is open.",
        "list_library_bible_entries" => "Global Bible entries: characters, environments, props, styles, lore.",
        "get_library_bible_entry" => "One library Bible entry and its reference sheets.",
        "save_library_bible_entry" => "Copy a project Bible entry and its references into the library.",
        "import_bible_entry_to_project" => "Copy a library Bible entry into a project. The project keeps its own copy.",
        _ => "",
    }
}

fn call_tool(ctx: &Ctx, params: &Value) -> Result<Value, (i32, String)> {
    let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    if !TOOLS.contains(&name) {
        return Err((-32602, format!("unknown tool {name}")));
    }
    match studio_store::mcp_enabled(&ctx.local()) {
        Ok(true) => {}
        Ok(false) => return Ok(tool_error(DISABLED)),
        Err(e) => return Err((-32603, e)),
    }
    match dispatch(ctx, name, &args) {
        Ok(text) => Ok(tool_ok(&text)),
        Err(e) => Ok(tool_error(&e)),
    }
}

fn tool_ok(text: &str) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": false})
}

fn tool_error(text: &str) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": true})
}

fn dispatch(ctx: &Ctx, name: &str, args: &Value) -> Result<String, String> {
    match name {
        "list_prompt_presets" => list_presets(ctx, args),
        "get_prompt_preset" => get_preset(ctx, args),
        "save_prompt_preset" => save_preset(ctx, args),
        "attach_preset_sample" => attach_sample(ctx, args),
        "delete_prompt_preset" => delete_preset(ctx, args),
        "apply_prompt_preset" => apply_preset(ctx, args),
        "list_library_bible_entries" => list_bible(ctx, args),
        "get_library_bible_entry" => get_bible(ctx, args),
        "save_library_bible_entry" => save_bible(ctx, args),
        "import_bible_entry_to_project" => import_bible(ctx, args),
        _ => Err(format!("unknown tool {name}")),
    }
}

fn list_presets(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let doc = studio_store::load_studio(&ctx.local())?;
    let kind = arg_str(args, "kind");
    let tag = arg_str(args, "tag");
    let search = arg_str(args, "search").map(|s| s.to_lowercase());
    let project = arg_str(args, "project_id");
    let mut out = Vec::new();
    for p in &doc.prompt_presets {
        if let Some(k) = &kind {
            if p.get("kind").and_then(|v| v.as_str()) != Some(k.as_str()) {
                continue;
            }
        }
        if let Some(pid) = &project {
            let row = p.get("project_id").and_then(|v| v.as_str());
            if row.is_some() && row != Some(pid.as_str()) {
                continue;
            }
        }
        if let Some(t) = &tag {
            let tags = p.get("tags").and_then(|v| v.as_array());
            if !tags.map(|a| a.iter().any(|x| x.as_str() == Some(t))).unwrap_or(false) {
                continue;
            }
        }
        if let Some(q) = &search {
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            let prompt = p.get("prompt").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            if !name.contains(q) && !prompt.contains(q) {
                continue;
            }
        }
        let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
        out.push(json!({
            "preset": p,
            "cover": cover_of(&doc, id),
        }));
    }
    serde_json::to_string_pretty(&out).map_err(|e| e.to_string())
}

fn get_preset(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let id = req_str(args, "preset_id")?;
    let doc = studio_store::load_studio(&ctx.local())?;
    let preset = find_id(&doc.prompt_presets, &id).ok_or_else(|| format!("no preset {id}"))?;
    let samples = samples_of(ctx, &doc, &id)?;
    serde_json::to_string_pretty(&json!({"preset": preset, "samples": samples})).map_err(|e| e.to_string())
}

fn save_preset(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let name = req_str(args, "name")?;
    let prompt = req_str(args, "prompt")?;
    let id = arg_str(args, "id").unwrap_or_else(studio_store::new_id);
    let doc = studio_store::mutate_studio(&ctx.local(), |doc| {
        let now = studio_store::now_iso();
        let project_id = match arg_str(args, "project_id") {
            Some(p) if p != "null" => Value::String(p),
            _ => Value::Null,
        };
        let kind = arg_str(args, "kind").unwrap_or_else(|| "video".into());
        if kind != "image" && kind != "video" {
            return Err("kind must be image or video".into());
        }
        let tags = args.get("tags").cloned().unwrap_or(json!([]));
        let row = json!({
            "id": id.clone(),
            "project_id": project_id,
            "name": name,
            "prompt": prompt,
            "negative": args.get("negative").cloned().unwrap_or(Value::Null),
            "kind": kind,
            "tags": tags,
            "recipe": args.get("recipe").cloned().unwrap_or(json!({})),
            "source_asset_id": args.get("source_asset_id").cloned().unwrap_or(Value::Null),
            "source_job_id": args.get("source_job_id").cloned().unwrap_or(Value::Null),
            "source": arg_str(args, "source").unwrap_or_else(|| "manual".into()),
            "notes": args.get("notes").cloned().unwrap_or(Value::Null),
            "created_at": now,
            "updated_at": now,
        });
        if let Some(existing) = doc.prompt_presets.iter_mut().find(|p| p.get("id").and_then(|v| v.as_str()) == Some(id.as_str())) {
            let created = existing.get("created_at").cloned().unwrap_or(json!(now));
            *existing = row;
            existing["created_at"] = created;
            existing["updated_at"] = json!(studio_store::now_iso());
        } else {
            doc.prompt_presets.push(row);
        }
        Ok(())
    })?;
    let saved = find_id(&doc.prompt_presets, &id).cloned().unwrap_or(json!({}));
    serde_json::to_string_pretty(&saved).map_err(|e| e.to_string())
}

fn attach_sample(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let preset_id = req_str(args, "preset_id")?;
    let cover = args.get("cover").and_then(|v| v.as_bool()).unwrap_or(false);
    let caption = args.get("caption").cloned().unwrap_or(Value::Null);
    let (kind, key, bytes_len) = if let Some(path) = arg_str(args, "path").or_else(|| arg_str(args, "file")) {
        ingest_file(ctx, Path::new(&path))?
    } else if let Some(asset_id) = arg_str(args, "asset_id") {
        copy_asset_into_studio(ctx, &asset_id)?
    } else {
        return Err("attach_preset_sample needs asset_id or a file path".into());
    };
    if kind != "image" && kind != "video" {
        return Err("only image and video files can be samples".into());
    }
    let asset_id = studio_store::new_id();
    let origin = if arg_str(args, "path").is_some() || arg_str(args, "file").is_some() { "uploaded" } else { "library" };
    studio_store::mutate_studio(&ctx.local(), |doc| {
        if find_id(&doc.prompt_presets, &preset_id).is_none() {
            return Err(format!("no preset {preset_id}"));
        }
        let now = studio_store::now_iso();
        doc.assets.push(json!({
            "id": asset_id,
            "project_id": null,
            "kind": kind,
            "b2_key": key,
            "content_type": content_type_of(&key),
            "bytes": bytes_len,
            "origin": "derived",
            "tags": [],
            "meta": stamp_meta(&ctx.app_data, &key),
            "created_at": now,
        }));
        if cover {
            for s in doc.prompt_preset_samples.iter_mut() {
                if s.get("preset_id").and_then(|v| v.as_str()) == Some(preset_id.as_str())
                    && s.get("role").and_then(|v| v.as_str()) == Some("cover")
                {
                    s["role"] = json!("sample");
                }
            }
        }
        let idx = doc.prompt_preset_samples.iter().filter(|s| {
            s.get("preset_id").and_then(|v| v.as_str()) == Some(preset_id.as_str())
        }).count();
        doc.prompt_preset_samples.push(json!({
            "preset_id": preset_id,
            "asset_id": asset_id,
            "role": if cover || idx == 0 { "cover" } else { "sample" },
            "origin": origin,
            "caption": caption,
            "idx": idx,
        }));
        // The first sample is the cover even when `cover` was not asked for,
        // and a second cover request already demoted the previous one above.
        if cover {
            if let Some(last) = doc.prompt_preset_samples.last_mut() {
                last["role"] = json!("cover");
            }
        }
        Ok(())
    })?;
    let loc = studio_store::media_location(&ctx.app_data, "_studio", &key)?;
    serde_json::to_string_pretty(&json!({"asset_id": asset_id, "kind": kind, "media": loc})).map_err(|e| e.to_string())
}

fn delete_preset(ctx: &Ctx, args: &Value) -> Result<String, String> {
    if args.get("confirm").and_then(|v| v.as_bool()) != Some(true) {
        return Err("delete_prompt_preset requires confirm: true".into());
    }
    let id = req_str(args, "preset_id")?;
    let mut doomed = Vec::new();
    studio_store::mutate_studio(&ctx.local(), |doc| {
        let before = doc.prompt_presets.len();
        doc.prompt_presets.retain(|p| p.get("id").and_then(|v| v.as_str()) != Some(id.as_str()));
        if doc.prompt_presets.len() == before {
            return Err(format!("no preset {id}"));
        }
        let mut asset_ids = Vec::new();
        doc.prompt_preset_samples.retain(|s| {
            let drop = s.get("preset_id").and_then(|v| v.as_str()) == Some(id.as_str());
            if drop {
                if let Some(aid) = s.get("asset_id").and_then(|v| v.as_str()) {
                    asset_ids.push(aid.to_string());
                }
            }
            !drop
        });
        for aid in &asset_ids {
            if referenced(doc, aid) {
                continue;
            }
            if let Some(asset) = find_id(&doc.assets, aid) {
                if let Some(k) = asset.get("b2_key").and_then(|v| v.as_str()) {
                    doomed.push(k.to_string());
                }
            }
            doc.assets.retain(|a| a.get("id").and_then(|v| v.as_str()) != Some(aid.as_str()));
        }
        Ok(())
    })?;
    for key in doomed {
        let path = ctx.local().join("_studio").join("media").join(&key);
        let _ = std::fs::remove_file(path);
        crate::aws_s3::block_on_delete(&ctx.app_data, "_studio", &key)?;
    }
    Ok(format!("deleted preset {id}"))
}

fn apply_preset(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let preset_id = req_str(args, "preset_id")?;
    let target = arg_str(args, "target").unwrap_or_else(|| "scene".into());
    let doc = studio_store::load_studio(&ctx.local())?;
    let preset = find_id(&doc.prompt_presets, &preset_id).ok_or_else(|| format!("no preset {preset_id}"))?.clone();
    if target == "composer" {
        if !studio_store::app_is_open(&ctx.local()) {
            return Err("Open Qamba Studio to apply a preset to the composer, or apply it to a scene instead.".into());
        }
        let req = studio_store::push_inbox(&ctx.local(), &preset_id)?;
        return Ok(format!("queued for the composer ({})", req.id));
    }
    if target != "scene" {
        return Err("target must be scene or composer".into());
    }
    let project_id = req_str(args, "project_id")?;
    let scene_id = req_str(args, "scene_id")?;
    let mode = arg_str(args, "mode").unwrap_or_else(|| "replace".into());
    apply_to_scene(&ctx.app_data, &project_id, &scene_id, &preset, &mode)?;
    Ok(format!("applied {preset_id} to scene {scene_id} ({mode})"))
}

fn list_bible(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let doc = studio_store::load_studio(&ctx.local())?;
    let kind = arg_str(args, "kind");
    let search = arg_str(args, "search").map(|s| s.to_lowercase());
    let tags = args.get("tags").and_then(|v| v.as_array()).cloned();
    let mut out = Vec::new();
    for e in &doc.library_bible_entries {
        if let Some(k) = &kind {
            if e.get("kind").and_then(|v| v.as_str()) != Some(k.as_str()) {
                continue;
            }
        }
        if let Some(q) = &search {
            let name = e.get("name").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            if !name.contains(q) {
                continue;
            }
        }
        if let Some(want) = &tags {
            let have = e.get("tags").and_then(|v| v.as_array());
            let ok = want.iter().all(|t| {
                have.map(|h| h.iter().any(|x| x == t)).unwrap_or(false)
            });
            if !ok {
                continue;
            }
        }
        out.push(e.clone());
    }
    serde_json::to_string_pretty(&out).map_err(|e| e.to_string())
}

fn get_bible(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let id = req_str(args, "entry_id")?;
    let doc = studio_store::load_studio(&ctx.local())?;
    let entry = find_id(&doc.library_bible_entries, &id).ok_or_else(|| format!("no library entry {id}"))?;
    let mut refs = Vec::new();
    for link in &doc.library_bible_assets {
        if link.get("entry_id").and_then(|v| v.as_str()) != Some(id.as_str()) {
            continue;
        }
        let aid = link.get("asset_id").and_then(|v| v.as_str()).unwrap_or("");
        let asset = find_id(&doc.assets, aid);
        let key = asset.and_then(|a| a.get("b2_key")).and_then(|v| v.as_str()).unwrap_or("");
        let media = if key.is_empty() { Value::Null } else { studio_store::media_location(&ctx.app_data, "_studio", key)? };
        refs.push(json!({"link": link, "asset": asset, "media": media}));
    }
    serde_json::to_string_pretty(&json!({"entry": entry, "references": refs})).map_err(|e| e.to_string())
}

fn save_bible(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let project_id = req_str(args, "project_id")?;
    let entry_id = req_str(args, "entry_id")?;
    let tags = args.get("tags").cloned().unwrap_or(json!([]));
    let project = read_project(&ctx.app_data, &project_id)?;
    let tables = project.get("tables").cloned().unwrap_or(json!({}));
    let entries = tables.get("bible_entries").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let entry = find_id(&entries, &entry_id).ok_or_else(|| format!("no bible entry {entry_id}"))?.clone();
    let links = tables.get("bible_assets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let assets = tables.get("assets").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mine: Vec<Value> = links.into_iter().filter(|l| l.get("entry_id").and_then(|v| v.as_str()) == Some(entry_id.as_str())).collect();
    let mut copies = Vec::new();
    for link in &mine {
        let aid = link.get("asset_id").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(asset) = find_id(&assets, aid) {
            if let Some(copied) = copy_project_asset(ctx, &project_id, asset)? {
                copies.push((link.clone(), copied));
            }
        }
    }
    let voice = entry.get("voice_ref_asset_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let voice_copy = if voice.is_empty() {
        None
    } else if let Some(asset) = find_id(&assets, &voice) {
        copy_project_asset(ctx, &project_id, asset)?
    } else {
        None
    };
    let new_id = studio_store::new_id();
    let mut doc_body = entry.get("doc").cloned().unwrap_or(json!({}));
    if let Some(obj) = doc_body.as_object_mut() {
        obj.remove("refmods");
        obj.remove("draft_session");
        if let Some(clone_id) = obj.get("voice_clone_id").and_then(|v| v.as_str()).map(|s| s.to_string()) {
            let clones = tables.get("voice_clones").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            if let Some(c) = find_id(&clones, &clone_id) {
                if c.get("project_id").and_then(|v| v.as_str()).is_some() {
                    obj.remove("voice_clone_id");
                }
            }
        }
    }
    let voice_id = voice_copy.as_ref().and_then(|a| a.get("id")).cloned().unwrap_or(Value::Null);
    let saved = studio_store::mutate_studio(&ctx.local(), |doc| {
        let now = studio_store::now_iso();
        if let Some(v) = voice_copy.clone() {
            doc.assets.push(v);
        }
        for (_link, asset) in &copies {
            doc.assets.push(asset.clone());
        }
        doc.library_bible_entries.push(json!({
            "id": new_id,
            "kind": entry.get("kind").cloned().unwrap_or(json!("character")),
            "name": entry.get("name").cloned().unwrap_or(json!("")),
            "summary": entry.get("summary").cloned().unwrap_or(Value::Null),
            "doc": doc_body,
            "identity_line": entry.get("identity_line").cloned().unwrap_or(Value::Null),
            "voice_ref_asset_id": voice_id,
            "tags": tags,
            "source_project_id": project_id,
            "source_entry_id": entry_id,
            "created_at": now,
            "updated_at": now,
        }));
        for (link, asset) in &copies {
            doc.library_bible_assets.push(json!({
                "entry_id": new_id,
                "asset_id": asset.get("id").cloned().unwrap_or(Value::Null),
                "role": link.get("role").cloned().unwrap_or(json!("ref")),
                "slot": link.get("slot").cloned().unwrap_or(json!(0)),
            }));
        }
        Ok(())
    })?;
    let row = find_id(&saved.library_bible_entries, &new_id).cloned().unwrap_or(json!({}));
    serde_json::to_string_pretty(&row).map_err(|e| e.to_string())
}

fn import_bible(ctx: &Ctx, args: &Value) -> Result<String, String> {
    let library_id = req_str(args, "library_entry_id")?;
    let project_id = req_str(args, "target_project_id")?;
    let on_conflict = arg_str(args, "on_conflict");
    let rename = arg_str(args, "name");
    let doc = studio_store::load_studio(&ctx.local())?;
    let entry = find_id(&doc.library_bible_entries, &library_id).ok_or_else(|| format!("no library entry {library_id}"))?.clone();
    let links: Vec<Value> = doc.library_bible_assets.iter().filter(|l| {
        l.get("entry_id").and_then(|v| v.as_str()) == Some(library_id.as_str())
    }).cloned().collect();
    let mut project = read_project(&ctx.app_data, &project_id)?;
    let kind = entry.get("kind").and_then(|v| v.as_str()).unwrap_or("character").to_string();
    let mut name = rename.unwrap_or_else(|| entry.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string());
    let tables = project.get("tables").cloned().unwrap_or(json!({}));
    let existing = tables.get("bible_entries").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let clash = existing.iter().find(|e| {
        e.get("kind").and_then(|v| v.as_str()) == Some(kind.as_str())
            && e.get("name").and_then(|v| v.as_str()) == Some(name.as_str())
    }).cloned();
    if let Some(old) = &clash {
        match on_conflict.as_deref() {
            Some("skip") => return serde_json::to_string_pretty(old).map_err(|e| e.to_string()),
            Some("rename") => {
                let mut n = 2;
                let base = name.clone();
                while existing.iter().any(|e| e.get("kind").and_then(|v| v.as_str()) == Some(kind.as_str())
                    && e.get("name").and_then(|v| v.as_str()) == Some(name.as_str()))
                {
                    name = format!("{base} ({n})");
                    n += 1;
                }
            }
            Some("replace") => {}
            _ => return Err(format!("a {kind} named \"{name}\" is already in the project — pass on_conflict rename, replace, or skip")),
        }
    }
    let new_entry_id = if on_conflict.as_deref() == Some("replace") {
        clash.as_ref().and_then(|e| e.get("id")).and_then(|v| v.as_str()).unwrap_or("").to_string()
    } else {
        studio_store::new_id()
    };
    if new_entry_id.is_empty() {
        return Err("replace needs the existing entry".into());
    }
    let mut asset_rows = Vec::new();
    let mut new_links = Vec::new();
    for link in &links {
        let aid = link.get("asset_id").and_then(|v| v.as_str()).unwrap_or("");
        let Some(asset) = find_id(&doc.assets, aid) else { continue };
        let key = asset.get("b2_key").and_then(|v| v.as_str()).unwrap_or("");
        if key.is_empty() {
            continue;
        }
        let new_asset_id = studio_store::new_id();
        let ext = key.rsplit('.').next().unwrap_or("bin");
        let new_key = format!("images/{new_asset_id}.{ext}");
        crate::aws_s3::block_on_copy(&ctx.app_data, "_studio", &project_id, key, &new_key)?;
        let mut row = asset.clone();
        row["id"] = json!(new_asset_id);
        row["project_id"] = json!(project_id);
        row["b2_key"] = json!(new_key);
        row["origin"] = json!("derived");
        row["meta"] = json!(stamp_meta_owner(&ctx.app_data, &project_id, &new_key));
        asset_rows.push(row);
        new_links.push(json!({
            "entry_id": new_entry_id,
            "asset_id": new_asset_id,
            "role": link.get("role").cloned().unwrap_or(json!("ref")),
            "slot": link.get("slot").cloned().unwrap_or(json!(0)),
        }));
    }
    let voice_id = if let Some(vid) = entry.get("voice_ref_asset_id").and_then(|v| v.as_str()) {
        if let Some(asset) = find_id(&doc.assets, vid) {
            let key = asset.get("b2_key").and_then(|v| v.as_str()).unwrap_or("");
            if !key.is_empty() {
                let new_asset_id = studio_store::new_id();
                let ext = key.rsplit('.').next().unwrap_or("bin");
                let new_key = format!("audio/{new_asset_id}.{ext}");
                crate::aws_s3::block_on_copy(&ctx.app_data, "_studio", &project_id, key, &new_key)?;
                let mut row = asset.clone();
                row["id"] = json!(new_asset_id);
                row["project_id"] = json!(project_id);
                row["b2_key"] = json!(new_key);
                asset_rows.push(row);
                Some(new_asset_id)
            } else { None }
        } else { None }
    } else { None };
    let now = studio_store::now_iso();
    let row = json!({
        "id": new_entry_id,
        "project_id": project_id,
        "kind": kind,
        "name": name,
        "summary": entry.get("summary").cloned().unwrap_or(Value::Null),
        "doc": entry.get("doc").cloned().unwrap_or(json!({})),
        "identity_line": entry.get("identity_line").cloned().unwrap_or(Value::Null),
        "voice_ref_asset_id": voice_id,
        "library_entry_id": library_id,
        "status": "confirmed",
        "version": 1,
        "created_at": now,
        "updated_at": now,
    });
    write_project_rows(&ctx.app_data, &project_id, &mut project, &new_entry_id, row, asset_rows, new_links, on_conflict.as_deref() == Some("replace"))?;
    let fresh = read_project(&ctx.app_data, &project_id)?;
    let entries = fresh.get("tables").and_then(|t| t.get("bible_entries")).and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let saved = find_id(&entries, &new_entry_id).cloned().unwrap_or(json!({}));
    serde_json::to_string_pretty(&saved).map_err(|e| e.to_string())
}

/* ── helpers ────────────────────────────────────────────────────────────── */

fn arg_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(|s| s.to_string()).filter(|s| !s.is_empty())
}

fn req_str(args: &Value, key: &str) -> Result<String, String> {
    arg_str(args, key).ok_or_else(|| format!("{key} is required"))
}

fn find_id<'a>(rows: &'a [Value], id: &str) -> Option<&'a Value> {
    rows.iter().find(|r| r.get("id").and_then(|v| v.as_str()) == Some(id))
}

fn cover_of(doc: &StudioDoc, preset_id: &str) -> Value {
    doc.prompt_preset_samples.iter().find(|s| {
        s.get("preset_id").and_then(|v| v.as_str()) == Some(preset_id)
            && s.get("role").and_then(|v| v.as_str()) == Some("cover")
    }).cloned().unwrap_or(Value::Null)
}

fn samples_of(ctx: &Ctx, doc: &StudioDoc, preset_id: &str) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    for s in &doc.prompt_preset_samples {
        if s.get("preset_id").and_then(|v| v.as_str()) != Some(preset_id) {
            continue;
        }
        let aid = s.get("asset_id").and_then(|v| v.as_str()).unwrap_or("");
        let asset = find_id(&doc.assets, aid);
        let key = asset.and_then(|a| a.get("b2_key")).and_then(|v| v.as_str()).unwrap_or("");
        let media = if key.is_empty() { Value::Null } else { studio_store::media_location(&ctx.app_data, "_studio", key)? };
        out.push(json!({"sample": s, "asset": asset, "media": media}));
    }
    Ok(out)
}

fn referenced(doc: &StudioDoc, asset_id: &str) -> bool {
    let sample = doc.prompt_preset_samples.iter().any(|s| s.get("asset_id").and_then(|v| v.as_str()) == Some(asset_id));
    let bible = doc.library_bible_assets.iter().any(|s| s.get("asset_id").and_then(|v| v.as_str()) == Some(asset_id));
    let voice = doc.library_bible_entries.iter().any(|e| e.get("voice_ref_asset_id").and_then(|v| v.as_str()) == Some(asset_id));
    sample || bible || voice
}

fn content_type_of(key: &str) -> &'static str {
    match key.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

fn classify_bytes(path: &Path) -> Result<&'static str, String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut head = [0u8; 16];
    let n = file.read(&mut head).map_err(|e| e.to_string())?;
    let b = &head[..n];
    let image = b.starts_with(&[0x89, b'P', b'N', b'G'])
        || b.starts_with(&[0xFF, 0xD8, 0xFF])
        || b.starts_with(b"GIF8")
        || (b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP");
    let video = (b.len() >= 8 && &b[4..8] == b"ftyp")
        || b.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]);
    let ext_image = matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif");
    let ext_video = matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "webm" | "mkv");
    if image && ext_image {
        return Ok("image");
    }
    if video && ext_video {
        return Ok("video");
    }
    Err("only image and video files can be samples".into())
}

fn ingest_file(ctx: &Ctx, path: &Path) -> Result<(String, String, u64), String> {
    let kind = classify_bytes(path)?;
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("bin").to_ascii_lowercase();
    let id = studio_store::new_id();
    let folder = if kind == "video" { "videos" } else { "images" };
    let key = format!("{folder}/{id}.{ext}");
    let dest = ctx.local().join("_studio").join("media").join(&key);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::copy(path, &dest).map_err(|e| e.to_string())?;
    let len = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    if crate::aws_s3::active_at(&ctx.app_data)?.is_some() {
        crate::aws_s3::block_on_publish(&ctx.app_data, "_studio", &key, &dest)?;
        let _ = std::fs::remove_file(&dest);
    }
    Ok((kind.into(), key, len))
}

fn copy_asset_into_studio(ctx: &Ctx, asset_id: &str) -> Result<(String, String, u64), String> {
    let (owner, asset) = find_any_asset(ctx, asset_id).ok_or_else(|| format!("no asset {asset_id}"))?;
    let key = asset.get("b2_key").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if key.is_empty() {
        return Err("that asset has no media key".into());
    }
    let kind = asset.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let kind = if kind == "render" { "video" } else if kind == "frame" { "image" } else { kind };
    if kind != "image" && kind != "video" {
        return Err("only image and video files can be samples".into());
    }
    if owner == "_studio" {
        let len = asset.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
        return Ok((kind.into(), key, len));
    }
    let ext = key.rsplit('.').next().unwrap_or("bin");
    let folder = if kind == "video" { "videos" } else { "images" };
    let new_key = format!("{folder}/{}.{ext}", studio_store::new_id());
    crate::aws_s3::block_on_copy(&ctx.app_data, &owner, "_studio", &key, &new_key)?;
    Ok((kind.into(), new_key, asset.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0)))
}

fn copy_project_asset(ctx: &Ctx, project_id: &str, asset: &Value) -> Result<Option<Value>, String> {
    let key = asset.get("b2_key").and_then(|v| v.as_str()).unwrap_or("");
    if key.is_empty() {
        return Ok(None);
    }
    let id = studio_store::new_id();
    let ext = key.rsplit('.').next().unwrap_or("bin");
    let folder = match asset.get("kind").and_then(|v| v.as_str()).unwrap_or("") {
        "video" | "render" => "videos",
        "audio" => "audio",
        _ => "images",
    };
    let new_key = format!("{folder}/{id}.{ext}");
    crate::aws_s3::block_on_copy(&ctx.app_data, project_id, "_studio", key, &new_key)?;
    let mut row = asset.clone();
    row["id"] = json!(id);
    row["project_id"] = Value::Null;
    row["b2_key"] = json!(new_key);
    row["origin"] = json!("derived");
    row["source_job_id"] = Value::Null;
    row["meta"] = json!(stamp_meta(&ctx.app_data, &new_key));
    Ok(Some(row))
}

fn find_any_asset(ctx: &Ctx, id: &str) -> Option<(String, Value)> {
    if let Ok(doc) = studio_store::load_studio(&ctx.local()) {
        if let Some(a) = find_id(&doc.assets, id) {
            return Some(("_studio".into(), a.clone()));
        }
    }
    let Ok(ids) = crate::localstore::project_ids_in(&ctx.local()) else { return None };
    for pid in ids {
        let Ok(doc) = read_project(&ctx.app_data, &pid) else { continue };
        let assets = doc.get("tables").and_then(|t| t.get("assets")).and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if let Some(a) = find_id(&assets, id) {
            return Some((pid, a.clone()));
        }
    }
    None
}

fn read_project(app_data: &Path, project_id: &str) -> Result<Value, String> {
    let _ = crate::localstore::storage_owner(project_id)?;
    let path = app_data.join("local").join(project_id).join("project.json");
    let text = std::fs::read_to_string(&path).map_err(|_| format!("no local project {project_id}"))?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn apply_to_scene(app_data: &Path, project_id: &str, scene_id: &str, preset: &Value, mode: &str) -> Result<(), String> {
    let _ = crate::localstore::storage_owner(project_id)?;
    let dir = app_data.join("local").join(project_id);
    let path = dir.join("project.json");
    let _lock = crate::filelock::FileLock::acquire(&dir.join("project.json.lock"))?;
    let text = std::fs::read_to_string(&path).map_err(|_| format!("no local project {project_id}"))?;
    let mut doc: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let prompt = preset.get("prompt").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let preset_id = preset.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let tables = doc.get_mut("tables").and_then(|t| t.as_object_mut()).ok_or("project has no tables")?;
    let scenes = tables.get_mut("scenes").and_then(|v| v.as_array_mut()).ok_or("project has no scenes")?;
    let scene = scenes.iter_mut().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(scene_id))
        .ok_or_else(|| format!("no scene {scene_id}"))?;
    let current = scene.get("scene_prompt").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let next = if mode == "append" && !current.trim().is_empty() {
        format!("{}\n{prompt}", current.trim())
    } else {
        prompt
    };
    scene["scene_prompt"] = json!(next);
    let mut meta = scene.get("meta").cloned().unwrap_or(json!({}));
    if let Some(obj) = meta.as_object_mut() {
        obj.insert("prompt_preset_id".into(), json!(preset_id));
    } else {
        meta = json!({"prompt_preset_id": preset_id});
    }
    scene["meta"] = meta;
    if let Some(blocks) = tables.get_mut("generation_blocks").and_then(|v| v.as_array_mut()) {
        for b in blocks.iter_mut() {
            if b.get("status").and_then(|v| v.as_str()) != Some("generated") {
                continue;
            }
            let hit = b.get("scene_ids").and_then(|v| v.as_array()).map(|ids| {
                ids.iter().any(|id| id.as_str() == Some(scene_id))
            }).unwrap_or(false);
            if hit {
                b["status"] = json!("stale");
            }
        }
    }
    let rev = doc.get("revision").and_then(|v| v.as_u64()).unwrap_or(0);
    doc["revision"] = json!(rev + 1);
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
    crate::filelock::atomic_write(&path, &bytes)
}

fn write_project_rows(
    app_data: &Path,
    project_id: &str,
    project: &mut Value,
    entry_id: &str,
    row: Value,
    assets: Vec<Value>,
    links: Vec<Value>,
    replace: bool,
) -> Result<(), String> {
    let dir = app_data.join("local").join(project_id);
    let path = dir.join("project.json");
    let _lock = crate::filelock::FileLock::acquire(&dir.join("project.json.lock"))?;
    // Re-read under the lock so a save the app made is not buried.
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    *project = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let tables = project.as_object_mut().ok_or("project is not an object")?
        .entry("tables").or_insert(json!({}));
    let tables = tables.as_object_mut().ok_or("tables is not an object")?;
    let entries = tables.entry("bible_entries").or_insert(json!([])).as_array_mut().ok_or("bible_entries")?;
    if replace {
        if let Some(old) = entries.iter_mut().find(|e| e.get("id").and_then(|v| v.as_str()) == Some(entry_id)) {
            *old = row;
        } else {
            entries.push(row);
        }
        if let Some(links_arr) = tables.get_mut("bible_assets").and_then(|v| v.as_array_mut()) {
            links_arr.retain(|l| l.get("entry_id").and_then(|v| v.as_str()) != Some(entry_id));
        }
    } else {
        entries.push(row);
    }
    let assets_arr = tables.entry("assets").or_insert(json!([])).as_array_mut().ok_or("assets")?;
    for a in assets {
        assets_arr.push(a);
    }
    let links_arr = tables.entry("bible_assets").or_insert(json!([])).as_array_mut().ok_or("bible_assets")?;
    for l in links {
        links_arr.push(l);
    }
    let rev = project.get("revision").and_then(|v| v.as_u64()).unwrap_or(0);
    project["revision"] = json!(rev + 1);
    let bytes = serde_json::to_vec_pretty(project).map_err(|e| e.to_string())?;
    crate::filelock::atomic_write(&path, &bytes)
}

fn stamp_meta(app_data: &Path, key: &str) -> Value {
    stamp_meta_owner(app_data, "_studio", key)
}

fn stamp_meta_owner(app_data: &Path, owner: &str, key: &str) -> Value {
    match crate::aws_s3::active_at(app_data) {
        Ok(Some(ready)) => json!({
            "storage": "s3",
            "s3_bucket": ready.bucket,
            "s3_uri": format!("s3://{}/{owner}/{key}", ready.bucket),
        }),
        _ => json!({}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> (Ctx, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "qamba-mcp-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(dir.join("local")).unwrap();
        (Ctx { app_data: dir.clone() }, dir)
    }

    fn call(ctx: &Ctx, method: &str, params: Value) -> Value {
        let raw = serde_json::to_string(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})).unwrap();
        let line = handle_message(ctx, &raw).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    #[test]
    fn protocol_bytes_carry_only_the_message() {
        let body = r#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
        let line = encode(Framing::Lines, body);
        assert_eq!(line, format!("{body}\n").into_bytes());
        assert!(!String::from_utf8_lossy(&line).contains("qamba-mcp"));
        let framed = encode(Framing::Headers, body);
        let text = String::from_utf8(framed).unwrap();
        assert!(text.starts_with("Content-Length:"));
        assert!(text.ends_with(body));
        assert!(!text.to_lowercase().contains("stderr"));
    }

    #[test]
    fn tools_refuse_when_mcp_is_disabled_and_list_still_works() {
        let (ctx, dir) = ctx();
        let listed = call(&ctx, "tools/list", json!({}));
        let tools = listed["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 10);
        let refused = call(&ctx, "tools/call", json!({"name":"list_prompt_presets","arguments":{}}));
        let text = refused["result"]["content"][0]["text"].as_str().unwrap();
        assert!(refused["result"]["isError"].as_bool().unwrap());
        assert!(text.contains("disabled"), "{text}");
        studio_store::write_mcp(&ctx.local(), &studio_store::McpConfig { enabled: true }).unwrap();
        let ok = call(&ctx, "tools/call", json!({"name":"list_prompt_presets","arguments":{}}));
        assert_eq!(ok["result"]["isError"], json!(false));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn delete_needs_confirm_and_a_roundtrip_keeps_one_cover() {
        let (ctx, dir) = ctx();
        studio_store::write_mcp(&ctx.local(), &studio_store::McpConfig { enabled: true }).unwrap();
        let saved = call(&ctx, "tools/call", json!({
            "name": "save_prompt_preset",
            "arguments": {"name":"Rain","prompt":"wet glass","kind":"video","tags":["night"]}
        }));
        assert_eq!(saved["result"]["isError"], json!(false), "{saved}");
        let body: Value = serde_json::from_str(saved["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        let id = body["id"].as_str().unwrap().to_string();
        let denied = call(&ctx, "tools/call", json!({
            "name": "delete_prompt_preset",
            "arguments": {"preset_id": id}
        }));
        assert!(denied["result"]["isError"].as_bool().unwrap());
        assert!(denied["result"]["content"][0]["text"].as_str().unwrap().contains("confirm"));
        let doc = studio_store::load_studio(&ctx.local()).unwrap();
        assert_eq!(doc.prompt_presets.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn applying_to_a_scene_writes_the_prompt_and_marks_blocks_stale() {
        let (ctx, dir) = ctx();
        studio_store::write_mcp(&ctx.local(), &studio_store::McpConfig { enabled: true }).unwrap();
        let project = "11111111-1111-4111-8111-111111111111";
        let scene = "22222222-2222-4222-8222-222222222222";
        let pdir = ctx.local().join(project);
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(pdir.join("project.json"), serde_json::to_vec(&json!({
            "version": 1,
            "project_id": project,
            "revision": 3,
            "tables": {
                "scenes": [{"id": scene, "scene_prompt": "old", "meta": {}}],
                "generation_blocks": [
                    {"id": "b1", "status": "generated", "scene_ids": [scene]},
                    {"id": "b2", "status": "planned", "scene_ids": [scene]}
                ]
            }
        })).unwrap()).unwrap();
        call(&ctx, "tools/call", json!({
            "name": "save_prompt_preset",
            "arguments": {"name":"Push","prompt":"slow push in","kind":"video"}
        }));
        let doc = studio_store::load_studio(&ctx.local()).unwrap();
        let pid = doc.prompt_presets[0]["id"].as_str().unwrap();
        let applied = call(&ctx, "tools/call", json!({
            "name": "apply_prompt_preset",
            "arguments": {"preset_id": pid, "target": "scene", "project_id": project, "scene_id": scene, "mode": "replace"}
        }));
        assert_eq!(applied["result"]["isError"], json!(false), "{applied}");
        let fresh: Value = serde_json::from_str(&std::fs::read_to_string(pdir.join("project.json")).unwrap()).unwrap();
        assert_eq!(fresh["tables"]["scenes"][0]["scene_prompt"], "slow push in");
        assert_eq!(fresh["tables"]["scenes"][0]["meta"]["prompt_preset_id"], pid);
        assert_eq!(fresh["tables"]["generation_blocks"][0]["status"], "stale");
        assert_eq!(fresh["tables"]["generation_blocks"][1]["status"], "planned");
        assert!(fresh["revision"].as_u64().unwrap() > 3);
        let closed = call(&ctx, "tools/call", json!({
            "name": "apply_prompt_preset",
            "arguments": {"preset_id": pid, "target": "composer"}
        }));
        assert!(closed["result"]["isError"].as_bool().unwrap());
        assert!(closed["result"]["content"][0]["text"].as_str().unwrap().to_lowercase().contains("open"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_notification_produces_no_stdout_line() {
        let (ctx, dir) = ctx();
        let raw = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        assert!(handle_message(&ctx, raw).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
