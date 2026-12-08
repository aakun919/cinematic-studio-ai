import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateMusicSyncSuggestions, splitClipAtTimes, MIN_CLIP_DURATION } from './musicSync.ts';
import { editorReducer, initialState } from '../store.ts';
import type { Clip, ProjectAnalyses, Track } from '../types.ts';

function makeClip(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    mediaId: 'media-1',
    trackId: 'track-1',
    startTime: 0,
    duration: 10,
    mediaStart: 0,
    label: 'Clip',
    x: 0, y: 0, scale: 1, rotation: 0,
    fadeIn: 0, fadeOut: 0,
    brightness: 0, contrast: 0, saturation: 0, temperature: 0,
    ...overrides,
  };
}

function makeTrack(overrides: Partial<Track>): Track {
  return { id: 'track-1', type: 'video', label: 'Video', muted: false, locked: false, clips: [], ...overrides };
}

describe('Package 6 — splitClipAtTimes', () => {
  it('分割で総尺と mediaStart の連続性が保たれる', () => {
    const clip = makeClip({ startTime: 2, duration: 10, mediaStart: 5 });
    const pieces = splitClipAtTimes(clip, [5, 8.5], (_c, i) => `piece-${i}`);
    assert.equal(pieces.length, 3);
    assert.equal(pieces[0].id, 'clip-1');
    assert.equal(pieces[0].startTime, 2);
    assert.equal(pieces[0].duration, 3);
    assert.equal(pieces[0].mediaStart, 5);
    assert.equal(pieces[1].id, 'piece-1');
    assert.equal(pieces[1].startTime, 5);
    assert.equal(pieces[1].duration, 3.5);
    assert.equal(pieces[1].mediaStart, 8);
    assert.equal(pieces[2].startTime, 8.5);
    assert.equal(pieces[2].duration, 3.5);
    assert.equal(pieces[2].mediaStart, 11.5);
    const total = pieces.reduce((s, p) => s + p.duration, 0);
    assert.ok(Math.abs(total - 10) < 1e-9);
    assert.equal(pieces[1].label, 'Clip (Part 2)');
  });

  it('端・間隔が最小長未満の分割位置は採用しない', () => {
    const clip = makeClip({ startTime: 0, duration: 4 });
    const pieces = splitClipAtTimes(clip, [0.1, 1.0, 1.2, 3.9], (_c, i) => `piece-${i}`);
    assert.equal(pieces.length, 2);
    assert.equal(pieces[0].duration, 1.0);
    assert.equal(pieces[1].duration, 3.0);
    for (const p of pieces) assert.ok(p.duration >= MIN_CLIP_DURATION);
  });

  it('有効な分割位置がなければ元のクリップを返す', () => {
    const clip = makeClip({ startTime: 0, duration: 0.5 });
    const pieces = splitClipAtTimes(clip, [0.25], (_c, i) => `piece-${i}`);
    assert.equal(pieces.length, 1);
    assert.equal(pieces[0], clip);
  });

  it('フェードは先頭の fadeIn と末尾の fadeOut のみ残る', () => {
    const clip = makeClip({ startTime: 0, duration: 6, fadeIn: 1.5, fadeOut: 2 });
    const pieces = splitClipAtTimes(clip, [2, 4], (_c, i) => `piece-${i}`);
    assert.equal(pieces[0].fadeIn, 1.5);
    assert.equal(pieces[0].fadeOut, 0);
    assert.equal(pieces[1].fadeIn, 0);
    assert.equal(pieces[1].fadeOut, 0);
    assert.equal(pieces[2].fadeIn, 0);
    assert.equal(pieces[2].fadeOut, 2);
  });

  it('subtitleWords はピース範囲で分割され相対秒になる', () => {
    const clip = makeClip({
      startTime: 10, duration: 4,
      subtitleWords: [
        { text: 'あ', start: 0.5, end: 1.5 },
        { text: 'い', start: 1.8, end: 2.6 },
        { text: 'う', start: 3.0, end: 3.8 },
      ],
    });
    const pieces = splitClipAtTimes(clip, [12], (_c, i) => `piece-${i}`);
    const approx = (actual: { text: string; start: number; end: number }[] | undefined, expected: [string, number, number][]) => {
      assert.ok(actual);
      assert.equal(actual.length, expected.length);
      actual.forEach((w, i) => {
        assert.equal(w.text, expected[i][0]);
        assert.ok(Math.abs(w.start - expected[i][1]) < 1e-9, `start ${w.start}`);
        assert.ok(Math.abs(w.end - expected[i][2]) < 1e-9, `end ${w.end}`);
      });
    };
    approx(pieces[0].subtitleWords, [['あ', 0.5, 1.5], ['い', 1.8, 2]]);
    approx(pieces[1].subtitleWords, [['い', 0, 0.6], ['う', 1, 1.8]]);
  });
});

