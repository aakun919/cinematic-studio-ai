#!/usr/bin/env bash
# MCP サイドカー (cinematic-mcp) を Bun compile で単一バイナリ化し、
# src-tauri/binaries/cinematic-mcp-<target-triple> へ配置する (Package 8a-2)。
# 使い方: bash scripts/build-mcp-sidecar.sh [target-triple]
#   target-triple 省略時はホスト環境から判定する。
#   例: bash scripts/build-mcp-sidecar.sh aarch64-apple-darwin
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TRIPLE="${1:-}"

if [ -z "${TRIPLE}" ]; then
  OS="$(uname -s)"
  ARCH="$(uname -m)"
  case "${OS}-${ARCH}" in
    Darwin-arm64) TRIPLE="aarch64-apple-darwin" ;;
    Darwin-x86_64) TRIPLE="x86_64-apple-darwin" ;;
    Linux-x86_64) TRIPLE="x86_64-unknown-linux-gnu" ;;
    Linux-aarch64) TRIPLE="aarch64-unknown-linux-gnu" ;;
    *) echo "未対応のホスト環境です: ${OS}-${ARCH}" >&2; exit 1 ;;
  esac
fi

case "${TRIPLE}" in
  aarch64-apple-darwin) BUN_TARGET="bun-darwin-arm64" ;;
  x86_64-apple-darwin) BUN_TARGET="bun-darwin-x64" ;;
  x86_64-unknown-linux-gnu) BUN_TARGET="bun-linux-x64" ;;
  aarch64-unknown-linux-gnu) BUN_TARGET="bun-linux-arm64" ;;
  *) echo "未対応の target-triple です: ${TRIPLE}" >&2; exit 1 ;;
esac

DEST="${ROOT}/src-tauri/binaries/cinematic-mcp-${TRIPLE}"
mkdir -p "$(dirname "${DEST}")"

echo "== cinematic-mcp を ${BUN_TARGET} 向けにビルド =="
bun build --compile --target="${BUN_TARGET}" "${ROOT}/mcp/server.ts" --outfile "${DEST}"
chmod +x "${DEST}"

# macOS では Tauri の署名前にサイドカーを ad-hoc 署名する (whisper-cli と同じ扱い)
if [ "$(uname -s)" = "Darwin" ]; then
  codesign --force --sign - "${DEST}"
fi

echo "== 配置完了 =="
ls -lh "${DEST}"
