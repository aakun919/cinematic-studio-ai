import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { alignScriptToAnalysis, splitScriptSentences } from './scriptAlign.ts';
import type { TranscriptAnalysis } from '../types.ts';

function fixture(name: string): string {
  return readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf-8');
}

function asrAnalysis(text: string): TranscriptAnalysis {
  // 1文字 0.1 秒のトークン列を持つ単一 cue
  const chars = Array.from(text);
  return {
    id: 'tr-asr', mediaId: 'media-1', engine: 'whisperx small', language: 'ja', createdAt: 0,
    cues: [{
      id: 'cue-1', start: 0, end: chars.length * 0.1, text,
      words: chars.map((ch, i) => ({ text: ch, start: i * 0.1, end: (i + 1) * 0.1 })),
    }],
  };
}

describe('Package 7a — splitScriptSentences', () => {
  it('句読点と改行で文へ分け、空白を除く', () => {
    assert.deepEqual(
      splitScriptSentences('あいう。えお\nかきく！ さしす'),
      ['あいう。', 'えお', 'かきく！', 'さしす'],
    );
  });
});

describe('Package 7a — alignScriptToAnalysis', () => {
  it('置換: ASR の誤りを台本の文字で直し、時刻は ASR 由来になる', () => {
    const result = alignScriptToAnalysis('それが音ハメです。', asrAnalysis('それが音はめです。'), 100);
    assert.ok(result);
    assert.equal(result.stats.substituted, 2); // は→ハ、め→メ
    assert.equal(result.stats.equal, 7);
    const cue = result.analysis.cues[0];
    assert.equal(cue.text, 'それが音ハメです。');
    assert.equal(result.analysis.engine, 'whisperx small+script');
    // ハ の時刻は ASR の は (index 4 → 0.4〜0.5) を引き継ぐ
    const ha = cue.words.find(w => w.text.includes('ハ'));
    assert.ok(ha);
    assert.ok(Math.abs(ha.start - 0.4) < 1e-9);
  });

  it('挿入: 台本側の追加文字は前後の時刻から補間される', () => {
    const result = alignScriptToAnalysis('あいうえお。', asrAnalysis('あいえお。'), 100);
    assert.ok(result);
    assert.equal(result.stats.interpolated, 1); // う
    const cue = result.analysis.cues[0];
    assert.equal(cue.text, 'あいうえお。');
    const starts = cue.words.map(w => w.start);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] >= starts[i - 1]);
    const u = cue.words.find(w => w.text.includes('う'));
    assert.ok(u);
    assert.ok(u.start >= 0.2 && u.start < 0.3); // い(0.1-0.2) と え(0.2-0.3) の間
  });

  it('削除: ASR 側の余分な文字は落とされる', () => {
    const result = alignScriptToAnalysis('あいう。', asrAnalysis('あいxう。'), 100);
    assert.ok(result);
    assert.equal(result.stats.deleted, 1);
    assert.equal(result.analysis.cues[0].text, 'あいう。');
  });

  it('文ごとに cue が分かれ、句読点は直前トークンへ統合される', () => {
    const result = alignScriptToAnalysis('あいう。えお。', asrAnalysis('あいう。えお。'), 100);
    assert.ok(result);
    assert.equal(result.analysis.cues.length, 2);
    assert.equal(result.analysis.cues[0].text, 'あいう。');
    assert.equal(result.analysis.cues[1].text, 'えお。');
    // トークンを連結すると cue.text に一致する
    for (const cue of result.analysis.cues) {
      assert.equal(cue.words.map(w => w.text).join(''), cue.text);
    }
  });

  it('台本が空・ASR が空なら null', () => {
    assert.equal(alignScriptToAnalysis('  \n ', asrAnalysis('あ')), null);
    const empty: TranscriptAnalysis = {
      id: 'tr-empty', mediaId: 'm', engine: 'x', language: 'ja', createdAt: 0, cues: [],
    };
    assert.equal(alignScriptToAnalysis('あいう。', empty), null);
  });

  it('試作フィクスチャ: ASR 生文へ台本を対応付けると表示文が復元される', () => {
    const raw = JSON.parse(fixture('transcript.fixture.json')) as {
      segments: { start: number; end: number; text: string; words: { word: string; start: number; end: number }[] }[];
      display_phrases: { text: string }[];
    };
    // ASR 生文 (音はめ / 白 / 図れば を含む) から解析を作る
    const asr: TranscriptAnalysis = {
      id: 'tr-raw', mediaId: 'media-narration', engine: 'whisperx small', language: 'ja', createdAt: 0,
      cues: raw.segments.map((s, i) => ({
        id: `raw-${i + 1}`, start: s.start, end: s.end, text: s.text,
        words: s.words.map(w => ({ text: w.word, start: w.start, end: w.end })),
      })),
    };
    const script = raw.display_phrases.map(p => p.text).join('');
    const result = alignScriptToAnalysis(script, asr, 100);
    assert.ok(result);
    // cue 文は台本の文と一致する
    assert.deepEqual(
      result.analysis.cues.map(c => c.text),
      raw.display_phrases.map(p => p.text),
    );
    // 誤り3箇所 (音はめ=2字、白→拍、図→測) が置換として数えられる
    assert.ok(result.stats.substituted >= 3, `substituted=${result.stats.substituted}`);
    assert.ok(result.stats.equal >= 80, `equal=${result.stats.equal}`);
    // トークン開始時刻は単調非減少で、連結すると cue 文になる
    for (const cue of result.analysis.cues) {
      assert.equal(cue.words.map(w => w.text).join(''), cue.text);
      for (let i = 1; i < cue.words.length; i++) {
        assert.ok(cue.words[i].start >= cue.words[i - 1].start);
      }
      assert.ok(cue.end > cue.start);
    }
  });
});