describe('Package 6 — generateMusicSyncSuggestions', () => {
  const analyses: ProjectAnalyses = {
    beats: [{
      id: 'beat-1',
      mediaId: 'media-bgm',
      engine: 'js-dp-1',
      tempoBpm: 120,
      beatTimes: [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0],
      createdAt: 0,
    }],
    transcripts: [],
  };

  it('配置写像を通して映像クリップへ分割提案を作る', () => {
    const audioClip = makeClip({
      id: 'audio-1', mediaId: 'media-bgm', trackId: 'track-audio',
      startTime: 2, duration: 4, mediaStart: 1.0, label: 'BGM',
    });
    const videoClip = makeClip({
      id: 'video-1', mediaId: 'media-v', trackId: 'track-video',
      startTime: 0, duration: 8, mediaStart: 0, label: '映像',
    });
    const tracks = [
      makeTrack({ id: 'track-video', type: 'video', clips: [videoClip] }),
      makeTrack({ id: 'track-audio', type: 'audio', clips: [audioClip] }),
    ];
    const suggestions = generateMusicSyncSuggestions(tracks, analyses);
    assert.equal(suggestions.length, 1);
    const sg = suggestions[0];
    assert.equal(sg.type, 'music_sync');
    assert.equal(sg.clipId, 'video-1');
    assert.ok(sg.description.includes('120.0 BPM'));
    // 素材内 1.0..5.0 のビートが配置 (開始2s, mediaStart1s) で 2.0..6.0 へ写像される
    assert.deepEqual(sg.payload?.times, [2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0]);
    assert.ok(sg.description.includes('9箇所'));
  });

  it('クリップ端に近いビートと最小間隔未満のビートは除外する', () => {
    const audioClip = makeClip({
      id: 'audio-1', mediaId: 'media-bgm', trackId: 'track-audio',
      startTime: 0, duration: 5, mediaStart: 0,
    });
    const videoClip = makeClip({
      id: 'video-1', mediaId: 'media-v', trackId: 'track-video',
      startTime: 0.4, duration: 2, mediaStart: 0,
    });
    const tracks = [
      makeTrack({ id: 'track-video', type: 'video', clips: [videoClip] }),
      makeTrack({ id: 'track-audio', type: 'audio', clips: [audioClip] }),
    ];
    const suggestions = generateMusicSyncSuggestions(tracks, analyses);
    assert.equal(suggestions.length, 1);
    // クリップ 0.4..2.4 内で端から0.3以上: 1.0, 1.5, 2.0 (0.5は開始から0.1で除外)
    assert.deepEqual(suggestions[0].payload?.times, [1.0, 1.5, 2.0]);
  });

  it('解析対象の配置がなければ提案なし', () => {
    const videoClip = makeClip({ id: 'video-1', mediaId: 'media-v', trackId: 'track-video' });
    const tracks = [makeTrack({ id: 'track-video', type: 'video', clips: [videoClip] })];
    assert.deepEqual(generateMusicSyncSuggestions(tracks, analyses), []);
  });

  it('音声クリップ自体は分割対象にならない', () => {
    const audioClip = makeClip({
      id: 'audio-1', mediaId: 'media-bgm', trackId: 'track-audio',
      startTime: 0, duration: 5, mediaStart: 0,
    });
    const tracks = [makeTrack({ id: 'track-audio', type: 'audio', clips: [audioClip] })];
    assert.deepEqual(generateMusicSyncSuggestions(tracks, analyses), []);
  });
});

describe('Package 6 — ACCEPT_AI_SUGGESTION (music_sync)', () => {
  function stateWithSuggestion() {
    const videoClip = makeClip({
      id: 'video-1', mediaId: 'media-v', trackId: 'track-video',
      startTime: 0, duration: 8, mediaStart: 2, label: '映像',
    });
    const state = {
      ...initialState,
      tracks: [makeTrack({ id: 'track-video', type: 'video', clips: [videoClip] })],
      transitions: [],
      keyframes: [],
      aiStatus: 'suggesting' as const,
      aiSuggestions: [{
        id: 'music-sync-video-1',
        type: 'music_sync' as const,
        description: '「映像」を 120.0 BPM のビート 3箇所で分割して音ハメします',
        clipId: 'video-1',
        accepted: null,
        payload: {
          kind: 'split_at_beats' as const,
          clipId: 'video-1',
          times: [2, 4, 6],
          tempoBpm: 120,
          beatCount: 16,
        },
      }],
    };
    return state;
  }

  it('承認でビート位置に分割され、Undo で戻る', () => {
    const before = stateWithSuggestion();
    const after = editorReducer(before, { type: 'ACCEPT_AI_SUGGESTION', id: 'music-sync-video-1' });
    const clips = after.tracks[0].clips;
    assert.equal(clips.length, 4);
    assert.deepEqual(clips.map(c => c.startTime), [0, 2, 4, 6]);
    assert.deepEqual(clips.map(c => c.mediaStart), [2, 4, 6, 8]);
    assert.equal(clips[0].id, 'video-1');
    assert.equal(after.aiSuggestions[0].accepted, true);

    const undone = editorReducer(after, { type: 'UNDO' });
    assert.equal(undone.tracks[0].clips.length, 1);
    assert.equal(undone.tracks[0].clips[0].duration, 8);
  });

  it('payload なしの music_sync 承認はクリップを変えない (旧モック互換)', () => {
    const state = stateWithSuggestion();
    state.aiSuggestions = [{
      id: 'ai-3', type: 'music_sync', description: 'old mock',
      clipId: 'video-1', accepted: null,
    }];
    const after = editorReducer(state, { type: 'ACCEPT_AI_SUGGESTION', id: 'ai-3' });
    assert.equal(after.tracks[0].clips.length, 1);
    assert.equal(after.tracks[0].clips[0].fadeIn, 0);
    assert.equal(after.aiSuggestions[0].accepted, true);
  });

  it('ロックされたトラックでは分割しない', () => {
    const state = stateWithSuggestion();
    state.tracks = [{ ...state.tracks[0], locked: true }];
    const after = editorReducer(state, { type: 'ACCEPT_AI_SUGGESTION', id: 'music-sync-video-1' });
    assert.equal(after.tracks[0].clips.length, 1);
    assert.equal(after.aiSuggestions[0].accepted, true);
  });
});
