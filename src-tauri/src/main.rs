// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Package 8a-2: `--mcp` は GUI を開かず MCP サイドカーへ委譲する
    if std::env::args().any(|a| a == "--mcp") {
        std::process::exit(cinematic_studio_ai_lib::run_mcp_sidecar());
    }
    cinematic_studio_ai_lib::run()
}
