// Cinematic Studio AI — ブラウザ内ビート検出 (Package 6)
//
// librosa (Python) の beat_track 相当を、依存なしの純粋 TypeScript で
// 実装したもの。essentia.js は AGPL ライセンスのため採用しない。
//
// パイプライン:
//   1. STFT (窓1024 / ホップ512 / Hann、中心パディングあり)
//   2. スペクトラルフラックスによるオンセット包絡。
//      低域 (キック/ベース) を重く、高域 (ハット) を軽く重み付けする。
//      試作で librosa が裏拍ハットに位相ロックした教訓への対策で、
//      拍の主成分である低域の立ち上がりを支配的にする。
//   3. 自己相関 + 120 BPM 中心の対数正規事前分布でテンポ推定
//   4. Ellis 方式の動的計画法でビート列を追跡し、包絡ピークへ微調整
//
// すべて決定論的 (Math.random 不使用)。DOM に依存しない純粋関数。

export interface BeatDetectionResult {
  tempoBpm: number;
  beatTimes: number[];
  onsetTimes: number[];
}

export interface BeatDetectOptions {
  frameSize?: number;
  hopSize?: number;
  minBpm?: number;
  maxBpm?: number;
  /** テンポ事前分布の中心 (BPM) */
  priorBpm?: number;
}

const DEFAULT_FRAME_SIZE = 1024;
const DEFAULT_HOP_SIZE = 512;

// ── FFT (反復型 radix-2) ─────────────────────────────────────

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

interface FftPlan {
  rev: Int32Array;
  stages: { twRe: Float64Array; twIm: Float64Array }[];
}

const fftPlans = new Map<number, FftPlan>();

function getFftPlan(n: number): FftPlan {
  const cached = fftPlans.get(n);
  if (cached) return cached;

  const rev = new Int32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1);
    rev[i] = r;
  }
  const stages: FftPlan['stages'] = [];
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const twRe = new Float64Array(half);
    const twIm = new Float64Array(half);
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / size;
      twRe[k] = Math.cos(angle);
      twIm[k] = Math.sin(angle);
    }
    stages.push({ twRe, twIm });
  }
  const plan = { rev, stages };
  fftPlans.set(n, plan);
  return plan;
}

