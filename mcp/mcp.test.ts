// Package 8a-2 — MCP サーバーの契約・安全テスト
//
// - プロトコル: initialize / tools/list / tools/call / 未知メソッド /
//   ツールエラーの形 (子プロセスで実サーバーを起動して確認)
// - 安全: ルート外パス拒否・シンボリックリンク脱出拒否・
//   ロック競合で読み取り専用・古いロック回収・移行時の earlier 退避
// - 編集: バッチ原子性 (不正1件で全体不適用)・undo 1ステップ・
//   字幕追加/一括スタイル・SRT 書き出し

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { loadRoots, resolveWithinRoots } from './roots.ts';
import { McpToolError } from './errors.ts';
import {
  createProject, openProject, saveProject, closeProject,
} from './projectStore.ts';
import { applyEditBatch, addCaptions, updateCaptions } from './editOps.ts';
import { buildTools, callTool, type ToolContext } from './tools.ts';

function makeRoot(): string {
  // macOS の tmpdir は /private へのシンボリックリンク経由のため、実体パスで返す
  return realpathSync(mkdtempSync(join(tmpdir(), 'cinematic-mcp-test-')));
}

function makeContext(root: string): ToolContext {
  return { roots: loadRoots({ CINEMATIC_MCP_ROOTS: root }), session: null };
}

function call(ctx: ToolContext, name: string, args: Record<string, unknown> = {}): Record<string, unknown> {
  return callTool(ctx, buildTools(), name, args) as Record<string, unknown>;
}

function expectToolError(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof McpToolError, `McpToolError ではない: ${String(err)}`);
    assert.equal((err as McpToolError).code, code);
    return true;
  });
}

// ─── ルート制限 ───────────────────────────────────────────────

test('CINEMATIC_MCP_ROOTS 未設定では起動を拒否する', () => {
  expectToolError(() => loadRoots({}), 'ROOTS_NOT_CONFIGURED');
  expectToolError(() => loadRoots({ CINEMATIC_MCP_ROOTS: '  ' }), 'ROOTS_NOT_CONFIGURED');
});

test('存在しないルートは起動を拒否する', () => {
  expectToolError(() => loadRoots({ CINEMATIC_MCP_ROOTS: '/nonexistent-cinematic-root' }), 'ROOT_NOT_FOUND');
});

test('ルート外パスとシンボリックリンク脱出を拒否する', () => {
  const root = makeRoot();
  const outside = makeRoot();
  const roots = loadRoots({ CINEMATIC_MCP_ROOTS: root });
  expectToolError(() => resolveWithinRoots(roots, join(outside, 'x')), 'PATH_OUTSIDE_ROOTS');
  expectToolError(() => resolveWithinRoots(roots, '../escape'), 'PATH_OUTSIDE_ROOTS');

  symlinkSync(outside, join(root, 'link-out'));
  expectToolError(() => resolveWithinRoots(roots, 'link-out/secret.txt'), 'PATH_OUTSIDE_ROOTS');

  const inside = resolveWithinRoots(roots, 'proj/media/a.mp4');
  assert.ok(inside.startsWith(root));
});

// ─── プロジェクトとロック ─────────────────────────────────────

test('プロジェクト作成・保存・再オープンで内容が一致する', () => {
  const root = makeRoot();
  const ctx = makeContext(root);
  const created = call(ctx, 'project_create', { path: 'demo', name: 'Demo' });
  assert.equal(created.name, 'Demo');
  assert.equal(created.clipCount, 0);
  assert.ok(existsSync(join(root, 'demo', 'project.json')));
  assert.ok(existsSync(join(root, 'demo', 'media')));
  assert.ok(existsSync(join(root, 'demo', '.cinematic-lock')));

  call(ctx, 'captions_add', { cues: [{ start: 0, end: 2, text: 'こんにちは' }] });
  call(ctx, 'project_save');
  call(ctx, 'project_close');

  const reopened = call(ctx, 'project_open', { path: 'demo' });
  assert.equal(reopened.clipCount, 1);
  const timeline = call(ctx, 'timeline_read', {});
  const tracks = timeline.tracks as { type: string; clips: { text?: string }[] }[];
  const textTrack = tracks.find(t => t.type === 'text');
  assert.equal(textTrack?.clips[0]?.text, 'こんにちは');
});

