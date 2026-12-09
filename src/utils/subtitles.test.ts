import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTranscriptJson } from './analysisImport.ts';
import {
  activeWordIndexAt, clipsToSrt, cuesToSrt, generateSubtitleClips, mediaToTimeline,
  reconcileSubtitleWords, shiftSubtitleClips,
} from './subtitles.ts';
import { editorReducer, initialState } from '../store.ts';
import type { Clip, Track, TranscriptAnalysis } from '../types.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf-8');
}

function sampleAnalysis(): TranscriptAnalysis {
  return {
    id: 'tr-1',
    mediaId: 'media-narration',
    engine: 'whisperx small',
    language: 'ja',
    createdAt: 0,
    cues: [
      { id: 'cue-1', start: 1.0, end: 3.0, text: 'あいう', words: [
        { text: 'あ', start: 1.0, end: 1.5 },
        { text: 'い', start: 1.5, end: 2.0 },
        { text: 'う', start: 2.0, end: 3.0 },
      ] },
      { id: 'cue-2', start: 4.0, end: 5.0, text: 'えお', words: [] },
      { id: 'cue-3', start: 30.0, end: 32.0, text: '範囲外', words: [] },
    ],
  };
}

describe('Package 5 — generateSubtitleClips', () => {
  it('cue を配置写像でタイムライン上の text クリップにする', () => {
    const clips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 2.0, mediaStart: 0.5, duration: 18 },
      'track-text-1',
      cue => `sub-${cue.id}`,
    );
    assert.equal(clips.length, 2); // cue-3 は範囲外
    const c1 = clips[0];
    // 開始時刻 = 写像した cue 開始と一致 (1e-9 以内)
    assert.ok(Math.abs(c1.startTime - mediaToTimeline(1.0, { startTime: 2.0, mediaStart: 0.5, duration: 18 })) < 1e-9);
    assert.equal(c1.startTime, 2.5);
    assert.equal(c1.duration, 2.0);
    assert.equal(c1.text, 'あいう');
    assert.equal(c1.subtitleCueId, 'cue-1');
    assert.equal(c1.trackId, 'track-text-1');
    assert.deepEqual(c1.subtitleWords, [
      { text: 'あ', start: 0, end: 0.5 },
      { text: 'い', start: 0.5, end: 1.0 },
      { text: 'う', start: 1.0, end: 2.0 },
    ]);
  });

  it('部分的に重なる cue は範囲内へクランプされる', () => {
    const clips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 0, mediaStart: 2.0, duration: 3 }, // 素材 2.0〜5.0 秒
      'track-text-1',
      cue => `sub-${cue.id}`,
    );
    assert.equal(clips.length, 2);
    assert.equal(clips[0].startTime, 0); // cue-1 は 2.0 秒からにクランプ
    assert.equal(clips[0].duration, 1.0);
    assert.deepEqual(clips[0].subtitleWords, [{ text: 'う', start: 0, end: 1.0 }]);
    assert.equal(clips[1].startTime, 2.0);
  });

  it('字幕スタイル既定値 (下部寄せ・フォント) が付く', () => {
    const clips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 0, mediaStart: 0, duration: 20 },
      'track-text-1',
      cue => `sub-${cue.id}`,
    );
    assert.equal(clips[0].y, 38);
    assert.equal(clips[0].fontSize, 40);
    assert.equal(clips[0].textAlign, 'center');
  });
});

describe('Package 5 — activeWordIndexAt', () => {
  const words = [
    { text: 'あ', start: 0, end: 0.5 },
    { text: 'い', start: 0.5, end: 1.0 },
  ];
  it('開始時刻は含む (start inclusive)', () => {
    assert.equal(activeWordIndexAt(words, 0), 0);
    assert.equal(activeWordIndexAt(words, 0.5), 1);
    assert.equal(activeWordIndexAt(words, 0.4999), 0);
  });
  it('範囲外・トークンなしは -1', () => {
    assert.equal(activeWordIndexAt(words, 1.0), -1);
    assert.equal(activeWordIndexAt(words, -0.1), -1);
    assert.equal(activeWordIndexAt([], 0), -1);
    assert.equal(activeWordIndexAt(undefined, 0), -1);
  });
});

