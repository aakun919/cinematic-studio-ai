import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTranscriptJson } from './analysisImport.ts';
import {
  activeWordIndexAt, clipsToSrt, cuesToSrt, generateSubtitleClips, mediaToTimeline,
} from './subtitles.ts';
import type { TranscriptAnalysis } from '../types.ts';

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
    ).map(c => ({ ...c, subtitleCueId: undefined, subtitleWords: undefined }));
    const srt = clipsToSrt(clips);
    assert.ok(srt.includes('あいう'));
    assert.ok(srt.includes('えお'));
  });

  it('空入力は空文字', () => {
    assert.equal(cuesToSrt([]), '');
    assert.equal(clipsToSrt([]), '');
  });
});
