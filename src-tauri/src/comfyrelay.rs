//! ComfyUI's own editor, inside the Workflows tab.
//!
//! THE PROBLEM. ComfyUI answers 403 to any request carrying
//! `Sec-Fetch-Site: cross-site` (`create_origin_only_middleware`, read off the
//! pinned server.py), and a frame navigation from this app's page is exactly
//! that — so `<iframe src="http://127.0.0.1:8188">` loads a white box.
//! `--enable-cors-header` removes the check, but only for an engine WE start,
//! and a linked ComfyUI is a first-class setup here.
//!
//! WHAT THIS IS. A loopback relay that gives the editor an origin we can put
//! ONE page of our own on. The app frames `/__qamba/editor` (ours, answered
//! here); that page frames `/` — a SAME-ORIGIN navigation, which ComfyUI
//! allows by its own rule — and everything else is piped to the engine byte
//! for byte. So:
//!
//!   * NO HEADER IS REWRITTEN to get past ComfyUI's check. A cross-site
//!     request for anything but our own page reaches the engine as it was sent
//!     and is refused by the engine itself. The relay relaxes nothing.
//!   * the wrapper is same-origin with the editor, so it can call ComfyUI's
//!     public `app.loadGraphData` and read `app.graph.serialize()` — which is
//!     what "open this workflow" and "save it back" need, and what the
//!     separate window does with an injected script. Nothing is injected into
//!     ComfyUI's page here either: the wrapper reaches in from outside.
//!
//! THE TICKET IS THE ACCESS CONTROL FOR THE ONE PAGE WE SERVE. A loopback port
//! is reachable by every page in every browser on this machine; without the
//! ticket (a fresh uuid per app run, known only to this app's webview) the
//! wrapper answers 403, and its message handler ignores a message that does
//! not carry it.
//!
//! ONE REQUEST PER CONNECTION. The first request head decides whether a
//! connection is ours or the engine's, and after that the bytes are piped
//! blind — so a kept-alive connection could later carry a request for OUR page
//! straight to the engine. Each piped request is therefore sent with
//! `Connection: close` (a websocket upgrade excepted, which is one request by
//! construction). On loopback the extra connects cost nothing visible.
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::engine::comfy_window_url;

/// Tried first so the editor keeps ONE origin across launches: ComfyUI's
/// frontend keeps its open tabs and unsaved drafts in that origin's storage.
/// Taken (a second copy of the app, anything else) falls back to a port the OS
/// picks, which costs that memory and nothing else.
const PREFERRED_PORT: u16 = 8189;

/// A request head longer than this is not something ComfyUI's frontend sends.
const MAX_HEAD: usize = 64 * 1024;

const OURS: &str = "/__qamba/";

#[derive(Default)]
pub struct ComfyRelay {
    inner: Mutex<Option<Live>>,
}

#[derive(Clone)]
struct Live {
    port: u16,
    ticket: String,
    /// `host:port` of the engine. Re-read per connection, so linking a
    /// different ComfyUI repoints the relay without a second listener.
    upstream: String,
}

#[derive(Serialize)]
pub struct RelayInfo {
    /// `http://127.0.0.1:<port>` — the origin messages are exchanged with.
    origin: String,
    /// The page to frame.
    editor: String,
    /// Carried on every message to the wrapper, and checked on every reply.
    ticket: String,
}

/// Where the Workflows tab frames the editor. LOOPBACK ONLY, by the same rule
/// and the same function as the ComfyUI window: the URL comes from the webview.
#[tauri::command]
pub async fn comfy_relay(app: AppHandle, url: Option<String>) -> Result<RelayInfo, String> {
    let target = comfy_window_url(url.as_deref())?;
    let host = target.host_str().unwrap_or("127.0.0.1").to_string();
    let port = target.port_or_known_default().unwrap_or(8188);
    let upstream = format!("{host}:{port}");
    let live = ensure(&app, upstream).await?;
    let origin = format!("http://127.0.0.1:{}", live.port);
    Ok(RelayInfo {
        editor: format!("{origin}{OURS}editor?ticket={}", live.ticket),
        origin,
        ticket: live.ticket,
    })
}

fn current(app: &AppHandle) -> Result<Option<Live>, String> {
    let state = app.state::<ComfyRelay>();
    let cur = state.inner.lock().map_err(|_| "the editor relay state is poisoned")?.clone();
    Ok(cur)
}

