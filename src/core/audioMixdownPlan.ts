// Cinematic Studio AI — 音声ミックスダウン計画 (Package 8a-1: core 抽出)
//
// audioMixdown.ts の純粋関数部 (fadeEnvelopePoints / planAudioMixdown) を
// コアとして切り出したもの。OfflineAudioContext での描画は
// utils/audioMixdown.ts 側に残る。

import type { DuckingSettings, MediaItem, ProjectAnalyses, Track } from './types.ts';
import { planAudioSegments, fadeGainAt, type AudioSegment } from './audioPlan.ts';
import {
  segmentEnvelopeWithDucking, speechRangesForState, transcriptSourceMediaIds,
} from './ducking.ts';

export interface FadePoint {
  /** セグメント開始からの相対秒 */
  time: number;
  gain: number;
  /** 'set' = setValueAtTime / 'ramp' = linearRampToValueAtTime (AudioEngine.play と同じ並び) */
  type: 'set' | 'ramp';
}

/**
 * セグメントのフェード自動化ポイント列を返す。
 * AudioEngine.play のエンベロープ構築と同一規則:
 * 開始ゲインは fadeGainAt(startOffset)、フェードイン完了点へ ramp、
 * フェードアウト開始点で set、クリップ終端で 0 へ ramp。
 */
export function fadeEnvelopePoints(seg: AudioSegment): FadePoint[] {
  const clipLike = { fadeIn: seg.fadeIn, fadeOut: seg.fadeOut, duration: seg.clipDuration };
  const points: FadePoint[] = [
    { time: 0, gain: fadeGainAt(clipLike, seg.startOffset), type: 'set' },
  ];

  if (seg.fadeIn > 0 && seg.startOffset < seg.fadeIn && seg.fadeIn < seg.clipDuration) {
    points.push({
      time: seg.fadeIn - seg.startOffset,
      gain: fadeGainAt(clipLike, seg.fadeIn),
      type: 'ramp',
    });
  }

  if (seg.fadeOut > 0) {
    const fadeOutStartLocal = seg.clipDuration - seg.fadeOut;
    const audibleEnd = seg.startOffset + seg.duration;
    if (audibleEnd > fadeOutStartLocal) {
      const atLocal = Math.max(fadeOutStartLocal, seg.startOffset);
      points.push({
        time: atLocal - seg.startOffset,
        gain: fadeGainAt(clipLike, atLocal),
        type: 'set',
      });
      points.push({ time: seg.clipDuration - seg.startOffset, gain: 0, type: 'ramp' });
    }
  }

  // 時刻順に整え、同時刻は後のものを優先する
  points.sort((a, b) => a.time - b.time);
  return points.filter((p, i) => i === points.length - 1 || points[i + 1].time !== p.time);
}

// ── ミックスダウン計画 (純粋関数) ─────────────────────────────

export interface MixdownEntry {
  segment: AudioSegment;
  /** オフラインタイムライン上の開始秒 (= segment.delay, 先頭からの計画のため) */
  startAt: number;
  envelope: FadePoint[];
}

export interface MixdownDucking {
  settings: DuckingSettings;
  analyses: ProjectAnalyses;
}

/**
 * タイムライン先頭 (0 秒) からの計画として planAudioSegments を再利用する。
 * ducking が渡された場合は発話区間で非発話素材のエンベロープへ
 * ダッキングを乗算合成する (Package 7a)。
 */
export function planAudioMixdown(
  tracks: Track[],
  mediaItems: MediaItem[],
  ducking?: MixdownDucking,
): MixdownEntry[] {
  const speechRanges = ducking?.settings.enabled
    ? speechRangesForState(tracks, ducking.analyses)
    : [];
  const transcriptIds = ducking ? transcriptSourceMediaIds(ducking.analyses) : new Set<string>();
  return planAudioSegments(tracks, mediaItems, 0).map(segment => {
    const fade = fadeEnvelopePoints(segment);
    const envelope = ducking
      ? segmentEnvelopeWithDucking(segment, fade, speechRanges, ducking.settings, transcriptIds)
      : fade;
    return { segment, startAt: segment.delay, envelope };
  });
}
