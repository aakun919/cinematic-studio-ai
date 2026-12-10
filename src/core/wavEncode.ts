// Cinematic Studio AI — 16kHz モノラル WAV エンコード (Package 7a)
//
// whisper.cpp サイドカー (Package 7b) へ渡す入力 WAV を作る純粋関数。
// AudioBuffer のチャンネル列をダウンミックスし、線形補間で 16kHz へ
// リサンプルして 16bit PCM WAV へ符号化する。

export const WAV_TARGET_SAMPLE_RATE = 16000;

/** チャンネル列をモノラルへ平均ダウンミックスする */
export function downmixToMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  const length = channels[0].length;
  const out = new Float32Array(length);
  for (const ch of channels) {
    const n = Math.min(length, ch.length);
    for (let i = 0; i < n; i++) out[i] += ch[i] / channels.length;
  }
  return out;
}

/** 線形補間リサンプル */
export function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (samples.length === 0 || fromRate <= 0 || toRate <= 0) return new Float32Array(0);
  if (fromRate === toRate) return new Float32Array(samples);
  const outLength = Math.round((samples.length * toRate) / fromRate);
  const out = new Float32Array(outLength);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(samples.length - 1, lo + 1);
    const frac = pos - lo;
    out[i] = samples[lo] * (1 - frac) + samples[hi] * frac;
  }
  return out;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

/**
 * チャンネル列を 16kHz モノラル 16bit PCM WAV へ符号化する。
 * サンプルは [-1, 1] へクランプする。
 */
export function encodeWav16kMono(channels: Float32Array[], sampleRate: number): Uint8Array {
  const mono = resampleLinear(downmixToMono(channels), sampleRate, WAV_TARGET_SAMPLE_RATE);
  const dataBytes = mono.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // fmt チャンク長
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, WAV_TARGET_SAMPLE_RATE, true);
  view.setUint32(28, WAV_TARGET_SAMPLE_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < mono.length; i++) {
    const clamped = Math.max(-1, Math.min(1, mono[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(44 + i * 2, int16, true);
  }
  return new Uint8Array(buffer);
}
