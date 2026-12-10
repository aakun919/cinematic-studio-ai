#!/usr/bin/env bash
# ffprobe 静的ビルドを SHA-256 ピン留めで取得し、
# src-tauri/binaries/ffprobe-<target-triple> へ配置する (Package 8a-2)。
# 使い方: bash scripts/fetch-ffprobe.sh [target-triple]
#   target-triple 省略時はホスト環境から判定する。
#
# 入手元とピン (2026-12-10 実測で固定):
# - linux x86_64: BtbN FFmpeg-Builds (LGPL) の日付タグ
#   autobuild-2026-12-09-12-43 / ffmpeg n8.1.4
# - macos arm64: ffmpeg.martin-riedl.de の版固定 URL / FFmpeg 9.1
#   (GPL 部品を含むビルド。ffprobe は別プロセス実行のため
#    アプリ本体とは分離されるが、配布時のライセンス表記は
#    Mac 受入で最終確認する)
# 上流が差し替わるとハッシュ照合で失敗する。その場合は入手元で
# 新しい版を確認し、URL とハッシュを更新すること。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TRIPLE="${1:-}"

if [ -z "${TRIPLE}" ]; then
  OS="$(uname -s)"
  ARCH="$(uname -m)"
  case "${OS}-${ARCH}" in
    Darwin-arm64) TRIPLE="aarch64-apple-darwin" ;;
    Linux-x86_64) TRIPLE="x86_64-unknown-linux-gnu" ;;
    *) echo "未対応のホスト環境です: ${OS}-${ARCH} (target-triple を明示してください)" >&2; exit 1 ;;
  esac
fi

case "${TRIPLE}" in
  x86_64-unknown-linux-gnu)
    URL="https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-09-12-43/ffmpeg-n8.1.4-6-gb017be31ff-linux64-lgpl-8.1.tar.xz"
    SHA256="334bdbb655b5ecdd85bfeeda8881c279f8f483d897e9d448f102488974ecd52c"
    ARCHIVE="ffprobe.tar.xz"
    ;;
  aarch64-apple-darwin)
    URL="https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip"
    SHA256="6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd"
    ARCHIVE="ffprobe.zip"
    ;;
  *)
    echo "未対応の target-triple です: ${TRIPLE}" >&2
    exit 1
    ;;
esac

DEST="${ROOT}/src-tauri/binaries/ffprobe-${TRIPLE}"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

echo "== ffprobe を取得: ${URL} =="
curl -fL --max-time 600 -o "${WORK}/${ARCHIVE}" "${URL}"

echo "== SHA-256 照合 =="
ACTUAL="$(shasum -a 256 "${WORK}/${ARCHIVE}" | awk '{print $1}')"
if [ "${ACTUAL}" != "${SHA256}" ]; then
  echo "ハッシュ不一致: expected ${SHA256} / actual ${ACTUAL}" >&2
  echo "上流が差し替わっている可能性があります。入手元で版を確認してピン留めを更新してください" >&2
  exit 1
fi

echo "== 展開と配置 =="
mkdir -p "$(dirname "${DEST}")"
if [ "${ARCHIVE}" = "ffprobe.tar.xz" ]; then
  # アーカイブ全体 (ffmpeg/ffplay/文書) は展開せず ffprobe だけ取り出す
  tar -xJf "${WORK}/${ARCHIVE}" -C "${WORK}" --wildcards '*/bin/ffprobe'
  FOUND="$(find "${WORK}" -name ffprobe -type f | head -1)"
else
  unzip -o -q "${WORK}/${ARCHIVE}" -d "${WORK}"
  FOUND="${WORK}/ffprobe"
fi
if [ -z "${FOUND}" ] || [ ! -f "${FOUND}" ]; then
  echo "アーカイブ内に ffprobe が見つかりません" >&2
  exit 1
fi
cp "${FOUND}" "${DEST}"
chmod +x "${DEST}"

if [ "$(uname -s)" = "Darwin" ]; then
  codesign --force --sign - "${DEST}"
fi

echo "== 配置完了 =="
ls -lh "${DEST}"
