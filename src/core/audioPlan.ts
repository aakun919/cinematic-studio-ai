// Cinematic Studio AI — 音声スケジュール計画 (Package 8a-1: core 抽出)
//
// audioEngine.ts の純粋関数部 (planAudioSegments / fadeGainAt) を
// React・Web Audio 非依存のコアとして切り出したもの。再生ラッパー
// (AudioEngine クラス) は utils/audioEngine.ts 側に残る。

import type { Clip, MediaItem, Track } from './types.ts';

export interface AudioSegment {
  clipId: string;
  trackId: string;
  mediaId: string;
  /** クリップのタイムライン開始秒 (clip.startTime) */
  clipStart: number;
  /** クリップ全体の長さ (clip.duration) */
  clipDuration: number;
  /** 再生開始位置 (fromTime) からこのセグメントが鳴り始めるまでの遅延秒 */
  delay: number;
  /** セグメント先頭がクリップ内の何秒目か (0 = クリップ先頭) */
  startOffset: number;
  /** 素材内の再生開始秒 (clip.mediaStart + startOffset) */
  mediaStart: number;
  /** このセグメントで鳴らす長さ (秒) */
  duration: number;
  fadeIn: number;
  fadeOut: number;
}

/**
 * fromTime 以降に鳴るべき音声セグメントを計算する。
 * 対象は「ミュートでないオーディオトラック」上の「音声メディアを参照するクリップ」のみ。
 */
export function planAudioSegments(
  tracks: Track[],
  mediaItems: MediaItem[],
  fromTime: number,
): AudioSegment[] {
  const mediaById = new Map(mediaItems.map(m => [m.id, m]));
  const segments: AudioSegment[] = [];

  for (const track of tracks) {
    if (track.type !== 'audio' || track.muted) continue;
    for (const clip of track.clips) {
      const media = mediaById.get(clip.mediaId);
      if (!media || media.type !== 'audio') continue;

      const clipEnd = clip.startTime + clip.duration;
      if (clipEnd <= fromTime) continue;

      const startOffset = Math.max(0, fromTime - clip.startTime);
      segments.push({
        clipId: clip.id,
        trackId: track.id,
        mediaId: clip.mediaId,
        clipStart: clip.startTime,
        clipDuration: clip.duration,
        delay: Math.max(0, clip.startTime - fromTime),
        startOffset,
        mediaStart: (clip.mediaStart || 0) + startOffset,
        duration: clipEnd - Math.max(clip.startTime, fromTime),
        fadeIn: clip.fadeIn || 0,
        fadeOut: clip.fadeOut || 0,
      });
    }
  }

  return segments.sort((a, b) => a.delay - b.delay || a.clipStart - b.clipStart);
}

/**
 * クリップ内ローカル時刻におけるフェードゲイン (0..1)。
 * プレビューの映像フェードと同じく、フェードインとフェードアウトの
 * 小さい方を採用する。
 */
export function fadeGainAt(clip: Pick<Clip, 'fadeIn' | 'fadeOut' | 'duration'>, localTime: number): number {
  let gain = 1;
  if (clip.fadeIn > 0 && localTime < clip.fadeIn) {
    gain = Math.min(gain, Math.max(0, localTime / clip.fadeIn));
  }
  const remaining = clip.duration - localTime;
  if (clip.fadeOut > 0 && remaining < clip.fadeOut) {
    gain = Math.min(gain, Math.max(0, remaining / clip.fadeOut));
  }
  return gain;
}