async fn ensure(app: &AppHandle, upstream: String) -> Result<Live, String> {
    {
        let state = app.state::<ComfyRelay>();
        let mut cur = state.inner.lock().map_err(|_| "the editor relay state is poisoned")?;
        if let Some(live) = cur.as_mut() {
            live.upstream = upstream;
            return Ok(live.clone());
        }
    }
    let listener = match TcpListener::bind(("127.0.0.1", PREFERRED_PORT)).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("could not open a local port for the editor: {e}"))?,
    };
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let live = Live { port, ticket: uuid::Uuid::new_v4().to_string(), upstream };
    {
        let state = app.state::<ComfyRelay>();
        let mut cur = state.inner.lock().map_err(|_| "the editor relay state is poisoned")?;
        // Lost a race with another caller: theirs is serving, so ours is
        // dropped (which closes the listener) rather than running two.
        if let Some(existing) = cur.clone() {
            return Ok(existing);
        }
        *cur = Some(live.clone());
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else { continue };
            let Ok(Some(now)) = current(&app) else { continue };
            tauri::async_runtime::spawn(async move {
                // A closed tab mid-response lands here as a write error.
                let _ = serve(&now.ticket, &now.upstream, sock).await;
            });
        }
    });
    Ok(live)
}

/// One connection: ours, or the engine's.
async fn serve(ticket: &str, upstream: &str, mut sock: TcpStream) -> Result<(), String> {
    let (head, rest) = read_head(&mut sock).await?;
    let (method, target) = request_line(&head);

    if target.starts_with(OURS) {
        return own(ticket, &method, &target, &mut sock).await;
    }

    let mut up = match TcpStream::connect(upstream).await {
        Ok(u) => u,
        Err(_) => {
            return reply(&mut sock, 502, "text/plain; charset=utf-8",
                         b"ComfyUI is not answering. Start your engine, then reload.").await;
        }
    };
    up.write_all(&one_request(&head)).await.map_err(|e| e.to_string())?;
    if !rest.is_empty() {
        up.write_all(&rest).await.map_err(|e| e.to_string())?;
    }
    tokio::io::copy_bidirectional(&mut sock, &mut up).await.map_err(|e| e.to_string())?;
    Ok(())
}

/// The one page this relay serves itself.
async fn own(ticket: &str, method: &str, target: &str, sock: &mut TcpStream) -> Result<(), String> {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/__qamba/editor" {
        return reply(sock, 404, "text/plain; charset=utf-8", b"not found").await;
    }
    if method != "GET" {
        return reply(sock, 405, "text/plain; charset=utf-8", b"GET only").await;
    }
    let given = query.split('&').find_map(|kv| kv.strip_prefix("ticket=")).unwrap_or("");
    if given.is_empty() || given != ticket {
        return reply(sock, 403, "text/plain; charset=utf-8",
                     b"This page opens from the Qamba Studio app.").await;
    }
    reply(sock, 200, "text/html; charset=utf-8", wrapper_page(ticket).as_bytes()).await
}

/// Read up to the blank line. Returns the head (blank line included) and any
/// body bytes that arrived in the same reads.
async fn read_head(sock: &mut TcpStream) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(end) = find(&buf, b"\r\n\r\n") {
            let rest = buf.split_off(end + 4);
            return Ok((buf, rest));
        }
        if buf.len() > MAX_HEAD {
            return Err("request head too large".into());
        }
        let n = sock.read(&mut chunk).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("connection closed before a request arrived".into());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// (method, target) of the request line; empty strings for a line that is not
/// one, which then simply goes to the engine to be refused there.
fn request_line(head: &[u8]) -> (String, String) {
    let end = find(head, b"\r\n").unwrap_or(head.len());
    let line = String::from_utf8_lossy(&head[..end]);
    let mut it = line.split(' ');
    (it.next().unwrap_or("").to_string(), it.next().unwrap_or("").to_string())
}

fn header_name(line: &[u8]) -> String {
    let end = line.iter().position(|b| *b == b':').unwrap_or(0);
    String::from_utf8_lossy(&line[..end]).trim().to_ascii_lowercase()
}

