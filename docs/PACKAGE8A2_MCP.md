# Package 8a-2 — MCP サーバー本体 (2026-12-10, VM 実装・検証済み)

設計書: `~/workspace/goals/cinematic-studio-ai/files/package-8-mcp-design.md` (8a)。
配布方式は 8a-0 スパイク (`docs/PACKAGE8A_SPIKE.md`) の判定どおり Bun compile。

## 構成

- `mcp/server.ts` — stdio JSON-RPC 2.0 (MCP)。依存ゼロ、Node 互換 API のみ
- `mcp/tools.ts` — ツール定義とハンドラ (15 ツール)
- `mcp/projectStore.ts` — フォルダ形式プロジェクト (project.json + media/ + .cinematic-lock)
- `mcp/editOps.ts` — 編集バッチの検証・原子適用・字幕操作
- `mcp/probe.ts` — ffprobe 解決と出力解析
- `mcp/roots.ts` / `mcp/errors.ts` — ルート制限と構造化エラー
- 編集規則は `src/core/editorCore.ts` (8a-1 後半で store.ts から抽出) の
  reducer を GUI と共有する。GUI の store.ts は Context 接続だけになった
- Tauri 側は `src-tauri/src/mcp.rs`: アプリバイナリ `--mcp` で
  cinematic-mcp サイドカーへ stdio 委譲。`bundle.externalBin` に
  cinematic-mcp と ffprobe を追加

## ツール一覧 (15)

| ツール | 内容 |
|---|---|
| cinematic_version | 版・ProjectFile 版・ルート・ffprobe 有無・開いているプロジェクト |
| project_list | ルート内のフォルダ形式プロジェクト一覧 |
| project_create | 新規作成して開く (既定トラック: Video 1 / Titles / Music) |
| project_open | 開く。他プロセス編集中は読み取り専用 |
| project_save | 原子的保存 (一時ファイル→rename)。移行時は project.earlier.json 退避 |
| project_close | 閉じてロック解放 (save 指定可) |
| timeline_read | トラック・クリップ・素材・字幕・解析結果。trackId / fromSec / toSec で部分取得、analyses は summary/full/none |
| media_probe | ffprobe で尺・解像度・音声有無・fps・コーデック |
| media_import | media/ へコピーして素材登録 (拡張子許可リスト・サイズ上限 2GiB 既定)。addToTimeline で配置も可 |
| edit_apply | 編集バッチ。op: add_clip / trim / split / move / remove / ripple_delete / duplicate / update_clip / add_transition / update_transition / delete_transition / set_keyframe / delete_keyframe。全体が undo 1ステップ、1件でも不正なら全体不適用 |
| edit_undo / edit_redo | バッチ単位の取り消し・やり直し |
| captions_add | タイムライン秒の cue 列を字幕クリップ化 (words はカラオケ用) |
| captions_update | 字幕のスタイル一括変更 (clipIds / sourceId / trackId=レーン一括)、text 変更、shiftSec 一律シフト |
| export_srt | 既存 clipsToSrt で SRT 書き出し |

エラーは `{code, message, details}` の構造化形式 (isError: true)。
主なコード: INVALID_ARGUMENT / NOT_FOUND / PATH_OUTSIDE_ROOTS /
PROJECT_LOCKED / PROJECT_NOT_FOUND / PROJECT_INVALID / NO_PROJECT_OPEN /
UNSAVED_CHANGES / OP_REJECTED / TRACK_LOCKED / UNSUPPORTED_MEDIA /
MEDIA_TOO_LARGE / FFPROBE_NOT_FOUND / PROBE_FAILED / NO_CAPTIONS。

## 安全設計の実装

- `CINEMATIC_MCP_ROOTS` (区切りは OS のパス区切り) 未設定・空・不在ルートは起動拒否
- 全パス引数は realpath でルート内判定。シンボリックリンク脱出も拒否。
  素材の取り込み元・probe 対象もルート内に限る (素材フォルダをルートへ
  含めて登録する運用)
- ロック `.cinematic-lock` (PID + 開始時刻)。生存中 PID のロックがあれば
  読み取り専用で開き、編集・保存を拒否。死んだ PID のロックは回収
- 保存は原子的。v1→v2 移行時は初回保存で project.earlier.json に旧内容を残す
- ネットワーク不使用。stdout は JSON-RPC 専用、診断は stderr

## 実測 (VM, Linux x86_64, Bun 1.4.4)

