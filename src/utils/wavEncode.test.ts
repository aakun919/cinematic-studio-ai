import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { downmixToMono, encodeWav16kMono, resampleLinear } from './wavEncode.ts';

function parseWav(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (off: number, len: number) =>
    String.fromCharCode(...bytes.slice(off, off + len));
  return {
    riff: ascii(0, 4),
    riffSize: view.getUint32(4, true),
    wave: ascii(8, 4),
    fmt: ascii(12, 4),
    audioFormat: view.getUint16(20, true),
    channels: view.getUint16(22, true),
    sampleRate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    bits: view.getUint16(34, true),
    dataTag: ascii(36, 4),
    dataBytes: view.getUint32(40, true),
    sampleAt: (i: number) => view.getInt16(44 + i * 2, true),
  };
}

describe('Package 7a — wavEncode', () => {
  it('WAV ヘッダが 16kHz モノラル 16bit PCM として正しい', () => {
    const wav = encodeWav16kMono([new Float32Array(16000).fill(0.5)], 16000);
    const parsed = parseWav(wav);
    assert.equal(parsed.riff, 'RIFF');
    assert.equal(parsed.wave, 'WAVE');
    assert.equal(parsed.fmt, 'fmt ');
    assert.equal(parsed.audioFormat, 1);
    assert.equal(parsed.channels, 1);
    assert.equal(parsed.sampleRate, 16000);
    assert.equal(parsed.byteRate, 32000);
    assert.equal(parsed.blockAlign, 2);
    assert.equal(parsed.bits, 16);
    assert.equal(parsed.dataTag, 'data');
    assert.equal(parsed.dataBytes, 32000);
    assert.equal(parsed.riffSize, 36 + 32000);
    assert.equal(wav.length, 44 + 32000);
    assert.equal(parsed.sampleAt(0), Math.round(0.5 * 0x7fff));
  });

  it('44.1kHz から 16kHz へリサンプルされ、長さ比が保たれる', () => {
    const wav = encodeWav16kMono([new Float32Array(44100).fill(0.25)], 44100);
    const parsed = parseWav(wav);
    assert.equal(parsed.dataBytes / 2, 16000);
    assert.equal(parsed.sampleAt(8000), Math.round(0.25 * 0x7fff));
  });

  it('ステレオは平均ダウンミックスされ、範囲外はクランプされる', () => {
    const left = new Float32Array([1, 2, -2, 0.5]);
    const right = new Float32Array([0, 2, -2, -0.5]);
    const mono = downmixToMono([left, right]);
    assert.deepEqual([...mono], [0.5, 2, -2, 0]);
    const wav = encodeWav16kMono([left, right], 16000);
    const parsed = parseWav(wav);
    assert.equal(parsed.sampleAt(1), 0x7fff); // 2.0 → クランプ
    assert.equal(parsed.sampleAt(2), -0x8000); // -2.0 → クランプ
  });

  it('resampleLinear は同レートでコピーを返し、空入力は空', () => {
    const src = new Float32Array([0.1, 0.2]);
    const out = resampleLinear(src, 16000, 16000);
    assert.equal(out.length, 2);
    assert.ok(Math.abs(out[0] - 0.1) < 1e-6);
    assert.ok(Math.abs(out[1] - 0.2) < 1e-6);
    assert.notEqual(out, src);
    assert.equal(resampleLinear(new Float32Array(0), 44100, 16000).length, 0);
    assert.equal(encodeWav16kMono([], 44100).length, 44);
  });
});