describe('Package 5 — SRT 書き出し', () => {
  it('試作 cue から生成した SRT が元の SRT と完全一致する (往復)', () => {
    const analysis = parseTranscriptJson(JSON.parse(fixture('transcript.fixture.json')), 'media-narration', 1);
    assert.ok(analysis);
    assert.equal(cuesToSrt(analysis.cues), fixture('subtitles.fixture.srt'));
  });

  it('clipsToSrt は text クリップを開始順に並べる', () => {
    const clips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 10, mediaStart: 0, duration: 20 },
      'track-text-1',
      cue => `sub-${cue.id}`,
    );
    const srt = clipsToSrt(clips);
    assert.ok(srt.startsWith('1\n00:00:11,000 --> 00:00:13,000\nあいう'));
    assert.ok(srt.includes('2\n00:00:14,000 --> 00:00:15,000\nえお'));
  });

  it('clipsToSrt は字幕クリップがあればタイトル等の通常テキストを含めない', () => {
    const subtitleClips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 10, mediaStart: 0, duration: 20 },
      'track-text-1',
      cue => `sub-${cue.id}`,
    );
    const titleClip: Clip = {
      ...subtitleClips[0],
      id: 'title-1',
      startTime: 2,
      duration: 6,
      text: 'Opening Title',
      subtitleCueId: undefined,
      subtitleWords: undefined,
      subtitleSourceId: undefined,
    };
    const srt = clipsToSrt([titleClip, ...subtitleClips]);
    assert.ok(!srt.includes('Opening Title'));
    assert.ok(srt.startsWith('1\n00:00:11,000 --> 00:00:13,000\nあいう'));
  });

  it('clipsToSrt は字幕クリップが無ければ全 text クリップを対象にする', () => {
    const clips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 10, mediaStart: 0, duration: 20 },
      'track-text-1',
      cue => `sub-${cue.id}`,
    ).map(c => ({ ...c, subtitleCueId: undefined, subtitleWords: undefined, subtitleSourceId: undefined }));
    const srt = clipsToSrt(clips);
    assert.ok(srt.includes('あいう'));
    assert.ok(srt.includes('えお'));
  });

  it('空入力は空文字', () => {
    assert.equal(cuesToSrt([]), '');
    assert.equal(clipsToSrt([]), '');
  });
});

describe('Package 7a — DTW シフトと subtitleSourceId', () => {
  it('shiftSec +0.075 で字幕開始が 75ms 遅れ、subtitleSourceId が付く', () => {
    const clips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 0, mediaStart: 0, duration: 20 },
      'track-text-1',
      cue => `sub-${cue.id}`,
      { shiftSec: 0.075 },
    );
    assert.ok(Math.abs(clips[0].startTime - 1.075) < 1e-9);
    assert.equal(clips[0].subtitleSourceId, 'tr-1');
    // トークンも同じだけ遅れる (クリップ内相対は不変)
    assert.deepEqual(clips[0].subtitleWords?.[0], { text: 'あ', start: 0, end: 0.5 });
  });

  it('シフトで範囲外へ出た cue はクランプ・除外される', () => {
    const clips = generateSubtitleClips(
      sampleAnalysis(),
      { startTime: 0, mediaStart: 0, duration: 4.05 },
      'track-text-1',
      cue => `sub-${cue.id}`,
      { shiftSec: 0.075 },
    );
    // cue-2 (4.0-5.0) は 4.075 開始となり範囲外で除外
    assert.equal(clips.length, 1);
  });
});

