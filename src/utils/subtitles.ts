// Cinematic Studio AI — 字幕生成・SRT 書き出し (Package 5)
//
// TranscriptAnalysis (素材内秒) を、配置済みクリップの位置に合わせて
// タイムライン上の字幕 text クリップへ変換する純粋関数群。
// 写像は audioEngine.planAudioSegments と同じ:
//   タイムライン秒 = clip.startTime + (素材内秒 - clip.mediaStart)

import type { Clip, SubtitleCue, SubtitleToken, Track, TranscriptAnalysis } from '../types.ts';
import { SUBTITLE_STYLE } from './subtitleStyle.ts';

/** 配置先クリップの位置情報 (字幕生成の基準) */
export interface ClipPlacement {
  startTime: number;
  mediaStart: number;
  duration: number;
}

/** 素材内秒 → タイムライン秒 */
export function mediaToTimeline(mediaTime: number, placement: ClipPlacement): number {
  return placement.startTime + (mediaTime - placement.mediaStart);
}

/**
 * 時刻 t (クリップ内相対秒) に発話中のトークン index。
 * 開始時刻は含む (start <= t < end)。該当なし・トークンなしは -1。
 */
export function activeWordIndexAt(words: SubtitleToken[] | undefined, localTime: number): number {
  if (!words || words.length === 0) return -1;
  for (let i = 0; i < words.length; i++) {
    if (localTime >= words[i].start && localTime < words[i].end) return i;
  }
  return -1;
}

export interface GenerateSubtitleOptions {
  /**
   * cue 時刻へ加える一律シフト (素材内秒、Package 7a)。
   * DTW 単語時刻が強制アラインメントより約 75ms 早いという実測
   * (TTS 素材由来の仮説) への補正に使う。クランプはシフト後に行う。
   */
  shiftSec?: number;
}

/**
 * TranscriptAnalysis から字幕 text クリップを生成する。
 * - 配置クリップの範囲外に完全に外れる cue はスキップする
 * - 部分的に重なる cue は範囲内へクランプする (トークンも同様)
 * - 生成クリップは subtitleCueId と subtitleSourceId を持ち、再生成時に取り除ける
 */
export function generateSubtitleClips(
  analysis: TranscriptAnalysis,
  placement: ClipPlacement,
  trackId: string,
  idFactory: (cue: SubtitleCue) => string,
  opts: GenerateSubtitleOptions = {},
): Clip[] {
  const shift = opts.shiftSec ?? 0;
  const rangeStart = placement.mediaStart;
  const rangeEnd = placement.mediaStart + placement.duration;
  const clips: Clip[] = [];

  for (const cue of analysis.cues) {
    const cueStart = cue.start + shift;
    const cueEnd = cue.end + shift;
    if (cueEnd <= rangeStart || cueStart >= rangeEnd) continue;
    const clampedStart = Math.max(cueStart, rangeStart);
    const clampedEnd = Math.min(cueEnd, rangeEnd);
    if (clampedEnd <= clampedStart) continue;

    const startTime = mediaToTimeline(clampedStart, placement);
    const duration = clampedEnd - clampedStart;

    const words: SubtitleToken[] = [];
    for (const w of cue.words) {
      const ws = Math.max(w.start + shift, clampedStart);
      const we = Math.min(w.end + shift, clampedEnd);
      if (we <= ws) continue;
      words.push({ text: w.text, start: ws - clampedStart, end: we - clampedStart });
    }

    clips.push({
      id: idFactory(cue),
      mediaId: '',
      trackId,
      startTime,
      duration,
      mediaStart: 0,
      label: `字幕: ${cue.text.slice(0, 16)}`,
      x: 0,
      y: SUBTITLE_STYLE.defaultY,
      scale: 1,
      rotation: 0,
      fadeIn: 0,
      fadeOut: 0,
      brightness: 0,
      contrast: 0,
      saturation: 0,
      temperature: 0,
      text: cue.text,
      fontSize: SUBTITLE_STYLE.defaultFontSize,
      fontFamily: 'system-ui',
      textAlign: 'center',
      subtitleWords: words,
      subtitleCueId: cue.id,
      subtitleSourceId: analysis.id,
    });
  }
  return clips;
}

// ── 字幕の微調整 (Package 7a) ────────────────────────────────

export interface ShiftSubtitleOptions {
  /** 対象の生成元 TranscriptAnalysis id */
  sourceId?: string;
  /** 単一クリップだけを対象にする場合の clip id */
  clipId?: string;
}

function isShiftTarget(clip: Clip, opts: ShiftSubtitleOptions): boolean {
  if (opts.clipId) return clip.id === opts.clipId;
  if (opts.sourceId) return clip.subtitleSourceId === opts.sourceId;
  return false;
}

