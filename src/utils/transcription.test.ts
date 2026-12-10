import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_MODEL_ID,
  TauriWhisperCppEngine,
  TranscriptionNotImplementedError,
  TranscriptionUnavailableError,
  WebExternalEngine,
  downloadPercent,
  formatBytes,
  getSelectedModelId,
  getTranscriptionEngine,
  isTauriRuntime,
  parseWhisperCppJson,
  setSelectedModelId,
} from './transcription.ts';

/**
 * whisper.cpp v1.9.6 実出力 (ggml-small-q5_1, -dtw small -nfa -ojf)。
 * narration.mp3 先頭2セグメントの抜粋。t_dtw はセンチ秒で
 * 「トークンが出力された瞬間」に近い。
 */
function realWhisperCppJson(): unknown {
  return JSON.parse(
    readFileSync(new URL('./__fixtures__/whispercpp-real-sample.json', import.meta.url), 'utf8'),
  );
}

describe('Package 7b — parseWhisperCppJson (実出力)', () => {
  it('実出力を文字トークン cue へ変換する (セグメント境界で分割)', () => {
    const analysis = parseWhisperCppJson(realWhisperCppJson(), 'media-1', 100);
    assert.ok(analysis);
    assert.equal(analysis.engine, 'whisper.cpp');
    assert.equal(analysis.language, 'ja');
    assert.equal(analysis.cues.length, 2);
    assert.equal(analysis.cues[0].text, '音に合わせて画面が切り替わるそれが音ハメです');
    assert.equal(analysis.cues[1].text, 'ビートを検出すればグラフの動きも白に揃います');
    for (const cue of analysis.cues) {
      assert.equal(cue.words.map(w => w.text).join(''), cue.text);
      for (let i = 1; i < cue.words.length; i++) {
        assert.ok(cue.words[i].start >= cue.words[i - 1].start, '時刻は単調');
      }
      assert.ok(cue.end > cue.start);
    }
  });

  it('DTW スパン [直前 t_dtw, 自分 t_dtw] を使う', () => {
    const analysis = parseWhisperCppJson(realWhisperCppJson(), 'media-1', 100);
    assert.ok(analysis);
    const words = analysis.cues[0].words;
    // 音: t_dtw=20cs。先頭トークンは offsets.from=40ms から開始
    assert.equal(words[0].text, '音');
    assert.ok(Math.abs(words[0].start - 0.04) < 1e-9);
    assert.ok(Math.abs(words[0].end - 0.20) < 1e-9);
    // に: [0.20, 0.38]
    assert.equal(words[1].text, 'に');
    assert.ok(Math.abs(words[1].start - 0.20) < 1e-9);
    assert.ok(Math.abs(words[1].end - 0.38) < 1e-9);
    // せて (2文字) は [0.62, 0.76] を均等配分
    const se = words.find(w => w.text === 'せ');
    const te = words.find(w => w.text === 'て');
    assert.ok(se && te);
    assert.ok(Math.abs(se.start - 0.62) < 1e-9);
    assert.ok(Math.abs(te.end - 0.76) < 1e-9);
  });

  it('JSON 文字列入力と engine ラベル指定を受け付ける', () => {
    const text = JSON.stringify(realWhisperCppJson());
    const analysis = parseWhisperCppJson(text, 'm', 5, 'whisper.cpp/large-v3-turbo-q5_0');
    assert.ok(analysis);
    assert.equal(analysis.engine, 'whisper.cpp/large-v3-turbo-q5_0');
  });

  it('音楽区間の幻聴 (文字なし cue) は除去し、全部なら null', () => {
    const bgm = {
      result: { language: 'ja' },
      transcription: [{
        timestamps: { from: '00:00:00,000', to: '00:00:20,000' },
        offsets: { from: 0, to: 20000 },
        text: '♪~',
        tokens: [
          { text: '[_BEG_]', offsets: { from: 0, to: 0 }, id: 50364, p: 1, t_dtw: -1 },
          { text: '♪', offsets: { from: 0, to: 10000 }, id: 1, p: 0.98, t_dtw: 258 },
          { text: '~', offsets: { from: 10000, to: 19660 }, id: 2, p: 1, t_dtw: 1890 },
        ],
      }],
    };
    assert.equal(parseWhisperCppJson(bgm, 'm'), null);
  });

  it('0.8秒超のギャップでも cue が分かれる', () => {
    const raw = {
      transcription: [{
        offsets: { from: 0, to: 9000 },
        text: ' あ い',
        tokens: [
          { text: 'あ', offsets: { from: 0, to: 300 }, id: 1, p: 0.9, t_dtw: 30 },
          { text: 'い', offsets: { from: 5000, to: 5300 }, id: 2, p: 0.9, t_dtw: 530 },
        ],
      }],
    };
    const analysis = parseWhisperCppJson(raw, 'm', 1);
    assert.ok(analysis);
    assert.equal(analysis.cues.length, 2);
    assert.equal(analysis.cues[1].text, 'い');
    assert.ok(analysis.cues[1].start >= 5.0);
  });

  it('2パス形式: 発話区間と重ならない幻聴 cue は除去される', () => {
    // Mac 実測 (2026-12-10): 音楽のみ素材で turbo が
    // 「チャンネル登録をお願いいたします」を幻聴した実出力の形
    const hallucination = {
      result: { language: 'ja' },
      transcription: [{
        timestamps: { from: '00:00:00,000', to: '00:00:19,960' },
        offsets: { from: 0, to: 19960 },
        text: 'チャンネル登録をお願いいたします',
        tokens: [
          { text: '[_BEG_]', offsets: { from: 0, to: 0 }, id: 50364, p: 1, t_dtw: -1 },
          { text: 'チャンネル登録をお願いいたします', offsets: { from: 0, to: 19960 }, id: 1, p: 0.88, t_dtw: 1890 },
        ],
      }],
    };
    // VAD パスが発話なし (空配列) → null
    assert.equal(parseWhisperCppJson({ main: hallucination, speechRanges: [] }, 'm'), null);
    // 発話区間が重なれば残る
    const kept = parseWhisperCppJson({ main: hallucination, speechRanges: [[0, 20]] }, 'm', 7);
    assert.ok(kept);
    assert.equal(kept.cues[0].text, 'チャンネル登録をお願いいたします');
    // speechRanges 無し (単一パス互換) では従来どおり残る
    assert.ok(parseWhisperCppJson(hallucination, 'm', 7));
  });

  it('2パス形式: 発話区間外の cue だけが落ちる', () => {
    const raw = {
      transcription: [
        {
          offsets: { from: 0, to: 1000 },
          text: ' あ',
          tokens: [{ text: 'あ', offsets: { from: 0, to: 300 }, id: 1, p: 0.9, t_dtw: 30 }],
        },
        {
          offsets: { from: 10000, to: 11000 },
          text: ' い',
          tokens: [{ text: 'い', offsets: { from: 10000, to: 10300 }, id: 2, p: 0.9, t_dtw: 1030 }],
        },
      ],
    };
    const analysis = parseWhisperCppJson({ main: raw, speechRanges: [[0, 1.2]] }, 'm', 3);
    assert.ok(analysis);
    assert.equal(analysis.cues.length, 1);
    assert.equal(analysis.cues[0].text, 'あ');
  });

  it('使えない入力は null', () => {
    assert.equal(parseWhisperCppJson(null, 'm'), null);
    assert.equal(parseWhisperCppJson('not json', 'm'), null);
    assert.equal(parseWhisperCppJson({}, 'm'), null);
    assert.equal(parseWhisperCppJson({ transcription: [] }, 'm'), null);
    assert.equal(parseWhisperCppJson({ transcription: [{ tokens: [] }] }, 'm'), null);
  });
});

