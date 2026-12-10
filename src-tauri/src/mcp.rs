// MCP サイドカー委譲 (Package 8a-2)
//
// アプリバイナリを `--mcp` 付きで起動すると、GUI を開かずに
// cinematic-mcp サイドカー (Bun compile 単一バイナリ) へ stdio を
// そのまま渡して終了コードを返す。入口を1つにするための委譲で、
// MCP の実体は mcp/server.ts (TypeScript コア共有) 側にある。

use std::path::PathBuf;
use std::process::{Command, Stdio};

fn target_triple() -> &'static str {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "aarch64-apple-darwin"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "x86_64-apple-darwin"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "x86_64-unknown-linux-gnu"
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        "aarch64-unknown-linux-gnu"
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "x86_64-pc-windows-msvc"
    } else {
        "unknown"
    }
}

/// cinematic-mcp サイドカーの場所を解決する。
/// 順序: 環境変数 CINEMATIC_MCP_SIDECAR → 実行ファイルと同階層
/// (Tauri externalBin の配置先) → 開発時フォールバック
/// (src-tauri/binaries/cinematic-mcp-<target>)。
fn resolve_mcp_sidecar_path() -> PathBuf {
    if let Ok(p) = std::env::var("CINEMATIC_MCP_SIDECAR") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let exe_name = if cfg!(windows) {
        "cinematic-mcp.exe"
    } else {
        "cinematic-mcp"
    };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join(exe_name);
            if candidate.exists() {
                return candidate;
            }
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for name in [
        format!("cinematic-mcp-{}", target_triple()),
        "cinematic-mcp".to_string(),
    ] {
        let candidate = manifest.join("binaries").join(name);
        if candidate.exists() {
            return candidate;
        }
    }
    PathBuf::from(exe_name)
}

/// サイドカーを起動し、stdio を継承して終了コードを返す。
pub fn run_mcp_sidecar() -> i32 {
    let sidecar = resolve_mcp_sidecar_path();
    let mut child = match Command::new(&sidecar)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(child) => child,
        Err(e) => {
            eprintln!(
                "cinematic-mcp サイドカーを起動できませんでした: {} ({})。scripts/build-mcp-sidecar.sh で生成してください",
                e,
                sidecar.display()
            );
            return 1;
        }
    };
    match child.wait() {
        Ok(status) => status.code().unwrap_or(1),
        Err(e) => {
            eprintln!("cinematic-mcp サイドカーの終了待ちに失敗しました: {}", e);
            1
        }
    }
}