- Bun compile バイナリ: 105 MB (linux-x64) / 86 MB (darwin-arm64 クロスコンパイル)
- 起動時間 (起動→initialize 応答, 11回): 初回 109ms、中央値 88ms、最小 36ms
- ffprobe 静的ビルド: linux 136 MB (BtbN LGPL n8.1.4)、macos arm64 64 MB
  (martin-riedl 9.1、GPL 部品含む)。取得は `scripts/fetch-ffprobe.sh`
  (URL + SHA-256 ピン留め、照合失敗時は停止)
- サイドカー生成: `scripts/build-mcp-sidecar.sh [target-triple]`
  (macOS では ad-hoc 署名まで実行)

## 検証結果

- テスト 217 件全通過 (既存 202 + MCP 新規 15: プロトコル契約・ルート拒否・
  シンボリックリンク脱出・ロック競合/回収・移行退避・バッチ原子性・
  undo 1ステップ・字幕/SRT・E2E シナリオ)
- E2E: 作成→probe→取り込み→分割→字幕→SRT→保存→再オープンで
  ProjectFile 検証一致 (ffmpeg 生成素材)
- oxlint 0、vite build 成功、mcp/ の tsc strict 型チェック通過
- cargo check 通過。`--mcp` 委譲は mcp.rs 単体ハーネスで実測
  (環境変数上書き・binaries フォールバック・欠落時エラー終了 1)。
  VM の cargo build は GTK/WebKit 開発ライブラリ欠落でリンク不可
  (8a-2 以前からの環境要因。実ビルドは Mac 受入)

## Cline 登録手順 (Mac 受入用)

前提: Mac で `bash scripts/build-mcp-sidecar.sh` と
`bash scripts/fetch-ffprobe.sh` を実行し、`npm run tauri:build` で
アプリを生成済みであること (サイドカーは .app 内に同梱される)。

`cline_mcp_settings.json` へ追加する例:

```json
{
  "mcpServers": {
    "cinematic": {
      "command": "/Applications/Cinematic Studio AI.app/Contents/MacOS/cinematic-studio-ai",
      "args": ["--mcp"],
      "env": {
        "CINEMATIC_MCP_ROOTS": "/Users/ochiaiatsunori/CinematicProjects:/Users/ochiaiatsunori/Movies"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

- `CINEMATIC_MCP_ROOTS` にはプロジェクト置き場と、取り込む素材の
  フォルダを含める (ルート外の素材は取り込めない)
- サイドカー単体でも登録できる: command を
  `.../Contents/MacOS/cinematic-mcp` にし args は空にする
- 開発中は `bun run mcp/server.ts` でも同じ動作になる

## Mac 受入チェックリスト (未実施)

1. `bash scripts/build-mcp-sidecar.sh` → darwin-arm64 バイナリ生成と ad-hoc 署名
2. `bash scripts/fetch-ffprobe.sh` → ffprobe-aarch64-apple-darwin 配置
   (GPL 部品を含むビルドのため、配布時のライセンス表記をここで最終判断)
3. `npm run tauri:build` → .app 生成、サイドカー同梱確認
4. アプリ `--mcp` 起動で initialize 応答と cinematic_version 確認
5. Cline 登録 → project_create → media_import → edit_apply (split) →
   captions_add → project_save → GUI で開いて一致確認
6. GUI でプロジェクトを開いた状態での MCP 編集が読み取り専用になるか
   (現状 GUI はロックファイルを書かないため、GUI 側のロック書き込みは
   次段階の残課題。MCP 同士の競合は検証済み)
7. Bun バイナリの Gatekeeper 挙動 (ad-hoc 署名での起動可否)

## 設計書との差分・判断記録

- サイドカーは設計書本文の「Node + esbuild」ではなく、スパイク判定どおり
  Bun compile 単一バイナリ (設計書の代替案を採用)
- 素材取り込み元・probe 対象もルート内に制限した (書き込みだけでなく
  読み取りも含める安全側解釈)。素材フォルダをルートに含める運用で回避できる
- timeline_read の解析結果は既定 summary (件数のみ) とし、full で全量を返す
  (長尺対策。設計書の「必要ならページング」への対応)
- edit_apply に update_clip (色・変形・テキスト等の変更) を追加した
  (設計書の op 列挙には無いが、COMMIT_CLIP_CHANGE の公開として自然なため)
- JSON Schema の TS 型からの自動生成 (設計書の契約方針) は未実施。
  入力スキーマは手書きで、契約テストで固定している。生成導入は任意の次段階
- GUI 側のロック書き込みとフォルダ監視 (再読み込み促し) は未実施 (上記 6)
