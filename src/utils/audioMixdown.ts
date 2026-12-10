// Cinematic Studio AI — 音声ミックスダウン (Package 4: 実書き出し)
//
// Package 3 の純粋関数 planAudioSegments / fadeGainAt をそのまま再利用し、
// タイムライン全体の音声を OfflineAudioContext で 1 本の AudioBuffer に
// ミックスダウンする。エンベロープの組み立ては AudioEngine.play と
// 同じ規則 (setValueAtTime / linearRampToValueAtTime の列) を
// 純粋関数 fadeEnvelopePoints として切り出し、単体テスト可能にした。

import type { MixdownEntry } from '../core/audioMixdownPlan.ts';

export {
  fadeEnvelopePoints, planAudioMixdown,
  type FadePoint, type MixdownEntry, type MixdownDucking,
} from '../core/audioMixdownPlan.ts';

// ── フェードエンベロープ (純粋関数) ───────────────────────────

// ── オフラインレンダリング (Web Audio) ────────────────────────

/**
 * 計画済みエントリを OfflineAudioContext でミックスダウンする。
 * resolveBuffer は素材 ID からデコード済みバッファを返す関数
 * (取得できない素材は無音でスキップ — AudioEngine と同じ規則)。
 */
export async function renderAudioMixdown(
  entries: MixdownEntry[],
  resolveBuffer: (mediaId: string) => Promise<AudioBuffer | null>,
  totalDuration: number,
  sampleRate = 48000,
): Promise<AudioBuffer> {
  const length = Math.max(1, Math.ceil(totalDuration * sampleRate));
  const ctx = new OfflineAudioContext(2, length, sampleRate);

  for (const entry of entries) {
    const buffer = await resolveBuffer(entry.segment.mediaId);
    if (!buffer) continue;

    const audible = Math.min(entry.segment.duration, buffer.duration - entry.segment.mediaStart);
    if (audible <= 0) continue;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    const t0 = entry.startAt;

    for (const point of entry.envelope) {
      const at = t0 + point.time;
      if (point.type === 'set') {
        gain.gain.setValueAtTime(point.gain, at);
      } else {
        gain.gain.linearRampToValueAtTime(point.gain, at);
      }
    }

    source.connect(gain);
    gain.connect(ctx.destination);
    source.start(t0, entry.segment.mediaStart, audible + 0.05);
  }

  return ctx.startRendering();
}