/** 事前計算済みプランで振幅スペクトルを out へ書く (バッファ再利用) */
function computeMagnitudes(
  input: ArrayLike<number>,
  plan: FftPlan,
  re: Float64Array,
  im: Float64Array,
  out: Float32Array,
): void {
  const n = input.length;
  for (let i = 0; i < n; i++) {
    re[plan.rev[i]] = input[i];
    im[plan.rev[i]] = 0;
  }
  let size = 2;
  for (const { twRe, twIm } of plan.stages) {
    const half = size >> 1;
    for (let base = 0; base < n; base += size) {
      for (let k = 0; k < half; k++) {
        const i0 = base + k;
        const i1 = i0 + half;
        const vr = re[i1] * twRe[k] - im[i1] * twIm[k];
        const vi = re[i1] * twIm[k] + im[i1] * twRe[k];
        re[i1] = re[i0] - vr;
        im[i1] = im[i0] - vi;
        re[i0] += vr;
        im[i0] += vi;
      }
    }
    size <<= 1;
  }
  for (let k = 0; k <= n / 2; k++) {
    out[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
  }
}

/**
 * 実数入力の振幅スペクトル (長さ n/2+1) を返す。
 * 入力長は 2 の冪であること。反復型 Cooley-Tukey FFT。
 */
export function fftMagnitudes(input: ArrayLike<number>): Float32Array {
  const n = input.length;
  if (!isPowerOfTwo(n)) throw new Error(`fftMagnitudes: length must be a power of two (got ${n})`);
  const out = new Float32Array(n / 2 + 1);
  computeMagnitudes(input, getFftPlan(n), new Float64Array(n), new Float64Array(n), out);
  return out;
}

// ── オンセット包絡 ────────────────────────────────────────────

/**
 * 帯域別フラックスの帯域定義。帯域ごとに「ビンあたり平均」の
 * 正の差分を取り、重みを掛けて合算する。単純な全ビン合算では
 * 高域ノイズ (数百ビンに広がる) がビン数で勝ってしまい、
 * 裏拍ハットへ位相ロックするため、帯域平均で正規化する。
 * 重みは低域 (キック/ベース帯) を支配的にする。
 */
const FLUX_BANDS: { maxHz: number; weight: number }[] = [
  { maxHz: 150, weight: 1.0 },
  { maxHz: 300, weight: 1.0 },
  { maxHz: 600, weight: 0.7 },
  { maxHz: 1200, weight: 0.5 },
  { maxHz: 2400, weight: 0.3 },
  { maxHz: 4800, weight: 0.15 },
  { maxHz: 9600, weight: 0.08 },
  { maxHz: Infinity, weight: 0.05 },
];

interface FluxBand {
  fromBin: number;
  toBin: number; // exclusive
  weight: number;
}

function fluxBands(frameSize: number, sampleRate: number): FluxBand[] {
  const bands: FluxBand[] = [];
  let fromBin = 0;
  const binHz = sampleRate / frameSize;
  for (const { maxHz, weight } of FLUX_BANDS) {
    const toBin = maxHz === Infinity
      ? frameSize / 2 + 1
      : Math.min(frameSize / 2 + 1, Math.max(fromBin + 1, Math.round(maxHz / binHz)));
    bands.push({ fromBin, toBin, weight });
    fromBin = toBin;
    if (fromBin >= frameSize / 2 + 1) break;
  }
  return bands;
}

/** 帯域平均フラックス: prev が null の場合は無音からの立ち上がりとして扱う */
function bandFlux(mag: Float32Array, prev: Float32Array | null, bands: FluxBand[]): number {
  let flux = 0;
  for (const band of bands) {
    let sum = 0;
    for (let k = band.fromBin; k < band.toBin; k++) {
      const diff = prev ? mag[k] - prev[k] : mag[k];
      if (diff > 0) sum += diff;
    }
    flux += band.weight * (sum / Math.max(1, band.toBin - band.fromBin));
  }
  return flux;
}

export interface OnsetEnvelope {
  /** フレームごとのオンセット強度 (0..1 正規化済み) */
  values: Float32Array;
  /** フレーム間隔 (秒) */
  frameSeconds: number;
  /** フレーム f の中心時刻 = f * frameSeconds */
  sampleRate: number;
}

/**
 * スペクトラルフラックス (正の差分のみ) によるオンセット包絡。
 * 信号の前後に窓半分ぶんのゼロパディングを入れ、t=0 の打点も
 * 窓中心で捉えられるようにする (librosa の center=True 相当)。
 */
export function onsetEnvelope(
  samples: ArrayLike<number>,
  sampleRate: number,
  frameSize: number = DEFAULT_FRAME_SIZE,
  hopSize: number = DEFAULT_HOP_SIZE,
): OnsetEnvelope {
  const pad = frameSize >> 1;
  const frameCount = Math.max(0, Math.floor(samples.length / hopSize) + 1);
  const values = new Float32Array(frameCount);
  const bands = fluxBands(frameSize, sampleRate);

  const window = new Float64Array(frameSize);
  for (let i = 0; i < frameSize; i++) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameSize - 1));
  }

  const frame = new Float64Array(frameSize);
  const plan = getFftPlan(frameSize);
  const re = new Float64Array(frameSize);
  const im = new Float64Array(frameSize);
  const mag = new Float32Array(frameSize / 2 + 1);
  const prevMag = new Float32Array(frameSize / 2 + 1);
  let hasPrev = false;

  for (let f = 0; f < frameCount; f++) {
    const start = f * hopSize - pad;
    for (let i = 0; i < frameSize; i++) {
      const idx = start + i;
      frame[i] = (idx >= 0 && idx < samples.length ? samples[idx] : 0) * window[i];
    }
    computeMagnitudes(frame, plan, re, im, mag);
    values[f] = bandFlux(mag, hasPrev ? prevMag : null, bands);
    prevMag.set(mag);
    hasPrev = true;
  }

  // 軽い平滑化 (3フレーム移動平均) してから最大値で正規化
  const smoothed = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const a = values[Math.max(0, f - 1)];
    const b = values[f];
    const c = values[Math.min(frameCount - 1, f + 1)];
    smoothed[f] = (a + b + c) / 3;
  }
  let max = 0;
  for (let f = 0; f < frameCount; f++) if (smoothed[f] > max) max = smoothed[f];
  if (max > 0) {
    for (let f = 0; f < frameCount; f++) smoothed[f] /= max;
  }

  return { values: smoothed, frameSeconds: hopSize / sampleRate, sampleRate };
}

