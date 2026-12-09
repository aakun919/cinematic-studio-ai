import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TauriWhisperCppEngine,
  TranscriptionNotImplementedError,
  TranscriptionUnavailableError,
  WebExternalEngine,
  getTranscriptionEngine,
  isTauriRuntime,
  parseWhisperCppJson,
} from './transcription.ts';

/** whisper.cpp -oj 形式の手作りサンプル (offsets=ms, t_dtw=センチ秒) */
function sampleWhisperCppJson() {
  return {
    model: { type: 'large-v3-turbo' },
    params: { language: 'ja' },
    transcription: [
      {
        timestamps: { from: '00:00:00,000', to: '00:00:03,000' },
        offsets: { from: 0, to: 3000 },
        text: ' 音に合わせて画面が切り替わる。それが音ハメです。',
        tokens: [
          { text: '[_BEG_]', offsets: { from: 0, to: 0 }, id: 50364, p: 0.9 },
          { text: ' 音', offsets: { from: 0, to: 200 }, t_dtw: 5, id: 1, p: 0.9 },
          { text: 'に', offsets: { from: 200, to: 400 }, t_dtw: 25, id: 2, p: 0.9 },
          { text: '合わせて', offsets: { from: 400, to: 1000 }, t_dtw: 45, id: 3, p: 0.9 },
          { text: '画面', offsets: { from: 1000, to: 1400 }, t_dtw: 105, id: 4, p: 0.9 },
          { text: 'が', offsets: { from: 1400, to: 1600 }, t_dtw: 145, id: 5, p: 0.9 },
          { text: '切り替わる', offsets: { from: 1600, to: 2400 }, t_dtw: 165, id: 6, p: 0.9 },
          { text: '。', offsets: { from: 2400, to: 2500 }, t_dtw: 245, id: 7, p: 0.9 },
          { text: 'それが', offsets: { from: 2500, to: 2800 }, t_dtw: 255, id: 8, p: 0.9 },
          { text: '音ハメ', offsets: { from: 2800, to: 3200 }, t_dtw: 285, id: 9, p: 0.9 },
          { text: 'です', offsets: { from: 3200, to: 3400 }, t_dtw: 325, id: 10, p: 0.9 },
          { text: '。', offsets: { from: 3400, to: 3500 }, t_dtw: 345, id: 11, p: 0.9 },
        ],
      },
      {
        timestamps: { from: '00:00:05,000', to: '00:00:06,000' },
        offsets: { from: 5000, to: 6000 },
        text: ' ビートを検出します',
        tokens: [
          { text: ' ビート', offsets: { from: 5000, to: 5400 }, t_dtw: 505, id: 12, p: 0.9 },
          { text: 'を', offsets: { from: 5400, to: 5500 }, t_dtw: 545, id: 13, p: 0.9 },
          { text: '検出', offsets: { from: 5500, to: 5800 }, t_dtw: 555, id: 14, p: 0.9 },
          { text: 'します', offsets: { from: 5800, to: 6200 }, t_dtw: 585, id: 15, p: 0.9 },
        ],
      },
    ],
  };
}

describe('Package 7a — parseWhisperCppJson', () => {
  it('トークンを文字単位へ再編し、文末とセグメント境界で cue を分ける', () => {
    const analysis = parseWhisperCppJson(sampleWhisperCppJson(), 'media-1', 100);
    assert.ok(analysis);
    assert.equal(analysis.engine, 'whisper.cpp');
    assert.equal(analysis.cues.length, 3);
    assert.equal(analysis.cues[0].text, '音に合わせて画面が切り替わる。');
    assert.equal(analysis.cues[1].text, 'それが音ハメです。');
    assert.equal(analysis.cues[2].text, 'ビートを検出します');
    // 文字トークン: 連結すると cue 文に一致し、時刻は単調
    for (const cue of analysis.cues) {
      assert.equal(cue.words.map(w => w.text).join(''), cue.text);
      for (let i = 1; i < cue.words.length; i++) {
        assert.ok(cue.words[i].start >= cue.words[i - 1].start);
      }
      assert.ok(cue.end > cue.start);
    }
    // 合わせて (0.4〜1.0) は4文字へ均等配分される (音・に の次から)
    const awase = analysis.cues[0].words.slice(2, 6);
    assert.deepEqual(awase.map(w => w.text), ['合', 'わ', 'せ', 'て']);
    assert.ok(Math.abs(awase[0].start - 0.4) < 1e-9);
    assert.ok(Math.abs(awase[3].end - 1.0) < 1e-9);
  });

  it('0.8秒超のギャップでも cue が分かれる', () => {
    const raw = sampleWhisperCppJson();
    // 2文目の開始を大きく遅らせる (句読点なしでも分かれる)
    raw.transcription[1].tokens.forEach(t => {
      if (t.offsets) { t.offsets.from += 3000; t.offsets.to += 3000; }
    });
    const analysis = parseWhisperCppJson(raw, 'media-1', 100);
    assert.ok(analysis);
    assert.equal(analysis.cues.length, 3);
    assert.ok(analysis.cues[2].start >= 8.0);
  });

  it('使えない入力は null', () => {
    assert.equal(parseWhisperCppJson(null, 'm'), null);
    assert.equal(parseWhisperCppJson({}, 'm'), null);
    assert.equal(parseWhisperCppJson({ transcription: [] }, 'm'), null);
    assert.equal(parseWhisperCppJson({ transcription: [{ tokens: [] }] }, 'm'), null);
  });
});

describe('Package 7a — TranscriptionEngine', () => {
  it('Node 環境では Tauri 判定は false で Web エンジンが選ばれる', () => {
    assert.equal(isTauriRuntime(), false);
    const engine = getTranscriptionEngine();
    assert.equal(engine.id, 'web-external');
    assert.equal(engine.isAvailable(), false);
  });

  it('Web エンジンは日本語ガイダンス付きの Unavailable を投げる', async () => {
    const engine = new WebExternalEngine();
    await assert.rejects(
      engine.transcribe({ mediaId: 'm', wav: new Uint8Array(0), language: 'ja' }),
      (err: unknown) => err instanceof TranscriptionUnavailableError && /Tauri/.test((err as Error).message),
    );
  });

  it('Tauri エンジンは非 Tauri 環境で Unavailable を投げる', async () => {
    const engine = new TauriWhisperCppEngine();
    assert.equal(engine.isAvailable(), false);
    await assert.rejects(
      engine.transcribe({ mediaId: 'm', wav: new Uint8Array(0), language: 'ja' }),
      TranscriptionUnavailableError,
    );
    assert.ok(TranscriptionNotImplementedError.prototype instanceof Error);
  });
});
