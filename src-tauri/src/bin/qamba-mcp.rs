//! Stdio MCP binary. The protocol loop lives in the library so `cargo test`
//! can drive it without spawning a process.
fn main() {
    if let Err(e) = qamba_studio_desktop_lib::qamba_mcp::run() {
        eprintln!("qamba-mcp: {e}");
        std::process::exit(1);
    }
}