// ── テンポ推定 (自己相関 + 事前分布) ─────────────────────────

/**
 * オンセット包絡の自己相関からテンポ (BPM) を推定する。
 * ラグ範囲は minBpm..maxBpm に対応し、priorBpm 中心の
 * 対数正規事前分布でオクターブ誤り (半分/倍) を抑える。
 */
export function estimateTempo(
  env: OnsetEnvelope,
  minBpm = 40,
  maxBpm = 240,
  priorBpm = 120,
): number | null {
  const values = env.values;
  const n = values.length;
  if (n < 8) return null;
  const fps = 1 / env.frameSeconds;

  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;

  const minLag = Math.max(1, Math.floor((fps * 60) / maxBpm));
  const maxLag = Math.min(n - 1, Math.ceil((fps * 60) / minBpm));
  if (maxLag <= minLag) return null;

  const priorWidth = 0.6; // log2 スケールの標準偏差
  let bestLag = -1;
  let bestScore = -Infinity;
  const scores = new Float64Array(maxLag + 1);

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < n; i++) {
      sum += (values[i] - mean) * (values[i + lag] - mean);
    }
    const autocorr = sum / (n - lag);
    const bpm = (fps * 60) / lag;
    const logRatio = Math.log2(bpm / priorBpm);
    const prior = Math.exp(-0.5 * (logRatio / priorWidth) ** 2);
    const score = autocorr * prior;
    scores[lag] = score;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  if (bestLag < 0 || bestScore <= 0) return null;

  // 放物線補間でラグをサブフレーム精度へ
  let refinedLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const a = scores[bestLag - 1];
    const b = scores[bestLag];
    const c = scores[bestLag + 1];
    const denom = a - 2 * b + c;
    if (denom !== 0) {
      const shift = 0.5 * (a - c) / denom;
      if (Math.abs(shift) <= 1) refinedLag = bestLag + shift;
    }
  }
  return (fps * 60) / refinedLag;
}

// ── ビート追跡 (Ellis 方式 DP) ───────────────────────────────

/**
 * 動的計画法でビート列を追跡する。
 * 累積スコア D[t] = o[t] + max_tau ( D[t-tau] - alpha * ln(tau/P)^2 )
 * tau は周期 P の 0.6〜1.4 倍の範囲。末尾付近の最大 D から逆追跡する。
 */
function trackBeats(env: OnsetEnvelope, tempoBpm: number): number[] {
  const values = env.values;
  const n = values.length;
  const fps = 1 / env.frameSeconds;
  const period = (fps * 60) / tempoBpm;
  const minTau = Math.max(1, Math.round(period * 0.6));
  const maxTau = Math.max(minTau + 1, Math.round(period * 1.4));
  const alpha = 24; // 周期からのずれへのペナルティ係数

  const cumulative = new Float64Array(n);
  const backlink = new Int32Array(n).fill(-1);

  for (let t = 0; t < n; t++) {
    let best = -Infinity;
    let bestPrev = -1;
    const from = Math.max(0, t - maxTau);
    const to = t - minTau;
    for (let p = from; p <= to; p++) {
      const tau = t - p;
      const penalty = alpha * Math.log(tau / period) ** 2;
      const score = cumulative[p] - penalty;
      if (score > best) {
        best = score;
        bestPrev = p;
      }
    }
    // 直前ビートからの遷移が得でなければ、ここを列の開始点にする
    if (bestPrev === -1 || best <= 0) {
      cumulative[t] = values[t];
      backlink[t] = -1;
    } else {
      cumulative[t] = values[t] + best;
      backlink[t] = bestPrev;
    }
  }

  // 末尾 1 周期ぶんの中で最大の累積スコアから逆追跡
  let end = n - 1;
  let endScore = -Infinity;
  const endFrom = Math.max(0, n - Math.ceil(period));
  for (let t = endFrom; t < n; t++) {
    if (cumulative[t] > endScore) {
      endScore = cumulative[t];
      end = t;
    }
  }

  const frames: number[] = [];
  for (let t = end; t >= 0; t = backlink[t]) {
    frames.push(t);
    if (backlink[t] === -1) break;
  }
  frames.reverse();
  return frames;
}