describe('Package 7b — モデル管理ヘルパー', () => {
  it('選択モデルは localStorage キーで保存・取得でき、既定は turbo-q5_0', () => {
    const store = new Map<string, string>();
    const fake = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    assert.equal(getSelectedModelId(fake), DEFAULT_MODEL_ID);
    assert.equal(DEFAULT_MODEL_ID, 'large-v3-turbo-q5_0');
    setSelectedModelId('small', fake);
    assert.equal(getSelectedModelId(fake), 'small');
    assert.equal(store.get('cinematic.transcriptionModel'), 'small');
  });

  it('formatBytes / downloadPercent', () => {
    assert.equal(formatBytes(574041195), '547 MB');
    assert.equal(formatBytes(1624555275), '1.5 GB');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(downloadPercent(50, 100), 0.5);
    assert.equal(downloadPercent(200, 100), 1);
    assert.equal(downloadPercent(10, 0), 0);
  });
});

describe('Package 7b — TranscriptionEngine', () => {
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
    await engine.cancel(); // 例外なく終わる
  });

  it('Tauri エンジンは非 Tauri 環境で Unavailable を投げる', async () => {
    const engine = new TauriWhisperCppEngine();
    assert.equal(engine.isAvailable(), false);
    await assert.rejects(
      engine.transcribe({ mediaId: 'm', wav: new Uint8Array(0), language: 'ja' }),
      TranscriptionUnavailableError,
    );
    await engine.cancel();
    assert.ok(TranscriptionNotImplementedError.prototype instanceof Error);
  });
});
