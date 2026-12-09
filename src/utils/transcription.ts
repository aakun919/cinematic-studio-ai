// Cinematic Studio AI — 文字起こしエンジン抽象化 (Package 7a)
//
// Package 7b で whisper.cpp サイドカーを接続するための境界。
// 7a の時点では Web 版は利用不可 (解析 JSON 取込へ誘導) で、
// Tauri 版もサイドカー未接続のため未実装エラーを返す。
// whisper.cpp の JSON 出力を TranscriptAnalysis へ変換する
// parseWhisperCppJson は 7a で実装・テスト済みにしておく。

import type { SubtitleCue, TranscriptAnalysis } from '../types.ts';
import { normalizeTokens } from './analysisImport.ts';

export interface TranscriptionRequest {
  mediaId: string;
  /** 16kHz モノラル WAV (wavEncode.encodeWav16kMono の出力) */
  wav: Uint8Array;
  language: string;
  onProgress?: (progress: number) => void;
}

export interface TranscriptionEngine {
  id: string;
  label: string;
  isAvailable(): boolean;
  transcribe(req: TranscriptionRequest): Promise<TranscriptAnalysis>;
}

/** この環境では内蔵文字起こしを使えない (Web 版など) */
export class TranscriptionUnavailableError extends Error {
  constructor(message = '内蔵文字起こしは Tauri 版で有効になります。Web 版では解析JSON取込をご利用ください。') {
    super(message);
    this.name = 'TranscriptionUnavailableError';
  }
}

/** Tauri 環境だがサイドカー接続が未実装 (Package 7b で接続する) */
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

export class WebExternalEngine implements TranscriptionEngine {
  id = 'web-external';
  label = '外部解析の取込 (Web 版)';

  isAvailable(): boolean {
    return false;
  }

  async transcribe(_req: TranscriptionRequest): Promise<TranscriptAnalysis> {
    throw new TranscriptionUnavailableError();
  }
}

export class TauriWhisperCppEngine implements TranscriptionEngine {
  id = 'whisper-cpp';
  label = 'whisper.cpp (内蔵)';

  isAvailable(): boolean {
    return isTauriRuntime();
  }

  async transcribe(req: TranscriptionRequest): Promise<TranscriptAnalysis> {
    if (!this.isAvailable()) throw new TranscriptionUnavailableError();
    const raw = await this.runSidecar(req);
    const analysis = parseWhisperCppJson(raw, req.mediaId);
    if (!analysis) {
      throw new Error('文字起こし結果を読み取れませんでした');
    }
    return analysis;
  }

  /**
   * Package 7b で実装するサイドカー実行部:
   * 1. appDataDir へ一時 WAV を書く
   * 2. externalBin の whisper-cli を --dtw 付きで起動し JSON を受け取る
   * 3. 進捗は標準エラーの進捗行から onProgress へ流す
   */
  private async runSidecar(_req: TranscriptionRequest): Promise<unknown> {
    throw new TranscriptionNotImplementedError();
  }
}

export function getTranscriptionEngine(): TranscriptionEngine {
  return isTauriRuntime() ? new TauriWhisperCppEngine() : new WebExternalEngine();
}

// ── whisper.cpp JSON (-oj) の変換 ────────────────────────────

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

/**
 * トークンの時刻 (秒) を取り出す。
 * 優先順位: offsets (ミリ秒) > t_dtw (センチ秒) > timestamps。
 * t_dtw の単位は whisper.cpp の token データ仕様 (センチ秒)。
 * 7b で固定するリリースの実出力で再検証する。
 */
function tokenTimeSec(token: Record<string, unknown>, key: 'from' | 'to'): number | null {
  if (isRecord(token.offsets)) {
    const ms = finiteNumber(token.offsets[key]);
    if (ms !== null) return ms / 1000;
  }
  if (key === 'from') {
    const dtw = finiteNumber(token.t_dtw);
    if (dtw !== null && dtw >= 0) return dtw / 100;
  }
  if (isRecord(token.timestamps)) {
    return parseTimestamp(token.timestamps[key]);
  }
  return null;
}

interface CharToken {
  text: string;
  start: number;
  end: number;
}

const SENTENCE_ENDERS = new Set(['。', '！', '？', '!', '?', '.', '…']);
/** cue を分ける無音ギャップの閾値 (秒) */
export const CUE_GAP_SPLIT_SEC = 0.8;

/**
 * whisper.cpp の -oj JSON を TranscriptAnalysis へ変換する。
 * トークンは文字単位へ再編し、文末句読点・0.8 秒超のギャップ・
 * セグメント境界で cue を分ける。使えない入力には null。
 */
export function parseWhisperCppJson(
  raw: unknown,
  mediaId: string,
  now: number = Date.now(),
): TranscriptAnalysis | null {
  if (!isRecord(raw) || !Array.isArray(raw.transcription)) return null;

  const cues: SubtitleCue[] = [];
  let current: CharToken[] = [];

  const flush = () => {
    if (current.length === 0) return;
    const text = current.map(c => c.text).join('').trim();
    if (text.length === 0) { current = []; return; }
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

  for (const seg of raw.transcription) {
    if (!isRecord(seg)) continue;
    const tokens = Array.isArray(seg.tokens) ? seg.tokens : [];
    for (const tok of tokens) {
      if (!isRecord(tok) || typeof tok.text !== 'string') continue;
      const text = tok.text;
      if (text.startsWith('[_')) continue; // [_BEG_] 等の特殊トークン
      const start = tokenTimeSec(tok, 'from');
      const endRaw = tokenTimeSec(tok, 'to');
      if (start === null) continue;
      const end = endRaw !== null && endRaw > start ? endRaw : start + 0.05;

      // 先頭空白などの空白文字は時刻配分から外す (whisper トークンは先頭空白付きが多い)
      const chars = Array.from(text).filter(ch => ch !== ' ' && ch !== '　');
      const span = end - start;
      chars.forEach((ch, i) => {
        const charStart = start + (span * i) / Math.max(1, chars.length);
        const charEnd = start + (span * (i + 1)) / Math.max(1, chars.length);
        const prev = current[current.length - 1];
        if (prev && charStart - prev.end > CUE_GAP_SPLIT_SEC) flush();
        current.push({ text: ch, start: charStart, end: charEnd });
        if (SENTENCE_ENDERS.has(ch)) flush();
      });
    }
    flush(); // セグメント境界でも cue を分ける
  }
  flush();

  if (cues.length === 0) return null;
  cues.sort((a, b) => a.start - b.start);
  return {
    id: `transcript-whispercpp-${mediaId}-${now}`,
    mediaId,
    engine: 'whisper.cpp',
    language: 'ja',
    cues,
    createdAt: now,
  };
}
