# Cinematic Studio AI — Tauri 版と文字起こし内蔵 (Package 7b)

## 構成

- フロントエンド: 既存の React + Vite アプリ (`src/`)。Web 版としてもそのまま動く
  （Tauri API は `src/utils/transcription.ts` 内で動的 import する）
- バックエンド: `src-tauri/`（Rust）。シェルプラグインは使わず、サイドカーは
  Rust 側で `std::process` から起動する
- サイドカー: whisper.cpp の `whisper-cli`（タグ `v1.9.6`、commit `96ec4d9`）。
  `bundle.externalBin` で `binaries/whisper-cli` として同梱する
- モデル: 初回にダウンロードして `appDataDir()/models/` へ置く
  （macOS: `~/Library/Application Support/com.cinematicstudio.app/models/`）

## サイドカーの場所解決（Rust: `resolve_sidecar_path`）

1. 環境変数 `CINEMATIC_WHISPER_CLI`（開発・検証用）
2. 実行ファイルと同階層の `whisper-cli`（Tauri externalBin の配置先。
   macOS では `.app/Contents/MacOS/`）
3. 開発時フォールバック: `src-tauri/binaries/whisper-cli-<target-triple>`、
   次に `src-tauri/binaries/whisper-cli`
4. PATH 上の `whisper-cli`

## モデルカタログ（`src-tauri/src/models.rs`）

出典: Hugging Face `ggerganov/whisper.cpp` の LFS oid（2026-12-09 取得）。

| ID | ファイル | サイズ | SHA-256 |
|---|---|---|---|
| large-v3-turbo-q5_0（既定） | ggml-large-v3-turbo-q5_0.bin | 574,041,195 B | 39422170…a55ffa7e2 |
| large-v3-turbo | ggml-large-v3-turbo.bin | 1,624,555,275 B | 1fc70f77…e2bc69 |
| small | ggml-small.bin | 487,601,967 B | 1be3a9b2…a987b |

ダウンロードは `.part` へ Range 再開付きで書き、SHA-256 検証後に
アトミックにリネームする。検証失敗時は `.part` を削除してエラーにする。

## whisper-cli 起動フラグ（VM 実測に基づく）

```
whisper-cli -m <model> -f <wav> -l ja -t <threads> -dtw <preset> \
  -nfa -ojf -of <outbase> -pp -nth 0.6
```

- `-ojf`: トークンを JSON に含める（無印 `-oj` ではトークンが出ない）
- `-dtw`: トークン時刻 `t_dtw`（センチ秒。「出力された瞬間」に近い）。
  フロント側パーサーは [直前トークンの t_dtw, 自分の t_dtw] をスパンとして使う
- `-nfa`: flash attention 有効だと DTW が無効化されるため必須
- `--vad` は使わない: 有効時はトークン時刻が VAD 除去区間ぶん累積的に
  ずれることを v1.9.6 で実測したため。音楽区間の幻聴（「♪~」等）は
  パーサーが文字・数字を含まない cue を除去して抑える
- 進捗: stderr の `progress = N%` 行を優先し、無い場合は stdout の
  セグメント終端時刻 ÷ WAV 長で補う

## VM 実測（2026-12-09、Linux 4CPU、ggml-small-q5_1）

- narration.mp3（16.32 秒）: CER 3.23%（3/93）、処理 50.6 秒（実時間比 0.32 倍）
- DTW 時刻 vs WhisperX 強制アラインメント（90 文字一致）:
  [直前 t_dtw, 自分 t_dtw] 方式で平均絶対誤差 100.8ms、平均符号付き −94.9ms。
  既存 UI の DTW 補正 +75ms 適用後は平均絶対誤差 68.3ms、77/90 が 100ms 以内
- bgm.wav（音楽のみ）: VAD なしで「♪~」1 件（パーサーで除去され null）、
  VAD ありで 0 件だが時刻がずれるため不採用
- faster-whisper（Package 7 検討時）との比較: CER 6.45%、DTW 平均符号付き
  −75.2ms / 平均絶対 76.9ms（単語単位 71 件）。測定単位が異なるため厳密比較は不可

## Mac でのビルド手順

```bash
bash scripts/build-macos-app.sh
```

1. `npm ci`
2. サイドカーが無ければ `scripts/build-whisper-macos.sh`
   （whisper.cpp v1.9.6 を Metal 有効でビルドし、ad-hoc 署名して配置）
3. `icon.icns` が無ければ `npx tauri icon` で生成
4. `npm run tauri:build` → `src-tauri/target/release/bundle/` に `.app`

開発時は `npm run tauri:dev`（サイドカーは同階層解決で見つかる）。

署名: 個人利用は ad-hoc 署名で可。Gatekeeper に止められたら右クリック→「開く」、
または `xattr -dr com.apple.quarantine`。配布には Developer ID + 公証が必要。
サイドカーは Tauri の署名前に事前署名する（tauri#11992）。

## Mac 受入チェックリスト（M3 Air）

- [ ] `.app` が起動し、既存プロジェクトの保存・復元が Web 版と同じに動く
- [ ] モデル（turbo-q5_0、約 550MB）のダウンロードが完了し、進捗・中止・再開が動く
- [ ] ダウンロード中断（ネットワーク切断）後に再開して完了する
- [ ] 3 分音声の文字起こし時間（Metal GPU 効果の確認。目安: 実時間比 3 倍以上）
- [ ] 実音声（TTS でないナレーション）で q5_0 vs fp16 の CER スポットチェック
- [ ] 実音声で DTW バイアス再検証（+75ms 補正が妥当か。字幕の微調整で確認）
- [ ] 音楽のみクリップで幻聴字幕が出ない（「発話を検出できませんでした」になる）
- [ ] オフライン（モデル取得後）で文字起こしが完結する
- [ ] 動画素材の文字起こし（decodeAudioData による音声抽出）が動く
- [ ] 文字起こし中止ボタンでプロセスが止まり、アプリが固まらない