function textClip(overrides: Partial<Clip>): Clip {
  return {
    id: 'sub-1', mediaId: '', trackId: 'track-text-1',
    startTime: 2, duration: 2, mediaStart: 0, label: '字幕',
    x: 0, y: 38, scale: 1, rotation: 0, fadeIn: 0, fadeOut: 0,
    brightness: 0, contrast: 0, saturation: 0, temperature: 0,
    text: 'あいう',
    subtitleWords: [
      { text: 'あ', start: 0, end: 0.5 },
      { text: 'い', start: 0.5, end: 1.0 },
      { text: 'う', start: 1.0, end: 2.0 },
    ],
    subtitleCueId: 'cue-1',
    subtitleSourceId: 'tr-1',
    ...overrides,
  };
}

function textTrack(clips: Clip[]): Track {
  return { id: 'track-text-1', type: 'text', label: 'Subtitles', muted: false, locked: false, clips };
}

describe('Package 7a — shiftSubtitleClips', () => {
  it('sourceId 単位で一律にずらす', () => {
    const tracks = [textTrack([
      textClip({ id: 'sub-1', startTime: 2 }),
      textClip({ id: 'sub-2', startTime: 5, subtitleCueId: 'cue-2' }),
    ])];
    const shifted = shiftSubtitleClips(tracks, { sourceId: 'tr-1' }, 0.05);
    assert.ok(Math.abs(shifted[0].clips[0].startTime - 2.05) < 1e-9);
    assert.ok(Math.abs(shifted[0].clips[1].startTime - 5.05) < 1e-9);
  });

  it('0 未満へは行かず、対象外クリップと重ならない範囲でクランプされる', () => {
    const title = textClip({
      id: 'title-1', startTime: 0, duration: 1.5, text: 'Title',
      subtitleWords: undefined, subtitleCueId: undefined, subtitleSourceId: undefined,
    });
    const tracks = [textTrack([title, textClip({ id: 'sub-1', startTime: 2 })])];
    // -1 秒要求: タイトル終端 1.5 までしか戻れない (-0.5)
    const shifted = shiftSubtitleClips(tracks, { sourceId: 'tr-1' }, -1);
    const sub = shifted[0].clips.find(c => c.id === 'sub-1');
    assert.ok(sub);
    assert.ok(Math.abs(sub.startTime - 1.5) < 1e-9);
    // +10 秒要求: 後続の対象外クリップが無いのでそのまま
    const shifted2 = shiftSubtitleClips(tracks, { sourceId: 'tr-1' }, 10);
    assert.ok(Math.abs((shifted2[0].clips.find(c => c.id === 'sub-1')?.startTime ?? 0) - 12) < 1e-9);
  });

  it('単一クリップ指定では隣の字幕クリップも障害物になる', () => {
    const tracks = [textTrack([
      textClip({ id: 'sub-1', startTime: 2, duration: 2 }),
      textClip({ id: 'sub-2', startTime: 4.1, duration: 2, subtitleCueId: 'cue-2' }),
    ])];
    const shifted = shiftSubtitleClips(tracks, { clipId: 'sub-1' }, 0.5);
    const sub1 = shifted[0].clips.find(c => c.id === 'sub-1');
    assert.ok(sub1);
    assert.ok(Math.abs(sub1.startTime - 2.1) < 1e-9); // 隙間 0.1 まで
  });

  it('適用量 0 なら元の tracks を返す', () => {
    const tracks = [textTrack([textClip({ id: 'sub-1', startTime: 0 })])];
    assert.equal(shiftSubtitleClips(tracks, { sourceId: 'tr-1' }, -0.05), tracks);
    assert.equal(shiftSubtitleClips(tracks, { sourceId: 'none' }, 0.05), tracks);
  });

  it('store: SHIFT_SUBTITLE_CLIPS は Undo 可能で、GENERATE は shiftSec を受ける', () => {
    const withAnalysis = editorReducer(initialState, {
      type: 'IMPORT_TRANSCRIPT_ANALYSIS', analysis: sampleAnalysis(),
    });
    const placed = editorReducer(withAnalysis, { type: 'ADD_MEDIA_ITEM', item: {
      id: 'media-narration', name: 'narration.mp3', type: 'audio', duration: 20,
      thumbnail: '', tags: [], addedAt: 0, isLocalFile: true, loadStatus: 'ready',
    } });
    const withClip = editorReducer(placed, { type: 'ADD_CLIP_FROM_MEDIA', mediaId: 'media-narration' });
    const generated = editorReducer(withClip, {
      type: 'GENERATE_SUBTITLES', transcriptId: 'tr-1', shiftSec: 0.075,
    });
    const subClips = generated.tracks.flatMap(t => t.clips).filter(c => c.subtitleSourceId === 'tr-1');
    assert.ok(subClips.length >= 1);
    const firstStart = Math.min(...subClips.map(c => c.startTime));
    const shifted = editorReducer(generated, {
      type: 'SHIFT_SUBTITLE_CLIPS', sourceId: 'tr-1', deltaSec: 0.05,
    });
    const shiftedFirst = Math.min(
      ...shifted.tracks.flatMap(t => t.clips).filter(c => c.subtitleSourceId === 'tr-1').map(c => c.startTime),
    );
    assert.ok(Math.abs(shiftedFirst - (firstStart + 0.05)) < 1e-9);
    const undone = editorReducer(shifted, { type: 'UNDO' });
    const undoneFirst = Math.min(
      ...undone.tracks.flatMap(t => t.clips).filter(c => c.subtitleSourceId === 'tr-1').map(c => c.startTime),
    );
    assert.ok(Math.abs(undoneFirst - firstStart) < 1e-9);
  });
});

