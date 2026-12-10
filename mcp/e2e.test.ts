// Package 8a-2 — E2E シナリオ (設計書の Mac 受入シナリオの VM 版)
//
// プロジェクト作成 → 素材取り込み → 分割 → 字幕追加 → 保存 →
// 再オープンして ProjectFile 検証一致、を MCP プロトコル越しに通す。
// 素材は ffmpeg で生成した小さなテスト素材を使う。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseProjectFile, projectToStateSlice } from '../src/core/projectFile.ts';

const repoRoot = join(import.meta.dirname, '..');

interface RpcClient {
  callTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => void;
}

function startServer(root: string): RpcClient {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--experimental-strip-types', 'mcp/server.ts'],
    { cwd: repoRoot, env: { ...process.env, CINEMATIC_MCP_ROOTS: root } },
  );
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;
  const rl = createInterface({ input: child.stdout! });
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    const resolve = pending.get(msg.id as number);
    if (resolve) {
      pending.delete(msg.id as number);
      resolve(msg);
    }
  });
  const rpc = (method: string, params?: unknown): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  return {
    callTool: async (name, args = {}) => {
      const msg = await rpc('tools/call', { name, arguments: args });
      const result = msg.result as {
        isError: boolean;
        content: { text: string }[];
        structuredContent?: Record<string, unknown>;
      };
      if (result.isError) {
        throw new Error(`tool ${name} failed: ${result.content[0]?.text}`);
      }
      return result.structuredContent ?? {};
    },
    close: () => { child.stdin!.end(); child.kill(); },
  };
}

test('E2E: 作成→取り込み→分割→字幕→保存→再オープン検証一致', async (t) => {
  const ffmpeg = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' });
  if (ffmpeg.status !== 0) {
    t.skip('ffmpeg が無いためスキップ');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'cinematic-mcp-e2e-'));
  const mediaPath = join(root, 'test-clip.mp4');
  const gen = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=320x240:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', mediaPath,
  ], { encoding: 'utf8' });
  assert.equal(gen.status, 0, `テスト素材生成失敗: ${gen.stderr?.slice(0, 300)}`);

  const client = startServer(root);
  try {
    const created = await client.callTool('project_create', { path: 'e2e', name: 'E2E Demo' });
    assert.equal(created.name, 'E2E Demo');

    const probe = await client.callTool('media_probe', { path: 'test-clip.mp4' });
    assert.equal(probe.type, 'video');
    assert.ok(Math.abs((probe.durationSec as number) - 4) < 0.2);
    assert.equal(probe.width, 320);
    assert.equal(probe.hasAudio, true);

    const imported = await client.callTool('media_import', {
      path: 'test-clip.mp4',
      addToTimeline: { startTime: 0 },
    });
    const media = imported.media as { id: string; sourcePath: string };
    assert.equal(media.sourcePath, 'media/test-clip.mp4');
    assert.ok(existsSync(join(root, 'e2e', 'media', 'test-clip.mp4')));
    const placedClipId = imported.placedClipId as string;
    assert.ok(placedClipId);

    const split = await client.callTool('edit_apply', {
      operations: [{ op: 'split', clipId: placedClipId, splitTime: 2 }],
    });
    assert.equal((split.createdClipIds as string[]).length, 1);

    const captions = await client.callTool('captions_add', {
      cues: [
        { start: 0.2, end: 1.8, text: '前半の字幕' },
        { start: 2.2, end: 3.8, text: '後半の字幕' },
      ],
    });
    assert.equal((captions.clipIds as string[]).length, 2);

    const srt = await client.callTool('export_srt', {});
    assert.equal(srt.cueCount, 2);
    assert.ok((srt.srt as string).includes('前半の字幕'));

    await client.callTool('project_save');
    const before = await client.callTool('timeline_read', { analyses: 'full' });
    await client.callTool('project_close', {});

    // 保存された project.json を core の検証で読み直し、一致を確認する
    const rawText = readFileSync(join(root, 'e2e', 'project.json'), 'utf8');
    const parsed = parseProjectFile(JSON.parse(rawText));
    assert.ok(parsed, 'project.json が ProjectFile 検証を通らない');
    const slice = projectToStateSlice(parsed);
    assert.equal(slice.projectName, 'E2E Demo');
    assert.equal(slice.mediaItems.length, 1);
    assert.equal(slice.mediaItems[0].sourcePath, 'media/test-clip.mp4');
    const videoTrack = slice.tracks.find(tr => tr.type === 'video');
    assert.equal(videoTrack?.clips.length, 2, '分割後の2クリップが保存されている');
    const textTrack = slice.tracks.find(tr => tr.type === 'text');
    assert.equal(textTrack?.clips.length, 2);
    assert.equal(textTrack?.clips[0]?.text, '前半の字幕');

    const reopened = await client.callTool('project_open', { path: 'e2e' });
    assert.equal(reopened.clipCount, 4);
    const after = await client.callTool('timeline_read', { analyses: 'full' });
    const clipTexts = (tl: Record<string, unknown>): string[] =>
      (tl.tracks as { clips: { text?: string }[] }[]).flatMap(tr => tr.clips.map(c => c.text ?? ''));
    assert.deepEqual(clipTexts(after), clipTexts(before));
  } finally {
    client.close();
  }
});
