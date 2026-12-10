// Package 8a-2 — フォルダ形式プロジェクトの読み書き
//
// 形式: <projectDir>/project.json (ProjectFile v2) + media/ + .cinematic-lock
// - 保存は一時ファイル → rename の原子的書き込み
// - v1 からの移行時は初回保存で project.earlier.json に旧内容を残す
// - ロックは PID + 開始時刻。他プロセスが保持中なら読み取り専用で開く。
//   PID が死んでいる古いロックは回収する

import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { EditorState, Track } from '../src/core/types.ts';
import {
  parseProjectFile, projectToStateSlice, serializeProject,
  PROJECT_FILE_VERSION,
} from '../src/core/projectFile.ts';
import { createEditorState, editorReducer } from '../src/core/editorCore.ts';
import { McpToolError } from './errors.ts';
import { resolveWithinRoots, type McpRoots } from './roots.ts';

export const PROJECT_FILE_NAME = 'project.json';
export const EARLIER_FILE_NAME = 'project.earlier.json';
export const LOCK_FILE_NAME = '.cinematic-lock';
export const MEDIA_DIR_NAME = 'media';

export interface ProjectSession {
  dir: string;
  state: EditorState;
  readOnly: boolean;
  dirty: boolean;
  /** 開いた時点のファイル版が現行より古い (移行対象) */
  migratedFromOlderVersion: boolean;
  /** 移行時の project.earlier.json 退避が済んでいるか */
  earlierSaved: boolean;
  lockHeldByUs: boolean;
}

export interface ProjectSummary {
  name: string;
  path: string;
  savedAt: number;
  mediaCount: number;
  clipCount: number;
}