/** ビートフレームを ±70ms 内の包絡ピークへ寄せ、放物線補間で時刻化する */
function refineBeatTimes(env: OnsetEnvelope, beatFrames: number[]): number[] {
  const values = env.values;
  const n = values.length;
  const radius = Math.max(1, Math.round(0.07 / env.frameSeconds));
  const times: number[] = [];

  for (const frame of beatFrames) {
    let peak = frame;
    let peakVal = values[frame] ?? 0;
    for (let f = Math.max(0, frame - radius); f <= Math.min(n - 1, frame + radius); f++) {
      if (values[f] > peakVal) {
        peakVal = values[f];
        peak = f;
      }
    }
    // 放物線補間 (ピーク前後の値からサブフレーム位置を推定)
    let refined = peak;
    if (peak > 0 && peak < n - 1) {
      const a = values[peak - 1];
      const b = values[peak];
      const c = values[peak + 1];
      const denom = a - 2 * b + c;
      if (denom !== 0) {
        const shift = 0.5 * (a - c) / denom;
        if (Math.abs(shift) <= 1) refined = peak + shift;
      }
    }
    // フラックスのピークは打点が窓中心を過ぎた直後に現れるため、
    // 実測で約半フレーム分の遅れがある。半フレーム引いて補正する。
    const t = Math.max(0, refined * env.frameSeconds - env.frameSeconds * 0.5);
    if (times.length === 0 || t > times[times.length - 1]) times.push(t);
  }
  return times;
}

/** 包絡の局所ピークからオンセット時刻列を作る */
function pickOnsets(env: OnsetEnvelope): number[] {
  const values = env.values;
  const n = values.length;
  if (n === 0) return [];

  const sorted = Float32Array.from(values).sort();
  const median = sorted[Math.floor(n / 2)];
  const threshold = Math.max(0.1, median * 2.2);
  const minGap = Math.max(1, Math.round(0.05 / env.frameSeconds));

  const onsets: number[] = [];
  let lastPeak = -minGap - 1;
  for (let f = 1; f < n - 1; f++) {
    if (values[f] < threshold) continue;
    if (values[f] < values[f - 1] || values[f] < values[f + 1]) continue;
    if (f - lastPeak < minGap) continue;
    onsets.push(f * env.frameSeconds);
    lastPeak = f;
  }
  return onsets;
}

// ── メイン ────────────────────────────────────────────────────

/**
 * モノラルサンプル列からビートを検出する。
 * 無音・短すぎる入力・テンポが定まらない入力では null。
 */
export function detectBeats(
  samples: ArrayLike<number>,
  sampleRate: number,
  opts: BeatDetectOptions = {},
): BeatDetectionResult | null {
  const frameSize = opts.frameSize ?? DEFAULT_FRAME_SIZE;
  const hopSize = opts.hopSize ?? DEFAULT_HOP_SIZE;
  if (!isPowerOfTwo(frameSize)) return null;
  if (samples.length < sampleRate * 1.5) return null; // 1.5秒未満は判定不能

  // 無音チェック (最大振幅がほぼ 0)
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  if (peak < 1e-4) return null;

  const env = onsetEnvelope(samples, sampleRate, frameSize, hopSize);
  const tempoBpm = estimateTempo(env, opts.minBpm ?? 40, opts.maxBpm ?? 240, opts.priorBpm ?? 120);
  if (tempoBpm === null) return null;

  const beatFrames = trackBeats(env, tempoBpm);
  if (beatFrames.length < 2) return null;
  const beatTimes = refineBeatTimes(env, beatFrames);
  if (beatTimes.length < 2) return null;

  return {
    tempoBpm,
    beatTimes,
    onsetTimes: pickOnsets(env),
  };
}
