// Cinematic Studio AI — スナップ候補の計算 (Package 5)
//
// Timeline のドラッグ吸着候補を純粋関数として切り出したもの。
// 従来の候補 {0, 再生ヘッド, 全クリップ端点} に、ビート解析結果を
// クリップ配置でタイムライン秒へ写像した時刻を加える。

import type { ProjectAnalyses, Track } from '../types.ts';
import { mediaToTimeline } from './subtitles.ts';

/**
 * ビート解析を、mediaId が一致する全クリップの配置で写像した
 * タイムライン秒の列。クリップ範囲内のビートだけを残す。
 */
export function mappedBeatTimesForState(tracks: Track[], analyses: ProjectAnalyses): number[] {
  const times: number[] = [];
  for (const analysis of analyses.beats) {
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (clip.mediaId !== analysis.mediaId) continue;
        const rangeStart = clip.mediaStart;
        const rangeEnd = clip.mediaStart + clip.duration;
        for (const t of analysis.beatTimes) {
          if (t < rangeStart || t > rangeEnd) continue;
          times.push(mediaToTimeline(t, clip));
        }
      }
    }
  }
  return times;
}

/**
 * スナップ候補の最終集合: 0・再生ヘッド・全クリップ端点・ビート時刻。
 * 昇順・重複なし。解析がなければ従来の候補と同一になる。
 */
export function computeSnapTargets(
  tracks: Track[],
  currentTime: number,
  mappedBeatTimes: number[] = [],
): number[] {
  const targets = new Set<number>();
  targets.add(0);
  targets.add(currentTime);
  for (const track of tracks) {
    for (const clip of track.clips) {
      targets.add(clip.startTime);
      targets.add(clip.startTime + clip.duration);
    }
  }
  for (const t of mappedBeatTimes) {
    if (Number.isFinite(t) && t >= 0) targets.add(t);
  }
  return Array.from(targets).sort((a, b) => a - b);
}
