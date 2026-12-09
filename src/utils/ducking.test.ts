import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DUCKING_SETTINGS,
  combineEnvelopes,
  duckingGainPoints,
  mergeRanges,
  segmentEnvelopeWithDucking,
  speechRangesForState,
  transcriptSourceMediaIds,
} from './ducking.ts';
import { fadeEnvelopePoints } from './audioMixdown.ts';
import { editorReducer, initialState } from '../store.ts';
import type { AudioSegment } from './audioEngine.ts';
import type { Clip, ProjectAnalyses, Track } from '../types.ts';

function makeClip(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1', mediaId: 'media-1', trackId: 'track-1',
    startTime: 0, duration: 10, mediaStart: 0, label: 'Clip',
    x: 0, y: 0, scale: 1, rotation: 0, fadeIn: 0, fadeOut: 0,
    brightness: 0, contrast: 0, saturation: 0, temperature: 0,
    ...overrides,
  };
}

function makeTrack(overrides: Partial<Track>): Track {
  return { id: 'track-1', type: 'audio', label: 'Audio', muted: false, locked: false, clips: [], ...overrides };
}

function segment(overrides: Partial<AudioSegment> = {}): AudioSegment {
  return {
    clipId: 'c1', trackId: 't1', mediaId: 'bgm',
    clipStart: 0, clipDuration: 20, delay: 0, startOffset: 0,
    mediaStart: 0, duration: 20, fadeIn: 0, fadeOut: 0,
    ...overrides,
  };
}

const ANALYSES: ProjectAnalyses = {
  beats: [],
  transcripts: [{
    id: 'tr-1', mediaId: 'narration', engine: 'whisperx', language: 'ja', createdAt: 0,
    cues: [
      { id: 'cue-1', start: 1.0, end: 3.0, text: 'あいう', words: [] },
      { id: 'cue-2', start: 3.2, end: 5.0, text: 'えお', words: [] },
      { id: 'cue-3', start: 30.0, end: 32.0, text: '範囲外', words: [] },
    ],
  }],
};

describe('Package 7a — speechRangesForState', () => {
  it('cue を配置写像でタイムライン区間へ変換し、パディングと統合を行う', () => {
    const tracks = [makeTrack({
      clips: [makeClip({ id: 'n1', mediaId: 'narration', startTime: 2.0, mediaStart: 0.5, duration: 18 })],
    })];
    const ranges = speechRangesForState(tracks, ANALYSES);
    // cue1: 2+(1-0.5)-0.05=2.45 〜 2+(3-0.5)+0.05=4.55
    // cue2: 4.65 〜 6.55 (cue1 と重ならない)
    assert.equal(ranges.length, 2);
    assert.ok(Math.abs(ranges[0].start - 2.45) < 1e-9);
    assert.ok(Math.abs(ranges[0].end - 4.55) < 1e-9);
    assert.ok(Math.abs(ranges[1].start - 4.65) < 1e-9);
    assert.ok(Math.abs(ranges[1].end - 6.55) < 1e-9);
  });

  it('ミュートされたトラックの発話も区間として数える', () => {
    const tracks = [makeTrack({
      muted: true,
      clips: [makeClip({ id: 'n1', mediaId: 'narration', startTime: 0, mediaStart: 0, duration: 20 })],
    })];
    assert.equal(speechRangesForState(tracks, ANALYSES).length, 2);
  });

  it('transcriptSourceMediaIds は文字起こし対象素材を返す', () => {
    assert.deepEqual([...transcriptSourceMediaIds(ANALYSES)], ['narration']);
  });
});

