#!/usr/bin/env bash
# whisper.cpp サイドカー (whisper-cli) を macOS arm64 向けにビルドし、
# src-tauri/binaries/whisper-cli-aarch64-apple-darwin へ配置する。
# 使い方: bash scripts/build-whisper-macos.sh
set -euo pipefail

WHISPER_TAG="v1.9.6"   # VM 実測で固定したタグ (commit 96ec4d9)
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${ROOT}/.whisper-build"
DEST="${ROOT}/src-tauri/binaries/whisper-cli-aarch64-apple-darwin"

echo "== whisper.cpp ${WHISPER_TAG} を取得 =="
if [ ! -d "${WORK}/whisper.cpp/.git" ]; then
  mkdir -p "${WORK}"
  git clone --depth 1 --branch "${WHISPER_TAG}" https://github.com/ggml-org/whisper.cpp.git "${WORK}/whisper.cpp"
fi
cd "${WORK}/whisper.cpp"
git rev-parse HEAD

echo "== Metal 有効で Release ビルド =="
cmake -B build -DCMAKE_BUILD_TYPE=Release -DGGML_METAL=ON \
  -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON
cmake --build build -j"$(sysctl -n hw.ncpu)" --target whisper-cli

echo "== 配置と ad-hoc 署名 =="
mkdir -p "$(dirname "${DEST}")"
cp build/bin/whisper-cli "${DEST}"
# Tauri の署名前にサイドカーを事前署名する (tauri#11992 対策)
codesign --force --sign - "${DEST}"

echo "== 確認 =="
"${DEST}" --help 2>&1 | head -3 || true
ls -lh "${DEST}"
file "${DEST}"
echo "完了: ${DEST}"
