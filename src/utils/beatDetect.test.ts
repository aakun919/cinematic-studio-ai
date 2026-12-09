import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { detectBeats, fftMagnitudes, onsetEnvelope } from './beatDetect.ts';

// ── 合成信号ユーティリティ (決定論的) ────────────────────────

const SR = 44100;

function makeLcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** キック: 120Hz→50Hz へピッチが落ちる減衰サイン */
function addKick(buf: Float32Array, startSec: number, amp: number): void {
  const start = Math.floor(startSec * SR);
  const len = Math.floor(0.16 * SR);
  let phase = 0;
  for (let i = 0; i < len && start + i < buf.length; i++) {
    const t = i / SR;
    const freq = 50 + 70 * Math.exp(-t * 60);
    phase += (2 * Math.PI * freq) / SR;
    buf[start + i] += amp * Math.exp(-t * 28) * Math.sin(phase);
  }
}

/** ハット: 高域通過した短いノイズ (差分で高域化) */
function addHat(buf: Float32Array, startSec: number, amp: number, rand: () => number): void {
  const start = Math.floor(startSec * SR);
  const len = Math.floor(0.04 * SR);
  let prev = 0;
  for (let i = 0; i < len && start + i < buf.length; i++) {
    const t = i / SR;
    const noise = rand() * 2 - 1;
    const hp = noise - prev;
    prev = noise;
    buf[start + i] += amp * Math.exp(-t * 120) * hp;
  }
}

function synthTrack(opts: {
  bpm: number;
  durationSec: number;
  kickAmp: number;
  hatAmp: number;
  hatsOnBeats?: boolean;
}): { samples: Float32Array; beats: number[] } {
  const rand = makeLcg(12345);
  const buf = new Float32Array(Math.floor(opts.durationSec * SR));
  const interval = 60 / opts.bpm;
  const beats: number[] = [];
  for (let t = 0; t < opts.durationSec - 0.05; t += interval) {
    beats.push(t);
    addKick(buf, t, opts.kickAmp);
    addHat(buf, t + interval / 2, opts.hatAmp, rand); // 裏拍ハット
    if (opts.hatsOnBeats) addHat(buf, t, opts.hatAmp * 0.7, rand);
  }
  return { samples: buf, beats };
}

interface MatchStats {
  matched: number;
  total: number;
  mae: number;
  meanSigned: number;
  maxAbs: number;
}

function matchStats(detected: number[], truth: number[], tolSec: number): MatchStats {
  let matched = 0;
  let absSum = 0;
  let signedSum = 0;
  let maxAbs = 0;
  const used = new Set<number>();
  for (const t of truth) {
    let bestIdx = -1;
    let bestDiff = Infinity;
    detected.forEach((d, i) => {
      if (used.has(i)) return;
      const diff = Math.abs(d - t);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    });
    if (bestIdx >= 0 && bestDiff <= tolSec) {
      used.add(bestIdx);
      matched++;
      absSum += bestDiff;
      signedSum += detected[bestIdx] - t;
      maxAbs = Math.max(maxAbs, bestDiff);
    }
  }
  return {
    matched,
    total: truth.length,
    mae: matched > 0 ? absSum / matched : Infinity,
    meanSigned: matched > 0 ? signedSum / matched : Infinity,
    maxAbs,
  };
}

// ── FFT ───────────────────────────────────────────────────────

describe('Package 6 — FFT', () => {
  it('インパルスの振幅スペクトルは平坦', () => {
    const input = new Float32Array(64);
    input[0] = 1;
    const mags = fftMagnitudes(input);
    assert.equal(mags.length, 33);
    for (const m of mags) assert.ok(Math.abs(m - 1) < 1e-9, `mag=${m}`);
  });

  it('既知ビンのサインはそのビンでピークになる', () => {
    const n = 256;
    const bin = 10;
    const input = new Float32Array(n);
    for (let i = 0; i < n; i++) input[i] = Math.sin((2 * Math.PI * bin * i) / n);
    const mags = fftMagnitudes(input);
    let peakBin = 0;
    mags.forEach((m, k) => {
      if (m > mags[peakBin]) peakBin = k;
    });
    assert.equal(peakBin, bin);
    assert.ok(Math.abs(mags[bin] - n / 2) < 1e-6);
  });

  it('2の冪でない長さは例外', () => {
    assert.throws(() => fftMagnitudes(new Float32Array(100)));
  });
});

