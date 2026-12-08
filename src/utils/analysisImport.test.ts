import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseBeatsJson, parseTranscriptJson, parseSrt, normalizeTokens } from './analysisImport.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf-8');
}

describe('Package 5 — parseBeatsJson', () => {
  it('試作 beats.json を BeatAnalysis へ変換する', () => {
    const raw = JSON.parse(fixture('beats.fixture.json'));
    const a = parseBeatsJson(raw, 'media-bgm', 1000);
    assert.ok(a);
    assert.equal(a.mediaId, 'media-bgm');
    assert.equal(a.tempoBpm, 117.454);
    assert.equal(a.beatTimes.length, 10);
    assert.equal(a.createdAt, 1000);
    for (let i = 1; i < a.beatTimes.length; i++) {
      assert.ok(a.beatTimes[i] > a.beatTimes[i - 1]);
    }
  });

  it('不正な時刻 (重複・負・非数値) を整える', () => {
    const a = parseBeatsJson({ estimated_tempo_bpm: 120, beat_times: [1.0, 0.5, 0.5, -1, 'x', 2.0] }, 'm', 1);
    assert.ok(a);
    assert.deepEqual(a.beatTimes, [0.5, 1.0, 2.0]);
  });

  it('ビートが取れない入力は null', () => {
    assert.equal(parseBeatsJson(null, 'm'), null);
    assert.equal(parseBeatsJson({}, 'm'), null);
    assert.equal(parseBeatsJson({ beat_times: [] }, 'm'), null);
    assert.equal(parseBeatsJson({ beat_times: ['a'] }, 'm'), null);
  });
});

describe('Package 5 — parseTranscriptJson', () => {
  it('試作 transcript.json の display_phrases を cue 化する', () => {
    const raw = JSON.parse(fixture('transcript.fixture.json'));
    const a = parseTranscriptJson(raw, 'media-narration', 2000);
    assert.ok(a);
    assert.equal(a.cues.length, 5);
    assert.equal(a.cues[0].text, '音に合わせて画面が切り替わる。');
    assert.equal(a.cues[0].start, 1.051);
    assert.equal(a.language, 'ja');
  });

  it('句読点の長さ0トークンは直前へ統合され、トークン再構成が文と一致する', () => {
    const raw = JSON.parse(fixture('transcript.fixture.json'));
    const a = parseTranscriptJson(raw, 'media-narration', 2000);
    assert.ok(a);
    for (const cue of a.cues) {
      assert.equal(cue.words.map(w => w.text).join(''), cue.text);
      for (const w of cue.words) {
        assert.ok(w.start >= cue.start && w.end <= cue.end && w.end > w.start);
      }
    }
  });

  it('display_phrases がなければ segments[].words へフォールバックする', () => {
    const a = parseTranscriptJson({
      segments: [{ start: 0, end: 2, text: 'こんにちは', words: [
        { word: 'こん', start: 0, end: 1 },
        { word: 'にちは', start: 1, end: 2 },
      ] }],
    }, 'm', 3);
    assert.ok(a);
    assert.equal(a.cues.length, 1);
    assert.equal(a.cues[0].words.length, 2);
  });

  it('start>=end の cue は落とし、使える cue がなければ null', () => {
    assert.equal(parseTranscriptJson({ display_phrases: [{ start: 2, end: 1, text: 'x', chars: [] }] }, 'm'), null);
    assert.equal(parseTranscriptJson('nope', 'm'), null);
  });
});

describe('Package 5 — normalizeTokens', () => {
  it('cue 範囲へクランプし、長さ0トークンを直前へ統合する', () => {
    const out = normalizeTokens([
      { text: 'あ', start: -1, end: 0.5 },
      { text: '、', start: 0.5, end: 0.5 },
      { text: 'い', start: 0.5, end: 99 },
    ], 0, 2);
    assert.deepEqual(out, [
      { text: 'あ、', start: 0, end: 0.5 },
      { text: 'い', start: 0.5, end: 2 },
    ]);
  });
});

describe('Package 5 — parseSrt', () => {
  it('試作 SRT を cue 化する (トークンなし)', () => {
    const a = parseSrt(fixture('subtitles.fixture.srt'), 'media-narration', 4000);
    assert.ok(a);
    assert.equal(a.cues.length, 5);
    assert.equal(a.cues[0].start, 1.051);
    assert.equal(a.cues[0].end, 2.915);
    assert.deepEqual(a.cues[0].words, []);
    assert.equal(a.engine, 'srt-import');
  });

  it('壊れた SRT は null', () => {
    assert.equal(parseSrt('', 'm'), null);
    assert.equal(parseSrt('ただの文章', 'm'), null);
  });
});
