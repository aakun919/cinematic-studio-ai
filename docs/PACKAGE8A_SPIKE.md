# Package 8a-0 スパイク結果 (2026-12-10, VM実測)

対象: MCP サイドカーの配布方式 (Node同梱 vs Bun compile) と ffprobe 同梱方法。
スパイク実装: `mcp/spike-server.ts` (stdio JSON-RPC 最小サーバー、core の
`parseProjectFile` を実呼び出し)。測定環境: VM (Linux x86_64, 共有CPUのため
絶対値は参考、方式間の相対比較が主目的)。Bun 1.4.4 / Node v24.22.1。

## サイズ

| 方式 | 成果物 | サイズ |
|---|---|---|
| Bun compile (linux-x64) | 単一バイナリ | 105 MB |
| Bun compile (darwin-arm64, VMからクロスコンパイル) | 単一バイナリ (Mach-O arm64) | 86 MB |
| Node同梱 | node バイナリ 122 MB + 束ねJS 2.7 KB | 約 122 MB |

束ねJSは現スパイク時点の値で、8a-2 本実装でも数百KB級に収まる見込み。
支配項はランタイム本体で、Bun の方が小さい。

## 起動時間 (プロセス起動 → initialize 応答、11回)

| 方式 | 初回 | 中央値 (2回目以降) | 最小 |
|---|---|---|---|
| Bun compile | 192 ms | 97 ms | 30 ms |
| Node + 束ねJS | 428 ms | 360 ms | 232 ms |
| Node + strip-types 直接実行 | 781 ms | 716 ms | 522 ms |

Bun compile が Node同梱より約3.7倍速い。機能確認: Bun バイナリ経由で
`project_validate` が ProjectFile v2 を検証しクリップ数を正しく返した。

## 判定

**Bun compile を採用する。** 理由: サイズ・起動時間とも優位で、VM から
darwin-arm64 へクロスコンパイルできるため Mac 側は署名 (ad-hoc、
whisper-cli と同じ扱い) と実機確認だけになる。Node同梱は配布物が
「ランタイム + JS」の2点管理になり、利点が見当たらない。
8a-2 では `bun build --compile --target=bun-darwin-arm64` で
`src-tauri/binaries/cinematic-mcp-aarch64-apple-darwin` を生成し、
`bundle.externalBin` へ追加する。アプリ本体 `--mcp` 委譲は設計どおり。

注意: Bun バイナリの macOS 実機起動・署名可否は未検証 (Mac受入で確認)。
Node API 互換は `node:readline` / `node:fs` 等の基本APIに限定して使う。

## ffprobe 同梱方法

- VM のシステム ffprobe (8.1.2) は共有ライブラリ191件依存の GPL ビルドで、
  そのまま同梱できない。**プラットフォーム別の静的ビルドを SHA-256
  ピン留めで取得**する: Linux は johnvansickle 静的ビルド、macOS は
  evermeet.cx / osxexperts の静的ビルド、BtbN の LGPL ビルドも候補。
  probe 用途では GPL 部品 (libx264 等) は不要なので LGPL ビルドを優先し、
  8b のエンコード要件は別途判定する。
- 配置は whisper-cli と同じ型: `src-tauri/binaries/ffprobe-<target-triple>`、
  `bundle.externalBin` へ追加、解決順は 環境変数 → 実行ファイル同階層 →
  開発時フォールバック (binaries/) → PATH (`resolve_sidecar_path` を一般化)。
- 取得スクリプトは `scripts/build-whisper-macos.sh` と同じ形で
  `scripts/fetch-ffprobe.sh` として作り、URL とハッシュを固定する。
- probe 出力の実測 (testsrc2 + sine の2秒 MP4): `format.duration`、
  stream ごとの `codec_type` / `codec_name` / `width` / `height` /
  `avg_frame_rate` / `sample_rate` が `media_probe` の必要項目
  (尺・解像度・音声有無・fps) を満たすことを確認済み。

## 8a-1 コア抽出 (第一段階) の到達点

- `src/core/` へ抽出: types / projectFile / subtitles / subtitleStyle /
  ducking / scriptAlign / musicSync / beatDetect / snapTargets /
  interpolation / exportPlan / analysisImport / wavEncode / frameState、
  および audioEngine・audioMixdown の純粋計画部
  (`audioPlan.ts` / `audioMixdownPlan.ts`)。Web Audio ラッパーと
  OfflineAudioContext 描画は utils 側に残置。
- 旧 `src/types.ts` と `src/utils/*.ts` は再輸出シムとして互換維持。
- `MediaItem.sourcePath` (任意) を追加し、保存往復と不正型の除去を
  `coreBoundary.test.ts` で固定。core の React・ブラウザAPI非依存も
  同テストがソース走査で検査する。
- 回帰: テスト 202 件全通過 (抽出前 199 + 境界3)、oxlint 0、build 成功。
- 次段階: `store.ts` reducer の編集系アクション抽出 (8a-1 後半)。