// ── ビート検出 (合成正解つき) ────────────────────────────────

describe('Package 6 — ビート検出 (合成)', () => {
  it('120 BPM: キック拍 + 裏拍ハットで位相ロックせず高精度に検出', () => {
    const { samples, beats } = synthTrack({ bpm: 120, durationSec: 16, kickAmp: 0.9, hatAmp: 0.35 });
    const result = detectBeats(samples, SR);
    assert.ok(result, '検出結果が null');
    const stats = matchStats(result.beatTimes, beats, 0.1);
    assert.ok(stats.matched / stats.total >= 0.9, `matched ${stats.matched}/${stats.total}`);
    assert.ok(stats.mae < 0.03, `MAE=${stats.mae}`);
    assert.ok(Math.abs(stats.meanSigned) < 0.06, `meanSigned=${stats.meanSigned} (半周期ロックの疑い)`);
    assert.ok(Math.abs(result.tempoBpm - 120) < 3, `tempo=${result.tempoBpm}`);
  });

  it('90 BPM: テンポと拍位置が合う', () => {
    const { samples, beats } = synthTrack({ bpm: 90, durationSec: 16, kickAmp: 0.9, hatAmp: 0.3 });
    const result = detectBeats(samples, SR);
    assert.ok(result);
    assert.ok(Math.abs(result.tempoBpm - 90) < 3, `tempo=${result.tempoBpm}`);
    const stats = matchStats(result.beatTimes, beats, 0.1);
    assert.ok(stats.mae < 0.03, `MAE=${stats.mae}`);
    assert.ok(stats.matched / stats.total >= 0.9, `matched ${stats.matched}/${stats.total}`);
  });

  it('裏拍ハットがキックより大きい場合も位相が正しい (位相ロック対策)', () => {
    const { samples, beats } = synthTrack({ bpm: 120, durationSec: 16, kickAmp: 0.55, hatAmp: 1.1 });
    const result = detectBeats(samples, SR);
    assert.ok(result);
    const stats = matchStats(result.beatTimes, beats, 0.1);
    assert.ok(Math.abs(stats.meanSigned) < 0.08, `meanSigned=${stats.meanSigned}`);
    assert.ok(stats.matched / stats.total >= 0.85, `matched ${stats.matched}/${stats.total}`);
  });

  it('純クリック列 120 BPM は MAE 20ms 未満', () => {
    const buf = new Float32Array(12 * SR);
    const beats: number[] = [];
    for (let t = 0; t < 11.5; t += 0.5) {
      beats.push(t);
      buf[Math.floor(t * SR)] = 0.9;
    }
    const result = detectBeats(buf, SR);
    assert.ok(result);
    const stats = matchStats(result.beatTimes, beats, 0.1);
    assert.ok(stats.mae < 0.02, `MAE=${stats.mae}`);
  });

  it('無音と短すぎる入力は null', () => {
    assert.equal(detectBeats(new Float32Array(5 * SR), SR), null);
    const { samples } = synthTrack({ bpm: 120, durationSec: 0.5, kickAmp: 0.9, hatAmp: 0.3 });
    assert.equal(detectBeats(samples, SR), null);
  });

  it('オンセット包絡は打点でピークになる', () => {
    const buf = new Float32Array(4 * SR);
    buf[Math.floor(1.0 * SR)] = 1;
    const env = onsetEnvelope(buf, SR);
    let peakFrame = 0;
    env.values.forEach((v, f) => {
      if (v > env.values[peakFrame]) peakFrame = f;
    });
    const peakTime = peakFrame * env.frameSeconds;
    assert.ok(Math.abs(peakTime - 1.0) < 0.05, `peakTime=${peakTime}`);
  });

  it('3分モノラルを3秒未満で処理する', () => {
    const { samples } = synthTrack({ bpm: 120, durationSec: 180, kickAmp: 0.9, hatAmp: 0.35 });
    // テスト並列実行時の CPU 競合を避けるため複数回測って速い方を採る
    // (Package 7a でテストファイルが増え競合が強まったため 2→最大4回に増やした)
    let best = Infinity;
    let result = null;
    for (let run = 0; run < 4 && best >= 1500; run++) {
      const t0 = performance.now();
      result = detectBeats(samples, SR);
      best = Math.min(best, performance.now() - t0);
    }
    assert.ok(result);
    assert.ok(best < 3000, `elapsed=${best.toFixed(0)}ms`);
  });
});
