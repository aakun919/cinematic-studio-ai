import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeSnapTargets, mappedBeatTimesForState } from './snapTargets.ts';
import type { Clip, ProjectAnalyses, Track } from '../types.ts';

function clip(overrides: Partial<Clip>): Clip {
  return {
    id: 'c1', mediaId: 'media-bgm', trackId: 't-audio', startTime: 0, duration: 10,
    mediaStart: 0, label: 'clip', x: 0, y: 0, scale: 1, rotation: 0,
    fadeIn: 0, fadeOut: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0,
    ...overrides,
  };
}

function track(clips: Clip[]): Track {
  return { id: 't-audio', type: 'audio', label: 'Audio', muted: false, locked: false, clips };
}

const analyses: ProjectAnalyses = {
  beats: [{
    id: 'b1', mediaId: 'media-bgm', engine: 'librosa', tempoBpm: 120,
    beatTimes: [0.5, 1.0, 1.5, 20.0], createdAt: 0,
  }],
  transcripts: [],
};

describe('Package 5 — mappedBeatTimesForState', () => {
  it('ビートをクリップ配置で写像し、範囲外を落とす', () => {
    const tracks = [track([clip({ startTime: 2, mediaStart: 0.5, duration: 18 })])];
    assert.deepEqual(mappedBeatTimesForState(tracks, analyses), [2.0, 2.5, 3.0]);
  });

  it('mediaId が一致しないクリップには写像しない', () => {
    const tracks = [track([clip({ mediaId: 'other' })])];
    assert.deepEqual(mappedBeatTimesForState(tracks, analyses), []);
  });

  it('解析がなければ空', () => {
    const tracks = [track([clip({})])];
    assert.deepEqual(mappedBeatTimesForState(tracks, { beats: [], transcripts: [] }), []);
  });
});

describe('Package 5 — computeSnapTargets', () => {
  it('解析なしでは従来候補 {0, 再生ヘッド, クリップ端点} と同一', () => {
    const tracks = [track([clip({ startTime: 3, duration: 4 })])];
    assert.deepEqual(computeSnapTargets(tracks, 1.5), [0, 1.5, 3, 7]);
  });

  it('ビート時刻が加わり、昇順・重複なしになる', () => {
    const tracks = [track([clip({ startTime: 2, mediaStart: 0.5, duration: 18 })])];
    const beats = mappedBeatTimesForState(tracks, analyses);
    assert.deepEqual(computeSnapTargets(tracks, 2.5, beats), [0, 2, 2.5, 3, 20]);
  });
});