function defaultTracks(): Track[] {
  return [
    { id: 'track-video-1', type: 'video', label: 'Video 1', muted: false, locked: false, clips: [] },
    { id: 'track-text-1', type: 'text', label: 'Titles', muted: false, locked: false, clips: [] },
    { id: 'track-audio-1', type: 'audio', label: 'Music', muted: false, locked: false, clips: [] },
  ];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface LockInfo { pid: number; startedAt: number; app?: string }

function readLock(dir: string): LockInfo | null {
  const lockPath = join(dir, LOCK_FILE_NAME);
  if (!existsSync(lockPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockInfo>;
    if (typeof parsed.pid === 'number') {
      return { pid: parsed.pid, startedAt: parsed.startedAt ?? 0, app: parsed.app };
    }
  } catch { /* 壊れたロックは回収対象 */ }
  return { pid: -1, startedAt: 0 };
}

/** ロックを取得する。他の生存プロセスが保持中なら false (読み取り専用) */
function acquireLock(dir: string): boolean {
  const existing = readLock(dir);
  if (existing && existing.pid !== process.pid && existing.pid > 0 && isPidAlive(existing.pid)) {
    return false;
  }
  const info: LockInfo = { pid: process.pid, startedAt: Date.now(), app: 'cinematic-mcp' };
  writeFileSync(join(dir, LOCK_FILE_NAME), JSON.stringify(info), 'utf8');
  return true;
}

export function releaseLock(session: ProjectSession): void {
  if (!session.lockHeldByUs) return;
  const lockPath = join(session.dir, LOCK_FILE_NAME);
  const existing = readLock(session.dir);
  if (existing && existing.pid === process.pid) {
    rmSync(lockPath, { force: true });
  }
  session.lockHeldByUs = false;
}

function atomicWriteFile(path: string, content: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

function stateFromProjectFile(rawText: string, dir: string): { state: EditorState; migrated: boolean } {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    throw new McpToolError('PROJECT_INVALID', `project.json が JSON として読めません: ${dir}`);
  }
  const parsed = parseProjectFile(raw);
  if (!parsed) {
    throw new McpToolError(
      'PROJECT_INVALID',
      `project.json が Cinematic Studio AI のプロジェクト形式 (v${PROJECT_FILE_VERSION}) として検証できません: ${dir}`,
    );
  }
  const rawVersion = (raw as { version?: unknown }).version;
  const slice = projectToStateSlice(parsed);
  // フォルダ形式: sourcePath の実ファイル有無で loadStatus を整える
  slice.mediaItems = slice.mediaItems.map(item => {
    if (!item.sourcePath) return item;
    const exists = existsSync(join(dir, item.sourcePath));
    return exists
      ? { ...item, loadStatus: 'ready' as const, errorMessage: undefined }
      : { ...item, loadStatus: 'error' as const, errorMessage: `素材ファイルが見つかりません: ${item.sourcePath}` };
  });
  const base = createEditorState();
  const state = editorReducer(base, { type: 'RESTORE_PROJECT', slice });
  return { state, migrated: rawVersion !== PROJECT_FILE_VERSION };
}

export function createProject(
  roots: McpRoots,
  inputPath: string,
  projectName: string,
): ProjectSession {
  const dir = resolveWithinRoots(roots, inputPath);
  if (existsSync(join(dir, PROJECT_FILE_NAME))) {
    throw new McpToolError('PROJECT_EXISTS', `既にプロジェクトが存在します: ${dir}`, { path: dir });
  }
  mkdirSync(join(dir, MEDIA_DIR_NAME), { recursive: true });
  const state = createEditorState({
    projectName,
    tracks: defaultTracks(),
    projectRestored: true,
  });
  const session: ProjectSession = {
    dir, state, readOnly: false, dirty: true,
    migratedFromOlderVersion: false, earlierSaved: true, lockHeldByUs: false,
  };
  session.lockHeldByUs = acquireLock(dir);
  if (!session.lockHeldByUs) session.readOnly = true;
  saveProject(session);
  return session;
}

export function openProject(roots: McpRoots, inputPath: string): ProjectSession {
  const dir = resolveWithinRoots(roots, inputPath);
  const filePath = join(dir, PROJECT_FILE_NAME);
  if (!existsSync(filePath)) {
    throw new McpToolError('PROJECT_NOT_FOUND', `プロジェクトが見つかりません (project.json がありません): ${dir}`, { path: dir });
  }
  const rawText = readFileSync(filePath, 'utf8');
  const { state, migrated } = stateFromProjectFile(rawText, dir);
  const lockHeldByUs = acquireLock(dir);
  return {
    dir, state,
    readOnly: !lockHeldByUs,
    dirty: false,
    migratedFromOlderVersion: migrated,
    earlierSaved: existsSync(join(dir, EARLIER_FILE_NAME)),
    lockHeldByUs,
  };
}

export function saveProject(session: ProjectSession): { path: string; savedAt: number } {
  if (session.readOnly) {
    throw new McpToolError(
      'PROJECT_LOCKED',
      'このプロジェクトは他のプロセスが編集中のため読み取り専用です。保存できません',
      { path: session.dir },
    );
  }
  const filePath = join(session.dir, PROJECT_FILE_NAME);
  // 形式移行時: 旧内容を project.earlier.json に一度だけ残す
  if (session.migratedFromOlderVersion && !session.earlierSaved && existsSync(filePath)) {
    copyFileSync(filePath, join(session.dir, EARLIER_FILE_NAME));
    session.earlierSaved = true;
  }
  const file = serializeProject(session.state);
  // フォルダ形式では sourcePath 付き素材の loadStatus を実状態のまま保つ
  // (serializeProject は IndexedDB 前提で 'loading' に寄せるため戻す)
  const statusById = new Map(session.state.mediaItems.map(m => [m.id, m.loadStatus]));
  file.mediaItems = file.mediaItems.map(m =>
    m.sourcePath ? { ...m, loadStatus: statusById.get(m.id) ?? 'ready' } : m);
  atomicWriteFile(filePath, JSON.stringify(file, null, 2) + '\n');
  session.dirty = false;
  session.state = { ...session.state, saveStatus: 'saved' };
  return { path: filePath, savedAt: file.savedAt };
}

export function closeProject(session: ProjectSession, save: boolean): void {
  if (save && session.dirty) saveProject(session);
  releaseLock(session);
}

function summarize(dir: string): ProjectSummary | null {
  const filePath = join(dir, PROJECT_FILE_NAME);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = parseProjectFile(JSON.parse(readFileSync(filePath, 'utf8')));
    if (!parsed) return null;
    return {
      name: parsed.projectName,
      path: dir,
      savedAt: parsed.savedAt,
      mediaCount: parsed.mediaItems.length,
      clipCount: parsed.tracks.reduce((n, t) => n + t.clips.length, 0),
    };
  } catch {
    return null;
  }
}

/** ルート直下とその子フォルダからプロジェクトを列挙する */
export function listProjects(roots: McpRoots): ProjectSummary[] {
  const found: ProjectSummary[] = [];
  for (const root of roots.roots) {
    const self = summarize(root);
    if (self) found.push(self);
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch { continue; }
    for (const entry of entries) {
      const child = join(root, entry);
      try {
        if (!statSync(child).isDirectory()) continue;
      } catch { continue; }
      const summary = summarize(child);
      if (summary) found.push(summary);
    }
  }
  return found.sort((a, b) => b.savedAt - a.savedAt);
}

/** セッションが書き込み可能であることを保証する (編集系ツールの入口) */
export function requireWritable(session: ProjectSession): void {
  if (session.readOnly) {
    throw new McpToolError(
      'PROJECT_LOCKED',
      'このプロジェクトは他のプロセスが編集中のため読み取り専用です。編集できません',
      { path: session.dir },
    );
  }
}