test('他プロセスのロックがあると読み取り専用になり編集を拒否する', () => {
  const root = makeRoot();
  const roots = loadRoots({ CINEMATIC_MCP_ROOTS: root });
  const session = createProject(roots, 'locked', 'Locked');
  closeProject(session, false);
  // 生存中の別 PID (親プロセス) のロックを置く
  writeFileSync(
    join(root, 'locked', '.cinematic-lock'),
    JSON.stringify({ pid: process.ppid, startedAt: Date.now(), app: 'other' }),
  );
  const reopened = openProject(roots, 'locked');
  assert.equal(reopened.readOnly, true);
  expectToolError(() => saveProject(reopened), 'PROJECT_LOCKED');
});

test('死んだ PID の古いロックは回収される', () => {
  const root = makeRoot();
  const roots = loadRoots({ CINEMATIC_MCP_ROOTS: root });
  const session = createProject(roots, 'stale', 'Stale');
  closeProject(session, false);
  writeFileSync(
    join(root, 'stale', '.cinematic-lock'),
    JSON.stringify({ pid: 99999999, startedAt: 1, app: 'dead' }),
  );
  const reopened = openProject(roots, 'stale');
  assert.equal(reopened.readOnly, false);
  closeProject(reopened, false);
});

test('v1 プロジェクトの初回保存で project.earlier.json が残る', () => {
  const root = makeRoot();
  const dir = join(root, 'legacy');
  mkdirSync(join(dir, 'media'), { recursive: true });
  const v1 = {
    kind: 'cinematic-studio-project', version: 1, savedAt: 42,
    projectName: 'Legacy', mediaItems: [], tracks: [], transitions: [], keyframes: [],
    exportSettings: { format: 'h264', resolution: '1080p', framerate: '30' },
  };
  writeFileSync(join(dir, 'project.json'), JSON.stringify(v1));
  const roots = loadRoots({ CINEMATIC_MCP_ROOTS: root });
  const session = openProject(roots, 'legacy');
  assert.equal(session.migratedFromOlderVersion, true);
  saveProject(session);
  const earlier = JSON.parse(readFileSync(join(dir, 'project.earlier.json'), 'utf8')) as { version: number };
  assert.equal(earlier.version, 1);
  const saved = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')) as { version: number };
  assert.equal(saved.version, 2);
  closeProject(session, false);
});

// ─── 編集バッチ ───────────────────────────────────────────────

function projectWithClip(root: string): ToolContext {
  const ctx = makeContext(root);
  call(ctx, 'project_create', { path: 'edit', name: 'Edit' });
  const session = ctx.session!;
  session.state = {
    ...session.state,
    mediaItems: [{
      id: 'm1', name: 'clip.mp4', type: 'video', duration: 10, thumbnail: '',
      tags: [], addedAt: 1, sourcePath: 'media/clip.mp4', loadStatus: 'ready',
    }],
  };
  call(ctx, 'edit_apply', { operations: [{ op: 'add_clip', mediaId: 'm1', startTime: 0 }] });
  return ctx;
}

test('バッチ原子性: 不正な操作が1件あれば全体を適用しない', () => {
  const root = makeRoot();
  const ctx = projectWithClip(root);
  const session = ctx.session!;
  const clipId = session.state.tracks[0].clips[0].id;
  const before = JSON.stringify(session.state.tracks);

  expectToolError(() => applyEditBatch(session.state, [
    { op: 'move', clipId, newStartTime: 5 },
    { op: 'split', clipId, splitTime: 999 }, // クリップ外 → 不正
  ]), 'OP_REJECTED');
  assert.equal(JSON.stringify(session.state.tracks), before, '元の状態が変わっていない');
});

test('バッチ全体が undo 1ステップになる', () => {
  const root = makeRoot();
  const ctx = projectWithClip(root);
  const session = ctx.session!;
  const clipId = session.state.tracks[0].clips[0].id;
  const pastBefore = session.state.past.length;

  call(ctx, 'edit_apply', {
    operations: [
      { op: 'split', clipId, splitTime: 4 },
      { op: 'set_keyframe', clipId, property: 'opacity', time: 1, value: 0.5 },
    ],
  });
  assert.equal(session.state.past.length, pastBefore + 1);
  assert.equal(session.state.tracks[0].clips.length, 2);
  assert.equal(session.state.keyframes.length, 1);

  call(ctx, 'edit_undo');
  assert.equal(session.state.tracks[0].clips.length, 1);
  assert.equal(session.state.keyframes.length, 0);

  call(ctx, 'edit_redo');
  assert.equal(session.state.tracks[0].clips.length, 2);
});

