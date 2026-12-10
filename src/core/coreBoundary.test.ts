// Package 8a-1 — コア境界テスト
//
// - src/core/ の全モジュールが React・ブラウザ API 非依存であることを
//   ソース走査で機械的に検査する (MCP サイドカーでそのまま動く前提)。
// - ProjectFile のゴールデン往復: serialize → JSON → parse → slice が
//   抽出前と同一結果になること、sourcePath (Package 8 任意フィールド)
//   が保存・復元で保たれ、不正型は要素ごと落とされること。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseProjectFile, projectToStateSlice, serializeProject,
  PROJECT_FILE_KIND, PROJECT_FILE_VERSION,
} from './projectFile.ts';
import type { EditorState } from './types.ts';

const coreDir = dirname(fileURLToPath(import.meta.url));

test('core モジュールは React・ブラウザ API に依存しない', () => {
  const banned = [
    /from\s+['"]react['"]/,
    /\bwindow\./,
    /\bdocument\./,
    /\bAudioContext\b/,
    /\bOfflineAudioContext\b/,
    /\bindexedDB\b/,
    /\blocalStorage\b/,
  ];
  for (const name of readdirSync(coreDir)) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
    const src = readFileSync(join(coreDir, name), 'utf8');
    // コメント行は対象外 (説明文中の言及を誤検出しない)
    const code = src.split('\n').filter(l => !l.trimStart().startsWith('//')).join('\n');
    for (const pattern of banned) {
      assert.ok(!pattern.test(code), `${name} が禁止パターン ${pattern} に一致`);
    }
  }
});

function goldenState(): EditorState {
  return {
    projectName: 'golden',
    mediaItems: [
      {
        id: 'm1', name: 'clip.mp4', type: 'video', duration: 10, thumbnail: '',
        tags: [], addedAt: 1, isLocalFile: true, url: 'blob:session-only',
        sourcePath: 'media/clip.mp4',
      },
      {
        id: 'm2', name: 'bgm.mp3', type: 'audio', duration: 30, thumbnail: '',
        tags: [], addedAt: 2,
      },
    ],
    tracks: [{
      id: 't1', type: 'video', name: 'V1', muted: false, locked: false,
      clips: [{
        id: 'c1', mediaId: 'm1', trackId: 't1', startTime: 0, duration: 5,
        mediaStart: 1, label: 'clip', x: 0, y: 0, scale: 1, rotation: 0,
        fadeIn: 0, fadeOut: 0, brightness: 0, contrast: 0, saturation: 0,
        temperature: 0,
      }],
    }],
    transitions: [],
    keyframes: [],
    exportSettings: { format: 'h264', resolution: '1080p', framerate: '30', aspectRatio: '16:9' },
    analyses: { beats: [], transcripts: [] },
    ducking: { enabled: false, amountDb: -12 },
  } as unknown as EditorState;
}

test('ProjectFile ゴールデン往復: sourcePath を保ち url を落とす', () => {
  const file = serializeProject(goldenState(), 1234);
  assert.equal(file.kind, PROJECT_FILE_KIND);
  assert.equal(file.version, PROJECT_FILE_VERSION);
  const parsed = parseProjectFile(JSON.parse(JSON.stringify(file)));
  assert.ok(parsed);
  const slice = projectToStateSlice(parsed);
  assert.equal(slice.projectName, 'golden');
  assert.equal(slice.mediaItems[0].sourcePath, 'media/clip.mp4');
  assert.equal(slice.mediaItems[0].url, undefined);
  assert.equal(slice.mediaItems[0].loadStatus, 'loading');
  assert.equal(slice.mediaItems[1].sourcePath, undefined);
  assert.equal(slice.tracks[0].clips[0].duration, 5);
  assert.equal(slice.totalDuration, 60);
});

test('sourcePath が文字列でない MediaItem は要素ごと落とされる', () => {
  const file = serializeProject(goldenState(), 1234);
  const raw = JSON.parse(JSON.stringify(file)) as { mediaItems: Record<string, unknown>[] };
  raw.mediaItems[0].sourcePath = 42;
  const parsed = parseProjectFile(raw);
  assert.ok(parsed);
  assert.deepEqual(parsed.mediaItems.map(m => m.id), ['m2']);
});