/**
 * 字幕クリップ群を一律 deltaSec だけずらす (純粋関数)。
 * - 開始時刻が 0 未満にならない
 * - 同トラックの対象外クリップと重ならない (対象同士は相対位置を保つ)
 * - 許容範囲へクランプし、適用量が 0 なら元の tracks をそのまま返す
 */
export function shiftSubtitleClips(
  tracks: Track[],
  opts: ShiftSubtitleOptions,
  deltaSec: number,
): Track[] {
  if (!Number.isFinite(deltaSec) || deltaSec === 0) return tracks;
  let deltaMin = -Infinity;
  let deltaMax = Infinity;
  let found = false;

  for (const track of tracks) {
    const sorted = [...track.clips].sort((a, b) => a.startTime - b.startTime);
    for (let i = 0; i < sorted.length; i++) {
      const clip = sorted[i];
      if (!isShiftTarget(clip, opts)) continue;
      found = true;
      deltaMin = Math.max(deltaMin, -clip.startTime);
      // 直前の対象外クリップとの隙間。既に重なっているクリップは障害物にしない
      // (タイトルと字幕が重なる既存配置でもシフトできるように)
      for (let j = i - 1; j >= 0; j--) {
        if (isShiftTarget(sorted[j], opts)) continue;
        const prevEnd = sorted[j].startTime + sorted[j].duration;
        if (prevEnd <= clip.startTime + 1e-9) {
          deltaMin = Math.max(deltaMin, prevEnd - clip.startTime);
          break;
        }
      }
      // 直後の対象外クリップとの隙間 (重なっているものは同様に無視)
      for (let j = i + 1; j < sorted.length; j++) {
        if (isShiftTarget(sorted[j], opts)) continue;
        if (sorted[j].startTime >= clip.startTime + clip.duration - 1e-9) {
          deltaMax = Math.min(deltaMax, sorted[j].startTime - (clip.startTime + clip.duration));
          break;
        }
      }
    }
  }
  if (!found) return tracks;

  const applied = Math.max(deltaMin, Math.min(deltaMax, deltaSec));
  if (Math.abs(applied) < 1e-9) return tracks;

  return tracks.map(track => ({
    ...track,
    clips: track.clips
      .map(clip => isShiftTarget(clip, opts)
        ? { ...clip, startTime: clip.startTime + applied }
        : clip)
      .sort((a, b) => a.startTime - b.startTime),
  }));
}

/**
 * テキスト編集時のカラオケトークン整合 (Package 7a)。
 * 新テキストの文字数がトークン総文字数と一致すれば、トークンの
 * 時刻と文字数を保ったまま文字だけを差し替える。一致しなければ
 * トークンを解除する (カラオケなしの通常字幕になる)。
 * 戻り値は Clip へマージする Partial。トークンが無い場合は空。
 */
export function reconcileSubtitleWords(clip: Clip, newText: string): Partial<Clip> {
  const words = clip.subtitleWords;
  if (!words || words.length === 0) return {};
  const tokenChars = words.reduce((n, w) => n + Array.from(w.text).length, 0);
  const newChars = Array.from(newText);
  if (newChars.length !== tokenChars) {
    return { subtitleWords: undefined };
  }
  let offset = 0;
  const nextWords = words.map(w => {
    const len = Array.from(w.text).length;
    const text = newChars.slice(offset, offset + len).join('');
    offset += len;
    return { ...w, text };
  });
  return { subtitleWords: nextWords };
}

// ── SRT 書き出し ─────────────────────────────────────────────

function formatSrtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(milli, 3)}`;
}

export interface SrtCueInput {
  start: number;
  end: number;
  text: string;
}

/** cue 列 (タイムライン秒) を SRT テキストへ変換する */
export function cuesToSrt(cues: SrtCueInput[]): string {
  const sorted = [...cues]
    .filter(c => c.end > c.start && c.text.length > 0)
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) return '';
  return sorted
    .map((c, i) => `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}`)
    .join('\n\n') + '\n';
}

/**
 * text クリップ列を SRT テキストへ変換する。
 * 字幕クリップ (subtitleCueId / subtitleWords 付き) が1件でもあれば
 * それだけを対象にし、タイトル等の通常テキストは含めない。
 * 字幕クリップが無い場合は全 text クリップを対象にする (手作り字幕用)。
 */
export function clipsToSrt(clips: Clip[]): string {
  const withText = clips.filter(c => c.text);
  const subtitleClips = withText.filter(
    c => c.subtitleCueId !== undefined
      || c.subtitleSourceId !== undefined
      || (c.subtitleWords !== undefined && c.subtitleWords.length > 0),
  );
  const targets = subtitleClips.length > 0 ? subtitleClips : withText;
  return cuesToSrt(
    targets.map(c => ({ start: c.startTime, end: c.startTime + c.duration, text: c.text as string })),
  );
}