describe('Package 7a — reconcileSubtitleWords', () => {
  it('文字数が同じならトークン時刻を保って文字だけ差し替える', () => {
    const clip = textClip({});
    const result = reconcileSubtitleWords(clip, 'かきく');
    assert.deepEqual(result.subtitleWords, [
      { text: 'か', start: 0, end: 0.5 },
      { text: 'き', start: 0.5, end: 1.0 },
      { text: 'く', start: 1.0, end: 2.0 },
    ]);
  });

  it('複数文字トークンでも文字数配分を保つ', () => {
    const clip = textClip({
      subtitleWords: [
        { text: 'あい', start: 0, end: 1 },
        { text: 'う', start: 1, end: 2 },
      ],
    });
    const result = reconcileSubtitleWords(clip, 'かきく');
    assert.deepEqual(result.subtitleWords, [
      { text: 'かき', start: 0, end: 1 },
      { text: 'く', start: 1, end: 2 },
    ]);
  });

  it('文字数が変わればトークンを解除する', () => {
    const clip = textClip({});
    assert.deepEqual(reconcileSubtitleWords(clip, 'あいうえ'), { subtitleWords: undefined });
    assert.deepEqual(reconcileSubtitleWords(clip, 'あい'), { subtitleWords: undefined });
  });

  it('トークンが無いクリップでは何もしない', () => {
    const clip = textClip({ subtitleWords: undefined });
    assert.deepEqual(reconcileSubtitleWords(clip, '新しい文'), {});
  });

  it('store: COMMIT_CLIP_CHANGE のテキスト編集で整合が取られる', () => {
    const track = textTrack([textClip({})]);
    const state = { ...initialState, tracks: [track] };
    const same = editorReducer(state, {
      type: 'COMMIT_CLIP_CHANGE', clipId: 'sub-1', changes: { text: 'かきく' },
    });
    assert.equal(same.tracks[0].clips[0].subtitleWords?.[0].text, 'か');
    const diff = editorReducer(state, {
      type: 'COMMIT_CLIP_CHANGE', clipId: 'sub-1', changes: { text: 'かきくけ' },
    });
    assert.equal(diff.tracks[0].clips[0].subtitleWords, undefined);
    assert.equal(diff.tracks[0].clips[0].text, 'かきくけ');
  });
});
