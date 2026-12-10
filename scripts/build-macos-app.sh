#!/usr/bin/env bash
# Cinematic Studio AI の macOS アプリ (.app) をビルドする。
# 使い方: bash scripts/build-macos-app.sh
# 前提: Node.js, Rust (rustup), Xcode Command Line Tools
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

echo "== 依存関係 =="
npm ci

if [ ! -f "src-tauri/binaries/whisper-cli-aarch64-apple-darwin" ]; then
  echo "== whisper.cpp サイドカーが無いためビルドします =="
  bash scripts/build-whisper-macos.sh
fi

if [ ! -f "src-tauri/icons/icon.icns" ]; then
  echo "== アイコン (icns/ico) を生成します =="
  npx tauri icon src-tauri/icons/icon.png
fi

echo "== Tauri ビルド =="
# DMG 作成は Finder の AppleScript を使うため、SSH 等の非 GUI セッションでは
# タイムアウトして失敗する (2026-12-10 実測)。アプリ本体 (.app) だけを
# 作る。DMG が必要な場合は GUI セッションで
#   npm run tauri:build -- --bundles dmg
# を実行する。
npm run tauri:build -- --bundles app

APP="$(find src-tauri/target/release/bundle -name '*.app' -maxdepth 3 | head -1)"
echo "== 完了 =="
if [ -n "${APP}" ]; then
  ls -lh "${APP}"
  du -sh "${APP}"
  echo "アプリ: ${APP}"
else
  echo "警告: .app が見つかりませんでした。src-tauri/target/release/bundle を確認してください"
fi

cat <<'NOTE'

署名について (個人利用):
- ad-hoc 署名のアプリは自分の Mac ではそのまま起動できます。
- Gatekeeper に止められた場合は、アプリを右クリック→「開く」を選ぶか、
  次のコマンドで検疫属性を外してください:
    xattr -dr com.apple.quarantine "/Applications/Cinematic Studio AI.app"
- 他の Mac へ配布する場合は Developer ID 署名 + 公証 (年 99 ドル) が必要です。
NOTE
