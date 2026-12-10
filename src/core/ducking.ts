// Cinematic Studio AI — 発話中ダッキング (Package 7a)
//
// 文字起こしの cue 区間を「発話区間」としてタイムラインへ写像し、
// 発話中は BGM 等の非発話素材を自動で下げるゲイン自動化を純粋関数で作る。
// ミックスダウン (audioMixdown) とプレビュー再生 (AudioEngine) は
// 同じポイント列を共有し、フェードエンベロープと乗算合成する。

import type { DuckingSettings, ProjectAnalyses, Track } from './types.ts';
import type { AudioSegment } from './audioPlan.ts';
import type { FadePoint } from './audioMixdownPlan.ts';

/** 既定は OFF (既存プロジェクトの音量を勝手に変えないため)。量は試作と同じ -12dB */
export const DEFAULT_DUCKING_SETTINGS: DuckingSettings = { enabled: false, amountDb: -12 };

export const DUCKING_ATTACK_SEC = 0.1;
export const DUCKING_RELEASE_SEC = 0.3;
/** 発話区間の前後パディング (語尾・息継ぎでゲインが跳ねないように) */
export const SPEECH_PAD_SEC = 0.05;

export interface TimeRange {
  start: number;
  end: number;
}

/** 重なる・近接する区間を統合する (gapThreshold 以下の隙間もつなぐ) */
export function mergeRanges(ranges: TimeRange[], gapThreshold = 0): TimeRange[] {
  const sorted = ranges
    .filter(r => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const out: TimeRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + gapThreshold) {
      last.end = Math.max(last.end, r.end);
    } else {
      out.push({ start: r.start, end: r.end });
    }
  }
  return out;
}

/**
 * 文字起こしの cue を、配置クリップ経由でタイムライン上の発話区間へ写像する。
 * 対象クリップはミュート状態によらず数える (発話の有無はミュートと無関係)。
 * 写像は planAudioSegments と同じ: timeline = startTime + (media - mediaStart)。
 */
export function speechRangesForState(
  tracks: Track[],
  analyses: ProjectAnalyses,
  padSec: number = SPEECH_PAD_SEC,
): TimeRange[] {
  const ranges: TimeRange[] = [];
  for (const analysis of analyses.transcripts) {
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (clip.mediaId !== analysis.mediaId) continue;
        const clipStart = clip.startTime;
        const clipEnd = clip.startTime + clip.duration;
        for (const cue of analysis.cues) {
          const start = clip.startTime + (cue.start - (clip.mediaStart || 0));
          const end = clip.startTime + (cue.end - (clip.mediaStart || 0));
          const s = Math.max(clipStart, start - padSec);
          const e = Math.min(clipEnd, end + padSec);
          if (e > s) ranges.push({ start: s, end: e });
        }
      }
    }
  }
  return mergeRanges(ranges, 0);
}

/** 文字起こしの対象素材 id 集合 (ダッキング対象から除外する) */
export function transcriptSourceMediaIds(analyses: ProjectAnalyses): Set<string> {
  return new Set(analyses.transcripts.map(t => t.mediaId));
}

function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/**
 * セグメントに対するダッキング自動化ポイント列 (セグメント相対秒)。
 * 発話区間は attack+release 以下の隙間で統合してから使うため、
 * 近接する発話の間でゲインが上下するポンピングは起きない。
 * 無効時・発話なし・減衰 0dB のときは空配列 (= 自動化なし)。
 */
export function duckingGainPoints(
  speechRanges: TimeRange[],
  segment: Pick<AudioSegment, 'clipStart' | 'startOffset' | 'duration'>,
  settings: DuckingSettings,
  attackSec: number = DUCKING_ATTACK_SEC,
  releaseSec: number = DUCKING_RELEASE_SEC,
): FadePoint[] {
  if (!settings.enabled || speechRanges.length === 0) return [];
  const duckGain = dbToGain(Math.min(0, Math.max(-24, settings.amountDb)));
  if (duckGain >= 1) return [];

  const winStart = segment.clipStart + segment.startOffset;
  const winEnd = winStart + segment.duration;
  if (winEnd <= winStart) return [];

  const merged = mergeRanges(speechRanges, attackSec + releaseSec)
    .filter(r => r.end + releaseSec > winStart && r.start - attackSec < winEnd);
  if (merged.length === 0) return [];

  const gainAt = (t: number): number => {
    for (const r of merged) {
      const a0 = r.start - attackSec;
      const a1 = r.start;
      const r0 = r.end;
      const r1 = r.end + releaseSec;
      if (t < a0) return 1;
      if (t < a1) return 1 + (duckGain - 1) * ((t - a0) / attackSec);
      if (t < r0) return duckGain;
      if (t < r1) return duckGain + (1 - duckGain) * ((t - r0) / releaseSec);
    }
    return 1;
  };

  const breakpoints = new Set<number>([winStart, winEnd]);
  for (const r of merged) {
    for (const t of [r.start - attackSec, r.start, r.end, r.end + releaseSec]) {
      if (t > winStart && t < winEnd) breakpoints.add(t);
    }
  }
  const times = [...breakpoints].sort((a, b) => a - b);
  return times.map((t, i) => ({
    time: t - winStart,
    gain: gainAt(t),
    type: i === 0 ? 'set' as const : 'ramp' as const,
  }));
}

function envelopeGainAt(points: FadePoint[], time: number): number {
  if (points.length === 0) return 1;
  let prev = points[0];
  if (time <= prev.time) return prev.gain;
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (time <= p.time) {
      if (p.type === 'set' || p.time === prev.time) return p.gain;
      const ratio = (time - prev.time) / (p.time - prev.time);
      return prev.gain + (p.gain - prev.gain) * ratio;
    }
    prev = p;
  }
  return prev.gain;
}

/**
 * フェードエンベロープとダッキングを乗算合成する。
 * 両方のブレークポイント時刻で評価するため、合成結果はその時刻で厳密、
 * 間は線形補間 (Web Audio の linearRamp と同じ近似)。
 */
export function combineEnvelopes(fade: FadePoint[], duck: FadePoint[]): FadePoint[] {
  if (duck.length === 0) return fade;
  if (fade.length === 0) return duck;
  const times = new Set<number>();
  for (const p of fade) times.add(p.time);
  for (const p of duck) times.add(p.time);
  const sorted = [...times].sort((a, b) => a - b);
  return sorted.map((t, i) => ({
    time: t,
    gain: envelopeGainAt(fade, t) * envelopeGainAt(duck, t),
    type: i === 0 ? 'set' as const : 'ramp' as const,
  }));
}

/**
 * セグメントの最終エンベロープ (フェード × ダッキング) を作る。
 * 発話素材自身のセグメントはダッキング対象外。
 */
export function segmentEnvelopeWithDucking(
  segment: AudioSegment,
  fadePoints: FadePoint[],
  speechRanges: TimeRange[],
  settings: DuckingSettings,
  transcriptMediaIds: Set<string>,
): FadePoint[] {
  if (transcriptMediaIds.has(segment.mediaId)) return fadePoints;
  const duck = duckingGainPoints(speechRanges, segment, settings);
  return combineEnvelopes(fadePoints, duck);
}
