// Cinematic Studio AI — 文字起こしエンジン抽象化 + whisper.cpp 接続 (Package 7b)
//
// Web 版は利用不可 (解析 JSON 取込へ誘導)。Tauri 版は Rust コマンド経由で
// whisper.cpp サイドカー (whisper-cli) を実行し、-ojf JSON を
// parseWhisperCppJson で TranscriptAnalysis へ変換する。
//
// 実バイナリ検証 (whisper.cpp v1.9.6, 2026-12-09 VM 実測):
// - トークンは -ojf (full) のときだけ JSON に含まれる
// - t_dtw はセンチ秒。意味は「トークンが出力された瞬間」に近く、
//   トークン開始は直前トークンの t_dtw が最も WhisperX 強制
//   アラインメントに近かった (平均絶対誤差 100.8ms、+75ms 補正後 68.3ms)
// - offsets (t0/t1) は日本語の文字タイミングでは DTW より粗い (171.7ms)
// - DTW は flash attention 有効だと無効化されるため -nfa が必須
// - --vad 有効時はトークン時刻が VAD 除去区間ぶん累積的にずれるため
//   既定では使わない (幻聴対策はパーサー側の文字なし cue 除去で行う)

import type { SubtitleCue, TranscriptAnalysis } from '../types.ts';
import { normalizeTokens } from './analysisImport.ts';

export interface TranscriptionRequest {
  mediaId: string;
  /** 16kHz モノラル WAV (wavEncode.encodeWav16kMono の出力) */
  wav: Uint8Array;
  language: string;
  /** 使用モデル ID (Tauri 版のみ)。省略時は選択中モデル */
  modelId?: string;
  onProgress?: (progress: number) => void;
}

export interface TranscriptionEngine {
  id: string;
  label: string;
  isAvailable(): boolean;
  transcribe(req: TranscriptionRequest): Promise<TranscriptAnalysis>;
  cancel(): Promise<void>;
}

/** この環境では内蔵文字起こしを使えない (Web 版など) */
export class TranscriptionUnavailableError extends Error {
  constructor(message = '内蔵文字起こしは Tauri 版で有効になります。Web 版では解析JSON取込をご利用ください。') {
    super(message);
    this.name = 'TranscriptionUnavailableError';
  }
}

/** Tauri 環境だがサイドカー接続が未実装 (互換のため残す) */
export class TranscriptionNotImplementedError extends Error {
  constructor(message = '文字起こしサイドカーは Package 7b で接続されます。現在は解析JSON取込をご利用ください。') {
    super(message);
    this.name = 'TranscriptionNotImplementedError';
  }
}

/** Tauri 2 ランタイムの検出 (公式の __TAURI_INTERNALS__ 判定) */
export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return '__TAURI_INTERNALS__' in w || '__TAURI__' in w;
}

// ── モデル管理 (純粋ヘルパー) ────────────────────────────────

export type ModelState = 'missing' | 'ready' | 'partial';

export interface TranscriptionModelInfo {
  id: string;
  label: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  state: ModelState;
  downloadedBytes: number;
}

export const MODEL_STORAGE_KEY = 'cinematic.transcriptionModel';
export const DEFAULT_MODEL_ID = 'large-v3-turbo-q5_0';

export function getSelectedModelId(storage?: Pick<Storage, 'getItem'>): string {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    return s?.getItem(MODEL_STORAGE_KEY) || DEFAULT_MODEL_ID;
  } catch {
    return DEFAULT_MODEL_ID;
  }
}