test('trim は素材の尺を超えると拒否される', () => {
  const root = makeRoot();
  const ctx = projectWithClip(root);
  const clipId = ctx.session!.state.tracks[0].clips[0].id;
  expectToolError(
    () => call(ctx, 'edit_apply', { operations: [{ op: 'trim', clipId, newStartTime: 0, newDuration: 20 }] }),
    'OP_REJECTED',
  );
});

test('字幕追加・レーン一括スタイル・SRT 書き出し', () => {
  const root = makeRoot();
  const ctx = makeContext(root);
  call(ctx, 'project_create', { path: 'subs', name: 'Subs' });
  const added = call(ctx, 'captions_add', {
    cues: [
      { start: 0, end: 2, text: '一行目' },
      { start: 2.5, end: 4, text: '二行目' },
    ],
  });
  assert.equal((added.clipIds as string[]).length, 2);

  const updated = call(ctx, 'captions_update', {
    sourceId: added.sourceId as string,
    changes: { fontSize: 56 },
  });
  assert.equal((updated.updatedClipIds as string[]).length, 2);
  const clips = ctx.session!.state.tracks.find(t => t.type === 'text')!.clips;
  assert.ok(clips.every(c => c.fontSize === 56));

  const srt = call(ctx, 'export_srt', {});
  assert.equal(srt.cueCount, 2);
  assert.ok((srt.srt as string).includes('00:00:00,000 --> 00:00:02,000'));
  assert.ok(existsSync(join(root, 'subs', 'subtitles.srt')));
});

test('字幕の不正 cue は拒否される', () => {
  const root = makeRoot();
  const ctx = makeContext(root);
  call(ctx, 'project_create', { path: 'bad', name: 'Bad' });
  expectToolError(
    () => addCaptions(ctx.session!.state, [{ start: 3, end: 3, text: 'x' }]),
    'INVALID_ARGUMENT',
  );
  expectToolError(
    () => updateCaptions(ctx.session!.state, {}, { fontSize: 10 }),
    'INVALID_ARGUMENT',
  );
});

// ─── プロトコル (子プロセス) ──────────────────────────────────

interface RpcClient {
  call: (method: string, params?: unknown) => Promise<Record<string, unknown>>;
  close: () => void;
}

function startServer(root: string): RpcClient {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--experimental-strip-types', 'mcp/server.ts'],
    { cwd: join(import.meta.dirname, '..'), env: { ...process.env, CINEMATIC_MCP_ROOTS: root } },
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
  return {
    call: (method, params) => new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
    close: () => { child.stdin!.end(); child.kill(); },
  };
}

test('プロトコル契約: initialize / tools/list / tools/call / エラー形', async () => {
  const root = makeRoot();
  const client = startServer(root);
  try {
    const init = await client.call('initialize', { protocolVersion: '2024-11-05' });
    const initResult = init.result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(initResult.protocolVersion, '2024-11-05');
    assert.equal(initResult.serverInfo.name, 'cinematic-mcp');

    const list = await client.call('tools/list');
    const tools = (list.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
    const names = tools.map(t => t.name);
    for (const expected of [
      'cinematic_version', 'project_list', 'project_create', 'project_open',
      'project_save', 'project_close', 'timeline_read', 'media_probe',
      'media_import', 'edit_apply', 'edit_undo', 'edit_redo',
      'captions_add', 'captions_update', 'export_srt',
    ]) {
      assert.ok(names.includes(expected), `ツール ${expected} が無い`);
    }
    assert.ok(tools.every(t => t.inputSchema !== undefined));

    const version = await client.call('tools/call', { name: 'cinematic_version', arguments: {} });
    const vResult = version.result as { isError: boolean; structuredContent: { projectFileVersion: number } };
    assert.equal(vResult.isError, false);
    assert.equal(vResult.structuredContent.projectFileVersion, 2);

    const toolError = await client.call('tools/call', { name: 'timeline_read', arguments: {} });
    const eResult = toolError.result as { isError: boolean; content: { text: string }[] };
    assert.equal(eResult.isError, true);
    assert.equal(JSON.parse(eResult.content[0].text).code, 'NO_PROJECT_OPEN');

    const unknown = await client.call('no/such-method');
    assert.equal((unknown.error as { code: number }).code, -32601);
  } finally {
    client.close();
  }
});

test('ルート未設定のサーバーは起動に失敗する', async () => {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', 'mcp/server.ts'],
    { cwd: join(import.meta.dirname, '..'), env: { ...process.env, CINEMATIC_MCP_ROOTS: '' } },
  );
  const exitCode = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  assert.equal(exitCode, 1);
});
