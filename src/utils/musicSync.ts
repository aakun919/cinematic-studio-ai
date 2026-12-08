// Cinematic Studio AI — 音ハメ自動カット提案 (Package 6)
//
// ビート解析結果から、映像クリップをビート位置で分割する提案
// (AISuggestion type 'music_sync') を生成する純粋関数群。
// 提案は構造化ペイロードを持ち、ユーザーが AIPanel で承認して
// 初めて store が分割を適用する (AI が直接タイムラインを書き換えない)。
//
// 時刻写像は Package 5 と同じ:
//   タイムライン秒 = clip.startTime + (素材内秒 - clip.mediaStart)

import type {
  AISuggestion, Clip, ProjectAnalyses, SubtitleToken, Track,
} from '../types.ts';
import { mediaToTimeline } from './subtitles.ts';

/** 最小クリップ長 (Timeline / store の SPLIT_CLIP と統一) */
export const MIN_CLIP_DURATION = 0.3;

/**
 * クリップを複数時刻で分割する。
 * - 端から MIN_CLIP_DURATION 未満の位置・間隔が MIN 未満の位置は採用しない
 * - 先頭ピースは元の id を保持し、以降は idFactory で新規 id
 * - mediaStart は素材内秒が連続するよう前進させる
 * - フェードは先頭の fadeIn と末尾の fadeOut のみ残し、カット境界は 0
 * - subtitleWords がある場合はピース範囲で分割して相対秒へ直す
 */
export function splitClipAtTimes(
  clip: Clip,
  times: number[],
  idFactory: (clip: Clip, pieceIndex: number) => string,
): Clip[] {
  const start = clip.startTime;
  const end = clip.startTime + clip.duration;

  const sorted = [...times]
    .filter(t => Number.isFinite(t))
    .sort((a, b) => a - b);
  const cuts: number[] = [];
  let lastBoundary = start;
  for (const t of sorted) {
    if (t - lastBoundary < MIN_CLIP_DURATION) continue;
    if (end - t < MIN_CLIP_DURATION) continue;
    cuts.push(t);
    lastBoundary = t;
  }
  if (cuts.length === 0) return [clip];

  const boundaries = [start, ...cuts, end];
  const pieces: Clip[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const pieceStart = boundaries[i];
    const pieceEnd = boundaries[i + 1];
    const localStart = pieceStart - start;
    const localEnd = pieceEnd - start;

    const piece: Clip = {
      ...structuredClone(clip),
      id: i === 0 ? clip.id : idFactory(clip, i),
      label: i === 0 ? clip.label : `${clip.label} (Part ${i + 1})`,
      startTime: pieceStart,
      duration: pieceEnd - pieceStart,
      mediaStart: clip.mediaStart + localStart,
      fadeIn: i === 0 ? clip.fadeIn : 0,
      fadeOut: i === boundaries.length - 2 ? clip.fadeOut : 0,
    };

    if (clip.subtitleWords) {
      const words: SubtitleToken[] = [];
      for (const w of clip.subtitleWords) {
        const ws = Math.max(w.start, localStart);
        const we = Math.min(w.end, localEnd);
        if (we <= ws) continue;
        words.push({ text: w.text, start: ws - localStart, end: we - localStart });
      }
      piece.subtitleWords = words;
    }
    pieces.push(piece);
  }
  return pieces;
}

interface ClipBeatCandidates {
  times: number[];
  tempoBpm: number;
  beatCount: number;
}

/**
 * ビート解析済み音声クリップと重なる映像クリップごとに、
 * ビート位置での分割提案を生成する。
 * - 映像クリップの端から MIN_CLIP_DURATION 未満のビートは除外
 * - 間隔が MIN 未満のビートは間引く (splitClipAtTimes と同じ規則)
 * - 複数の解析・配置が同じクリップへ寄与する場合は時刻を統合する
 */
export function generateMusicSyncSuggestions(
  tracks: Track[],
  analyses: ProjectAnalyses,
): AISuggestion[] {
  const byClipId = new Map<string, { clip: Clip; candidates: ClipBeatCandidates }>();

  for (const analysis of analyses.beats) {
    // 解析対象メディアを配置したクリップ (音声配置) を列挙
    const placements: Clip[] = [];
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (clip.mediaId === analysis.mediaId) placements.push(clip);
      }
    }
    if (placements.length === 0) continue;

    const mappedTimes: number[] = [];
    for (const placement of placements) {
      const rangeStart = placement.mediaStart;
      const rangeEnd = placement.mediaStart + placement.duration;
      for (const t of analysis.beatTimes) {
        if (t < rangeStart || t > rangeEnd) continue;
        mappedTimes.push(mediaToTimeline(t, placement));
      }
    }
    if (mappedTimes.length === 0) continue;

    for (const track of tracks) {
      if (track.type !== 'video') continue;
      for (const clip of track.clips) {
        const clipStart = clip.startTime;
        const clipEnd = clip.startTime + clip.duration;
        const inside = mappedTimes.filter(
          t => t - clipStart >= MIN_CLIP_DURATION && clipEnd - t >= MIN_CLIP_DURATION,
        );
        if (inside.length === 0) continue;

        const existing = byClipId.get(clip.id);
        if (existing) {
          existing.candidates.times.push(...inside);
          existing.candidates.beatCount += analysis.beatTimes.length;
        } else {
          byClipId.set(clip.id, {
            clip,
            candidates: {
              times: [...inside],
              tempoBpm: analysis.tempoBpm,
              beatCount: analysis.beatTimes.length,
            },
          });
        }
      }
    }
  }

  const suggestions: AISuggestion[] = [];
  for (const { clip, candidates } of byClipId.values()) {
    // 重複除去 + MIN 間隔で間引き (分割可能かどうかをここで確定する)
    const unique = [...new Set(candidates.times.map(t => Math.round(t * 1000) / 1000))].sort((a, b) => a - b);
    const kept: number[] = [];
    let lastBoundary = clip.startTime;
    for (const t of unique) {
      if (t - lastBoundary < MIN_CLIP_DURATION) continue;
      if (clip.startTime + clip.duration - t < MIN_CLIP_DURATION) continue;
      kept.push(t);
      lastBoundary = t;
    }
    if (kept.length === 0) continue;

    const tempo = candidates.tempoBpm > 0 ? candidates.tempoBpm.toFixed(1) : '—';
    suggestions.push({
      id: `music-sync-${clip.id}`,
      type: 'music_sync',
      description: `「${clip.label}」を ${tempo} BPM のビート ${kept.length}箇所で分割して音ハメします（検出ビート ${candidates.beatCount}拍）`,
      clipId: clip.id,
      accepted: null,
      payload: {
        kind: 'split_at_beats',
        clipId: clip.id,
        times: kept,
        tempoBpm: candidates.tempoBpm,
        beatCount: candidates.beatCount,
      },
    });
  }

  return suggestions.sort((a, b) => (a.clipId ?? '').localeCompare(b.clipId ?? ''));
}