export function setSelectedModelId(id: string, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    s?.setItem(MODEL_STORAGE_KEY, id);
  } catch {
    // localStorage が使えない環境では既定値のままにする
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[u]}`;
}

/** ダウンロード進捗 0..1 (total 不明時は 0) */
export function downloadPercent(downloaded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(1, Math.max(0, downloaded / total));
}

// ── Tauri invoke ラッパー (動的 import で Web ビルドを汚さない) ──

type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

async function loadInvoke(): Promise<InvokeFn> {
  const core = await import('@tauri-apps/api/core');
  return core.invoke as InvokeFn;
}

export async function listTranscriptionModels(): Promise<TranscriptionModelInfo[]> {
  const invoke = await loadInvoke();
  return invoke<TranscriptionModelInfo[]>('list_models');
}

export async function downloadTranscriptionModel(id: string): Promise<void> {
  const invoke = await loadInvoke();
  await invoke('download_model', { id });
}

export async function cancelModelDownload(id: string): Promise<void> {
  const invoke = await loadInvoke();
  await invoke('cancel_download', { id });
}

export async function deleteTranscriptionModel(id: string): Promise<void> {
  const invoke = await loadInvoke();
  await invoke('delete_model', { id });
}

/** Rust からのイベント購読。戻り値は解除関数 */
export async function listenTauriEvent<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  const ev = await import('@tauri-apps/api/event');
  return ev.listen<T>(event, e => handler(e.payload));
}

// ── エンジン実装 ─────────────────────────────────────────────

export class WebExternalEngine implements TranscriptionEngine {
  id = 'web-external';
  label = '外部解析の取込 (Web 版)';

  isAvailable(): boolean {
    return false;
  }

  async transcribe(_req: TranscriptionRequest): Promise<TranscriptAnalysis> {
    throw new TranscriptionUnavailableError();
  }

  async cancel(): Promise<void> { /* Web 版では何もしない */ }
}

export class TauriWhisperCppEngine implements TranscriptionEngine {
  id = 'whisper-cpp';
  label = 'whisper.cpp (内蔵)';

  isAvailable(): boolean {
    return isTauriRuntime();
  }

  async transcribe(req: TranscriptionRequest): Promise<TranscriptAnalysis> {
    if (!this.isAvailable()) throw new TranscriptionUnavailableError();
    const modelId = req.modelId ?? getSelectedModelId();
    const invoke = await loadInvoke();

    let unlisten: (() => void) | null = null;
    if (req.onProgress) {
      try {
        unlisten = await listenTauriEvent<{ percent: number }>(
          'transcribe-progress',
          p => req.onProgress?.(Math.min(1, Math.max(0, p.percent / 100))),
        );
      } catch {
        unlisten = null; // 進捗購読に失敗しても文字起こし自体は続ける
      }
    }
    try {
      const wavPath = await invoke<string>('save_temp_wav', { bytes: Array.from(req.wav) });
      const jsonText = await invoke<string>('transcribe', {
        wavPath,
        modelId,
        language: req.language,
      });
      const analysis = parseWhisperCppJson(jsonText, req.mediaId, Date.now(), `whisper.cpp/${modelId}`);
      if (!analysis) {
        throw new Error('発話を検出できませんでした（無音または音楽のみの素材の可能性があります）');
      }
      return analysis;
    } finally {
      unlisten?.();
    }
  }

  async cancel(): Promise<void> {
    if (!this.isAvailable()) return;
    const invoke = await loadInvoke();
    await invoke('cancel_transcribe');
  }
}

export function getTranscriptionEngine(): TranscriptionEngine {
  return isTauriRuntime() ? new TauriWhisperCppEngine() : new WebExternalEngine();
}

// ── whisper.cpp JSON (-ojf) の変換 ───────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finiteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** "HH:MM:SS,mmm" 形式のタイムスタンプを秒へ */
function parseTimestamp(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = v.match(/(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

interface TokenSpan {
  text: string;
  start: number;
  end: number;
  /** 直前トークンとの間に長い無音がある (cue を分ける) */
  splitBefore: boolean;
}

/**
 * セグメント内トークン列の時刻スパン。
 * DTW (t_dtw, センチ秒) がある場合は [直前トークンの t_dtw, 自分の t_dtw]
 * を使う (実測で最も正確)。無い場合は offsets (ms) → timestamps の順。
 */
function segmentTokenSpans(seg: Record<string, unknown>): TokenSpan[] {
  const tokens = Array.isArray(seg.tokens) ? seg.tokens : [];
  const spans: TokenSpan[] = [];
  let prevDtwSec: number | null = null;
  let prevStart = 0;
  let prevOffTo: number | null = null;

  for (const tok of tokens) {
    if (!isRecord(tok) || typeof tok.text !== 'string') continue;
    const text = tok.text;
    if (text.startsWith('[_')) continue; // [_BEG_] / [_TT_..] 等の特殊トークン
    const chars = Array.from(text).filter(ch => ch !== ' ' && ch !== '　');
    if (chars.length === 0) continue;

    const dtwRaw = finiteNumber(tok.t_dtw);
    const dtwSec = dtwRaw !== null && dtwRaw >= 0 ? dtwRaw / 100 : null;
    const offFrom = isRecord(tok.offsets) ? finiteNumber(tok.offsets.from) : null;
    const offTo = isRecord(tok.offsets) ? finiteNumber(tok.offsets.to) : null;
    const tsFrom = isRecord(tok.timestamps) ? parseTimestamp(tok.timestamps.from) : null;
    const tsTo = isRecord(tok.timestamps) ? parseTimestamp(tok.timestamps.to) : null;

    let start: number | null;
    let end: number | null;
    if (dtwSec !== null) {
      end = dtwSec;
      start = prevDtwSec ?? (offFrom !== null ? offFrom / 1000 : tsFrom);
    } else {
      start = offFrom !== null ? offFrom / 1000 : tsFrom;
      end = offTo !== null ? offTo / 1000 : tsTo;
    }
    if (start === null && end === null) continue;
    if (start === null) start = Math.max(0, (end as number) - 0.05 * chars.length);
    if (end === null || end <= start) end = start + 0.05 * chars.length;
    start = Math.max(start, prevStart);
    if (end <= start) end = start + 0.05 * chars.length;

    // DTW スパンは無音区間を吸収してしまうため、無音ギャップの検出は
    // offsets (t0/t1) の間隔で行い、開始も offsets 側へ寄せる
    let splitBefore = false;
    if (offFrom !== null && prevOffTo !== null && (offFrom - prevOffTo) / 1000 > CUE_GAP_SPLIT_SEC) {
      splitBefore = true;
      start = Math.max(start, offFrom / 1000);
      if (end <= start) end = start + 0.05 * chars.length;
    }

    spans.push({ text: chars.join(''), start, end, splitBefore });
    if (dtwSec !== null) prevDtwSec = dtwSec;
    if (offTo !== null) prevOffTo = offTo;
    prevStart = start;
  }
  return spans;
}

const SENTENCE_ENDERS = new Set(['。', '！', '？', '!', '?', '.', '…']);
/** cue を分ける無音ギャップの閾値 (秒) */
export const CUE_GAP_SPLIT_SEC = 0.8;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

interface CharToken {
  text: string;
  start: number;
  end: number;
}

/** 発話区間との重なり判定で cue を残す際のパディング (秒) */
export const SPEECH_RANGE_PAD_SEC = 0.3;

function parseSpeechRanges(v: unknown): [number, number][] | null {
  if (!Array.isArray(v)) return null;
  const ranges: [number, number][] = [];
  for (const item of v) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const from = finiteNumber(item[0]);
    const to = finiteNumber(item[1]);
    if (from !== null && to !== null && to > from) ranges.push([from, to]);
  }
  return ranges;
}

/**
 * whisper.cpp の -ojf JSON を TranscriptAnalysis へ変換する。
 * トークンは文字単位へ再編し、文末句読点・0.8 秒超のギャップ・
 * セグメント境界で cue を分ける。文字・数字を含まない cue
 * (音楽区間の「♪~」等の幻聴) は除去する。使えない入力には null。
 *
 * Tauri バックエンドの 2 パス実行では { main, speechRanges } 形式で
 * 渡る: speechRanges (VAD パスの発話区間、秒) と重ならない cue は
 * 音楽区間の幻聴として除去する (Mac 実測 2026-12-10:
 * 音楽のみ素材で「チャンネル登録をお願いいたします」を幻聴)。
 * speechRanges が空配列なら発話なしとして null を返す。
 */
export function parseWhisperCppJson(
  raw: unknown,
  mediaId: string,
  now: number = Date.now(),
  engineLabel: string = 'whisper.cpp',
): TranscriptAnalysis | null {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return null; }
  }
  let speechRanges: [number, number][] | null = null;
  if (isRecord(data) && isRecord(data.main) && Array.isArray(data.main.transcription)) {
    speechRanges = parseSpeechRanges(data.speechRanges);
    data = data.main;
  }
  if (!isRecord(data) || !Array.isArray(data.transcription)) return null;

  const language = isRecord(data.result) && typeof data.result.language === 'string'
    ? data.result.language
    : 'ja';

  const cues: SubtitleCue[] = [];
  let current: CharToken[] = [];

  const flush = () => {
    if (current.length === 0) return;
    const text = current.map(c => c.text).join('').trim();
    if (text.length === 0 || !HAS_LETTER_OR_DIGIT.test(text)) { current = []; return; }
    const start = current[0].start;
    const end = Math.max(current[current.length - 1].end, start + 0.01);
    cues.push({
      id: `cue-whispercpp-${now}-${cues.length + 1}`,
      start,
      end,
      text,
      words: normalizeTokens(current, start, end),
    });
    current = [];
  };

  for (const seg of data.transcription) {
    if (!isRecord(seg)) continue;
    for (const span of segmentTokenSpans(seg)) {
      if (span.splitBefore) flush();
      const chars = Array.from(span.text);
      const dur = span.end - span.start;
      chars.forEach((ch, i) => {
        const charStart = span.start + (dur * i) / chars.length;
        const charEnd = span.start + (dur * (i + 1)) / chars.length;
        const prev = current[current.length - 1];
        if (prev && charStart - prev.end > CUE_GAP_SPLIT_SEC) flush();
        current.push({ text: ch, start: charStart, end: charEnd });
        if (SENTENCE_ENDERS.has(ch)) flush();
      });
    }
    flush(); // セグメント境界でも cue を分ける
  }
  flush();

  const kept = speechRanges === null
    ? cues
    : cues.filter(cue => speechRanges.some(
        ([from, to]) => cue.end >= from - SPEECH_RANGE_PAD_SEC && cue.start <= to + SPEECH_RANGE_PAD_SEC,
      ));
  if (kept.length === 0) return null;
  kept.sort((a, b) => a.start - b.start);
  return {
    id: `transcript-whispercpp-${mediaId}-${now}`,
    mediaId,
    engine: engineLabel,
    language,
    cues: kept,
    createdAt: now,
  };
}
