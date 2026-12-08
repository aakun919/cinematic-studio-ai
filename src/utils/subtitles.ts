// Cinematic Studio AI — 字幕生成・SRT 書き出し (Package 5)
//
// TranscriptAnalysis (素材内秒) を、配置済みクリップの位置に合わせて
// タイムライン上の字幕 text クリップへ変換する純粋関数群。
// 写像は audioEngine.planAudioSegments と同じ:
//   タイムライン秒 = clip.startTime + (素材内秒 - clip.mediaStart)

import type { Clip, SubtitleCue, SubtitleToken, TranscriptAnalysis } from '../types.ts';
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

/**
 * TranscriptAnalysis から字幕 text クリップを生成する。
 * - 配置クリップの範囲外に完全に外れる cue はスキップする
 * - 部分的に重なる cue は範囲内へクランプする (トークンも同様)
 * - 生成クリップは subtitleCueId を持ち、再生成時に取り除ける
 */
export function generateSubtitleClips(
  analysis: TranscriptAnalysis,
  placement: ClipPlacement,
  trackId: string,
  idFactory: (cue: SubtitleCue) => string,
): Clip[] {
  const rangeStart = placement.mediaStart;
  const rangeEnd = placement.mediaStart + placement.duration;
  const clips: Clip[] = [];

  for (const cue of analysis.cues) {
    if (cue.end <= rangeStart || cue.start >= rangeEnd) continue;
    const clampedStart = Math.max(cue.start, rangeStart);
    const clampedEnd = Math.min(cue.end, rangeEnd);
    if (clampedEnd <= clampedStart) continue;

    const startTime = mediaToTimeline(clampedStart, placement);
    const duration = clampedEnd - clampedStart;

    const words: SubtitleToken[] = [];
    for (const w of cue.words) {
      const ws = Math.max(w.start, clampedStart);
      const we = Math.min(w.end, clampedEnd);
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
    });
  }
  return clips;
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
    c => c.subtitleCueId !== undefined || (c.subtitleWords !== undefined && c.subtitleWords.length > 0),
  );
  const targets = subtitleClips.length > 0 ? subtitleClips : withText;
  return cuesToSrt(
    targets.map(c => ({ start: c.startTime, end: c.startTime + c.duration, text: c.text as string })),
  );
}