/// The head as it goes to the engine: unchanged, except that a request which
/// is not a protocol upgrade asks for the connection to close after it. Works
/// on BYTES — a header value need not be UTF-8, and every other header has to
/// arrive exactly as the browser sent it (the engine's own origin check reads
/// `Host`, `Origin` and `Sec-Fetch-Site`).
fn one_request(head: &[u8]) -> Vec<u8> {
    let body = &head[..head.len().saturating_sub(4)]; // without the blank line
    let mut lines: Vec<&[u8]> = Vec::new();
    let mut at = 0;
    while at <= body.len() {
        let end = find(&body[at..], b"\r\n").map(|i| at + i).unwrap_or(body.len());
        lines.push(&body[at..end]);
        at = end + 2;
    }
    let upgrade = lines.iter().skip(1).any(|l| header_name(l) == "upgrade");
    let mut out = Vec::with_capacity(head.len() + 24);
    for (i, l) in lines.iter().enumerate() {
        if i > 0 && !upgrade
            && matches!(header_name(l).as_str(), "connection" | "keep-alive" | "proxy-connection")
        {
            continue;
        }
        out.extend_from_slice(l);
        out.extend_from_slice(b"\r\n");
    }
    if !upgrade {
        out.extend_from_slice(b"Connection: close\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out
}

async fn reply(sock: &mut TcpStream, status: u16, mime: &str, body: &[u8]) -> Result<(), String> {
    let reason = match status {
        200 => "OK", 403 => "Forbidden", 404 => "Not Found",
        405 => "Method Not Allowed", 502 => "Bad Gateway", _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len());
    sock.write_all(head.as_bytes()).await.map_err(|e| e.to_string())?;
    sock.write_all(body).await.map_err(|e| e.to_string())?;
    sock.shutdown().await.map_err(|e| e.to_string())
}

/// The wrapper: ComfyUI in a same-origin frame, and a message handler that
/// opens a staged workflow in it and hands the current graph back.
///
/// It uses ComfyUI's PUBLIC entry points only — `app.loadGraphData`, the
/// `/api/userdata` route the editor's own sidebar reads and writes, and
/// `graph.serialize()`, which is what the editor's own Save writes. Every
/// failure leaves the editor as it was and says so to the app.
fn wrapper_page(ticket: &str) -> String {
    // Data, not code: through the JSON encoder, like the window's script.
    let t = serde_json::to_string(ticket).unwrap_or_else(|_| "\"\"".into());
    format!(r#"<!doctype html>
<html><head><meta charset="utf-8"><title>ComfyUI</title>
<style>html,body{{margin:0;height:100%;background:#0b0d12}}
iframe{{border:0;width:100%;height:100%;display:block}}</style></head>
<body><iframe id="comfy" src="/" allow="clipboard-read; clipboard-write"></iframe>
<script>
(() => {{
  const T = {t};
  const frame = document.getElementById("comfy");
  const app = () => {{ try {{ return frame.contentWindow.app || null; }} catch (e) {{ return null; }} }};
  const ready = () => {{
    const a = app();
    return !!(a && a.graph && a.canvas && typeof a.loadGraphData === "function");
  }};
  const say = (m) => {{ try {{ parent.postMessage(Object.assign({{ qamba: T }}, m), "*"); }} catch (e) {{}} }};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const whenReady = async () => {{
    const began = Date.now();
    while (!ready()) {{
      if (Date.now() - began > 120000) throw new Error("ComfyUI did not finish loading");
      await sleep(250);
    }}
  }};
  const url = (file) => "/api/userdata/" + encodeURIComponent("workflows/" + file);
  const store = () => {{ try {{ return app().extensionManager.workflow || null; }} catch (e) {{ return null; }} }};
  // The workflow the editor has in front, by ITS own account, so Save writes
  // the tab the person is looking at rather than the one we last opened.
  const activeFile = () => {{
    try {{
      const w = store().activeWorkflow;
      const p = w && typeof w.path === "string" ? w.path : "";
      return p.startsWith("workflows/") ? p.slice(10) : "";
    }} catch (e) {{ return ""; }}
  }};

  const known = (file) => {{
    try {{
      const p = "workflows/" + file;
      return (store().workflows || []).find((w) => w && w.path === p && w.isPersisted) || null;
    }} catch (e) {{ return null; }}
  }};

  let current = "", settled = false, wanted = 0;
  const load = async (file) => {{
    const name = file.replace(/\.json$/, "");
    const r = await fetch(url(file));
    if (!r.ok) throw new Error("ComfyUI could not read " + file + " (" + r.status + ")");
    const graph = await r.json();
    // Opened AS THE FILE IT IS, by handing the editor its own record of it:
    // given only a name, an editor that has not listed the file yet opens an
    // unsaved copy ("name (2)") and a save then lands beside the original —
    // measured. So the list is refreshed and waited on; a bare name is the
    // fallback for an editor that exposes no list.
    let wf = known(file);
    if (!wf && store()) {{
      try {{ await store().syncWorkflows(); }} catch (e) {{}}
      for (let i = 0; i < 15 && !(wf = known(file)); i++) await sleep(200);
    }}
    await app().loadGraphData(graph, true, true, wf || name);
  }};
  // Startup restores the last document itself, and loading ours before that
  // lands means theirs replaces it. The editor has settled once ITS OWN
  // workflow list has a document in front — measured: without this wait a
  // save went to "Unsaved Workflow" with our graph in it. An editor that does
  // not expose the list gets a fixed pause instead.
  const whenSettled = async () => {{
    const began = Date.now();
    while (store() && !store().activeWorkflow && Date.now() - began < 10000) await sleep(200);
    await sleep(store() ? 300 : 700);
  }};
  const open = async (file) => {{
    const turn = ++wanted;
    try {{
      await whenReady();
      if (!settled) {{ await whenSettled(); settled = true; }}
      if (turn !== wanted) return;
      await load(file);
      // …and CHECKED rather than trusted: ours is open when the editor says
      // the document in front is this file. One more try, then it stands.
      await sleep(500);
      if (turn === wanted && store() && activeFile() !== file && known(file)) await load(file);
      if (turn !== wanted) return;
      current = file;
      say({{ ev: "opened", file }});
    }} catch (e) {{
      say({{ ev: "error", op: "open", file, message: String(e && e.message || e) }});
    }}
  }};
  const save = async (id) => {{
    try {{
      if (!ready()) throw new Error("ComfyUI is still loading");
      const a = app();
      const graph = (a.rootGraph || a.graph).serialize();
      const file = activeFile() || current;
      if (!file) throw new Error("open a workflow first");
      const r = await fetch(url(file) + "?overwrite=true", {{
        method: "POST", headers: {{ "Content-Type": "application/json" }},
        body: JSON.stringify(graph),
      }});
      if (!r.ok) throw new Error("ComfyUI could not write " + file + " (" + r.status + ")");
      say({{ ev: "saved", id, file, graph }});
    }} catch (e) {{
      say({{ ev: "error", op: "save", id, message: String(e && e.message || e) }});
    }}
  }};

  addEventListener("message", (e) => {{
    const m = e.data;
    if (e.source !== parent || !m || m.qamba !== T) return;
    if (m.op === "open" && typeof m.file === "string") void open(m.file);
    else if (m.op === "save") void save(m.id);
    else if (m.op === "ping") say({{ ev: ready() ? "ready" : "loading" }});
  }});
  whenReady().then(() => say({{ ev: "ready" }}), (e) => say({{ ev: "error", op: "load", message: String(e.message || e) }}));
}})();
</script></body></html>"#)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn a_piped_request_asks_for_one_request_per_connection_and_changes_nothing_else() {
        let head = b"GET /api/prompt HTTP/1.1\r\nHost: 127.0.0.1:8189\r\nConnection: keep-alive\r\n\
Origin: http://127.0.0.1:8189\r\nSec-Fetch-Site: same-origin\r\n\r\n";
        let out = String::from_utf8(one_request(head)).unwrap();
        assert!(out.starts_with("GET /api/prompt HTTP/1.1\r\n"), "{out}");
        // The engine's origin check reads these three; they arrive as sent.
        assert!(out.contains("Host: 127.0.0.1:8189\r\n"), "{out}");
        assert!(out.contains("Origin: http://127.0.0.1:8189\r\n"), "{out}");
        assert!(out.contains("Sec-Fetch-Site: same-origin\r\n"), "{out}");
        assert!(!out.contains("keep-alive"), "{out}");
        assert!(out.ends_with("Connection: close\r\n\r\n"), "{out}");
    }

    /// The relay's whole safety claim: it does not launder a cross-site
    /// request. The header that makes ComfyUI refuse one is passed through.
    #[test]
    fn a_cross_site_request_reaches_the_engine_marked_cross_site() {
        let head = b"GET / HTTP/1.1\r\nHost: 127.0.0.1:8189\r\nSec-Fetch-Site: cross-site\r\n\r\n";
        let out = String::from_utf8(one_request(head)).unwrap();
        assert!(out.contains("Sec-Fetch-Site: cross-site\r\n"), "{out}");
    }

    #[test]
    fn a_websocket_upgrade_keeps_its_connection_header() {
        let head = b"GET /ws?clientId=x HTTP/1.1\r\nHost: 127.0.0.1:8189\r\n\
Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
        let out = String::from_utf8(one_request(head)).unwrap();
        assert!(out.contains("Connection: Upgrade\r\n"), "{out}");
        assert!(!out.contains("Connection: close"), "{out}");
    }

    #[test]
    fn the_wrapper_carries_the_ticket_as_data() {
        let page = wrapper_page("a\";alert(1);//");
        assert!(page.contains(&serde_json::to_string("a\";alert(1);//").unwrap()));
        assert!(page.contains(r#"<iframe id="comfy" src="/""#));
        // Messages are checked for the ticket AND for coming from the parent.
        assert!(page.contains("e.source !== parent || !m || m.qamba !== T"));
    }

    async fn ask(port: u16, req: &str) -> String {
        let mut c = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        c.write_all(req.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        c.read_to_end(&mut out).await.unwrap();
        String::from_utf8_lossy(&out).into_owned()
    }

    /// Over real sockets: our page needs the ticket, and everything else is
    /// the engine's — with the body that arrived beside the head forwarded.
    #[tokio::test]
    async fn the_page_needs_the_ticket_and_the_rest_is_piped() {
        // A stand-in engine that echoes what it was sent.
        let engine = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let eport = engine.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = engine.accept().await else { continue };
                tokio::spawn(async move {
                    let (head, rest) = read_head(&mut s).await.unwrap();
                    let mut got = head; got.extend_from_slice(&rest);
                    let body = format!("ENGINE SAW:\n{}", String::from_utf8_lossy(&got));
                    let _ = reply(&mut s, 200, "text/plain", body.as_bytes()).await;
                });
            }
        });
        let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rport = relay.local_addr().unwrap().port();
        let upstream = format!("127.0.0.1:{eport}");
        tokio::spawn(async move {
            loop {
                let Ok((s, _)) = relay.accept().await else { continue };
                let up = upstream.clone();
                tokio::spawn(async move { let _ = serve("tick", &up, s).await; });
            }
        });

        let no = ask(rport, "GET /__qamba/editor HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(no.starts_with("HTTP/1.1 403"), "{no}");
        let wrong = ask(rport, "GET /__qamba/editor?ticket=nope HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(wrong.starts_with("HTTP/1.1 403"), "{wrong}");
        let yes = ask(rport, "GET /__qamba/editor?ticket=tick HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(yes.starts_with("HTTP/1.1 200") && yes.contains("<iframe id=\"comfy\""), "{yes}");
        let other = ask(rport, "GET /__qamba/else?ticket=tick HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(other.starts_with("HTTP/1.1 404"), "{other}");

        let piped = ask(rport, "POST /api/prompt HTTP/1.1\r\nHost: h\r\nContent-Length: 5\r\n\
Sec-Fetch-Site: cross-site\r\n\r\nhello").await;
        assert!(piped.contains("ENGINE SAW:\nPOST /api/prompt HTTP/1.1"), "{piped}");
        assert!(piped.contains("Sec-Fetch-Site: cross-site"), "{piped}");
        assert!(piped.contains("Connection: close"), "{piped}");
        assert!(piped.ends_with("hello"), "{piped}");
    }

    #[tokio::test]
    async fn a_dead_engine_is_said_rather_than_hung() {
        // A port nothing listens on: bind, read the number, drop.
        let dead = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rport = relay.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (s, _) = relay.accept().await.unwrap();
            let _ = serve("t", &format!("127.0.0.1:{dead}"), s).await;
        });
        let r = ask(rport, "GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(r.starts_with("HTTP/1.1 502"), "{r}");
    }
}