describe('Package 7a — duckingGainPoints', () => {
  const settings = { enabled: true, amountDb: -12 };
  const duckGain = Math.pow(10, -12 / 20);

  it('発話中は減衰ゲイン、アタック/リリースで線形に遷移する', () => {
    const pts = duckingGainPoints([{ start: 5, end: 8 }], segment(), settings);
    const at = (t: number) => pts.find(p => Math.abs(p.time - t) < 1e-9)?.gain;
    assert.equal(at(0), 1);
    assert.equal(at(4.9), 1); // アタック開始
    assert.ok(Math.abs((at(5) ?? 0) - duckGain) < 1e-9);
    assert.ok(Math.abs((at(8) ?? 0) - duckGain) < 1e-9);
    assert.equal(at(8.3), 1); // リリース完了
    assert.equal(at(20), 1);
  });

  it('隙間が attack+release 以下の発話区間は統合され、間でゲインが戻らない', () => {
    const pts = duckingGainPoints(
      [{ start: 5, end: 6 }, { start: 6.2, end: 7 }],
      segment(),
      settings,
    );
    // 統合されるため 6.2 のアタック開始 (6.1) へ戻るポイントは無い
    assert.equal(pts.find(p => Math.abs(p.time - 6.1) < 1e-9), undefined);
    const at62 = pts.find(p => Math.abs(p.time - 6.2) < 1e-9);
    assert.equal(at62, undefined);
    assert.ok(Math.abs((pts.find(p => Math.abs(p.time - 5) < 1e-9)?.gain ?? 0) - duckGain) < 1e-9);
  });

  it('セグメント途中から発話中なら開始ゲインは減衰値になる', () => {
    const pts = duckingGainPoints(
      [{ start: 5, end: 8 }],
      segment({ clipStart: 0, startOffset: 6, duration: 14 }),
      settings,
    );
    assert.equal(pts[0].time, 0);
    assert.ok(Math.abs(pts[0].gain - duckGain) < 1e-9);
  });

  it('無効・減衰0dB・発話なしでは空', () => {
    assert.deepEqual(duckingGainPoints([{ start: 5, end: 8 }], segment(), DEFAULT_DUCKING_SETTINGS), []);
    assert.deepEqual(duckingGainPoints([{ start: 5, end: 8 }], segment(), { enabled: true, amountDb: 0 }), []);
    assert.deepEqual(duckingGainPoints([], segment(), settings), []);
  });
});

describe('Package 7a — combineEnvelopes / segmentEnvelopeWithDucking', () => {
  it('フェードとダッキングが乗算合成される', () => {
    const seg = segment({ fadeIn: 10 });
    const fade = fadeEnvelopePoints(seg);
    const combined = segmentEnvelopeWithDucking(
      seg, fade, [{ start: 5, end: 8 }], { enabled: true, amountDb: -12 }, new Set(['narration']),
    );
    // t=5: fade=0.5, duck=10^(-12/20) → 積
    const at5 = combined.find(p => Math.abs(p.time - 5) < 1e-9);
    assert.ok(at5);
    assert.ok(Math.abs(at5.gain - 0.5 * Math.pow(10, -12 / 20)) < 1e-9);
  });

  it('発話素材自身のセグメントはダッキングされない', () => {
    const seg = segment({ mediaId: 'narration' });
    const fade = fadeEnvelopePoints(seg);
    const combined = segmentEnvelopeWithDucking(
      seg, fade, [{ start: 5, end: 8 }], { enabled: true, amountDb: -12 }, new Set(['narration']),
    );
    assert.deepEqual(combined, fade);
  });

  it('combineEnvelopes は空のダッキングでフェードをそのまま返す', () => {
    const fade = fadeEnvelopePoints(segment({ fadeIn: 1 }));
    assert.deepEqual(combineEnvelopes(fade, []), fade);
  });

  it('mergeRanges は隙間閾値で統合する', () => {
    assert.equal(mergeRanges([{ start: 0, end: 1 }, { start: 1.2, end: 2 }], 0.4).length, 1);
    assert.equal(mergeRanges([{ start: 0, end: 1 }, { start: 1.2, end: 2 }], 0).length, 2);
  });
});

describe('Package 7a — store SET_DUCKING', () => {
  it('既定は OFF / -12dB で、SET_DUCKING がクランプして更新する', () => {
    assert.deepEqual(initialState.ducking, { enabled: false, amountDb: -12 });
    const on = editorReducer(initialState, { type: 'SET_DUCKING', enabled: true, amountDb: -30 });
    assert.deepEqual(on.ducking, { enabled: true, amountDb: -24 });
    assert.equal(on.saveStatus, 'unsaved');
    const off = editorReducer(on, { type: 'SET_DUCKING', enabled: false });
    assert.deepEqual(off.ducking, { enabled: false, amountDb: -24 });
  });
});
