import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame } from './compositor.ts';
import type { FrameState } from './frameState.ts';
import type { Clip } from '../types.ts';

// Canvas 2D の最小スタブ: 描画呼び出しを記録して検証する
function stubCtx() {
  const calls: { op: string; text?: string; fillStyle?: unknown; font?: string }[] = [];
  const ctx = {
    globalAlpha: 1,
    filter: 'none',
    fillStyle: '' as unknown,
    font: '',
    textAlign: '',
    textBaseline: '',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
    save() {},
    restore() {},
    translate() {},
    scale() {},
    rotate() {},
    beginPath() {},
    roundRect() { calls.push({ op: 'roundRect' }); },
    fill() { calls.push({ op: 'fill', fillStyle: this.fillStyle }); },
    fillRect() { calls.push({ op: 'fillRect', fillStyle: this.fillStyle }); },
    drawImage() {},
    measureText(text: string) {
      const px = parseFloat(/([\d.]+)px/.exec(this.font)?.[1] ?? '10');
      return { width: text.length * px * 0.6 };
    },
    fillText(text: string) {
      calls.push({ op: 'fillText', text, fillStyle: this.fillStyle, font: this.font });
    },
  };
  return { ctx, calls };
}

function subtitleClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 'sub1', mediaId: '', trackId: 't-text', startTime: 1, duration: 2,
    mediaStart: 0, label: '字幕', x: 0, y: 38, scale: 1, rotation: 0,
    fadeIn: 0, fadeOut: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0,
    text: 'あいう', fontSize: 40, fontFamily: 'system-ui', textAlign: 'center',
    subtitleWords: [
      { text: 'あ', start: 0, end: 0.5 },
      { text: 'い', start: 0.5, end: 1.0 },
      { text: 'う', start: 1.0, end: 2.0 },
    ],
    subtitleCueId: 'cue-1',
    ...overrides,
  };
}

function frameWithText(clip: Clip, activeWordIndex: number): FrameState {
  return {
    time: 1.5,
    primary: null,
    next: null,
    dipToBlack: 0,
    text: {
      clip,
      values: { positionX: clip.x, positionY: clip.y, scale: 1, rotation: 0, opacity: 1 },
      opacity: 1,
      activeWordIndex,
    },
    transition: null,
    transitionProgress: null,
  };
}

describe('Package 5 — compositor 字幕描画 (書き出し側)', () => {
  it('ピル背景を描き、発話中トークンだけ金色になる', () => {
    const { ctx, calls } = stubCtx();
    renderFrame(ctx as never, frameWithText(subtitleClip(), 1), new Map(), 1920, 1080);
    const pill = calls.find(c => c.op === 'fill' && c.fillStyle === 'rgba(0, 0, 0, 0.55)');
    assert.ok(pill, 'ピル背景が描かれる');
    const texts = calls.filter(c => c.op === 'fillText');
    assert.deepEqual(texts.map(t => t.text), ['あ', 'い', 'う']);
    assert.equal(texts[0].fillStyle, '#ffffff');
    assert.equal(texts[1].fillStyle, '#e8c476');
    assert.equal(texts[2].fillStyle, '#ffffff');
  });

  it('幅 90% を超える字幕はフォントが縮小される', () => {
    const longText = 'あ'.repeat(80);
    const clip = subtitleClip({
      text: longText,
      subtitleWords: [{ text: longText, start: 0, end: 2 }],
    });
    const { ctx, calls } = stubCtx();
    renderFrame(ctx as never, frameWithText(clip, 0), new Map(), 1920, 1080);
    const text = calls.find(c => c.op === 'fillText');
    assert.ok(text);
    const px = parseFloat(/([\d.]+)px/.exec(text.font ?? '')?.[1] ?? '0');
    // 既定 40*0.75*1.5=45px より小さい
    assert.ok(px < 45, `縮小された fontPx=${px}`);
    assert.ok(px >= 45 * 0.4);
  });

  it('subtitleWords がない通常テキストは従来描画 (ピルなし)', () => {
    const clip = subtitleClip({ subtitleWords: undefined, subtitleCueId: undefined, text: 'Title' });
    const { ctx, calls } = stubCtx();
    renderFrame(ctx as never, frameWithText(clip, -1), new Map(), 1920, 1080);
    assert.equal(calls.some(c => c.op === 'roundRect'), false);
    const texts = calls.filter(c => c.op === 'fillText');
    assert.deepEqual(texts.map(t => t.text), ['Title']);
  });
});
