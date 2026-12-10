// Package 8a-2 — 書き込みルート制限 (CINEMATIC_MCP_ROOTS)
//
// 安全設計 (設計書 Package 8):
// - 環境変数 CINEMATIC_MCP_ROOTS 未設定・空の場合は起動を拒否する
// - パスは正規化し、実体 (realpath) でルート内判定する。
//   シンボリックリンク経由の脱出も拒否する
// - 存在しないパス (新規作成) は、存在する最も近い祖先の realpath で判定する

import { existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path';
import { McpToolError } from './errors.ts';

export interface McpRoots {
  /** realpath 済みのルート絶対パス */
  roots: string[];
}

/** 環境変数からルートを読み込む。未設定・不在ルートは起動拒否 */
export function loadRoots(env: NodeJS.ProcessEnv = process.env): McpRoots {
  const raw = env.CINEMATIC_MCP_ROOTS;
  if (!raw || raw.trim() === '') {
    throw new McpToolError(
      'ROOTS_NOT_CONFIGURED',
      '環境変数 CINEMATIC_MCP_ROOTS が未設定です。MCP サーバーの操作を許可するフォルダを ' +
      `「${delimiter}」区切りで指定してください (例: CINEMATIC_MCP_ROOTS=/Users/you/CinematicProjects)`,
    );
  }
  const roots: string[] = [];
  for (const part of raw.split(delimiter)) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const abs = resolve(trimmed);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new McpToolError(
        'ROOT_NOT_FOUND',
        `CINEMATIC_MCP_ROOTS のルートが存在しないかフォルダではありません: ${abs}`,
        { root: abs },
      );
    }
    roots.push(realpathSync(abs));
  }
  if (roots.length === 0) {
    throw new McpToolError('ROOTS_NOT_CONFIGURED', 'CINEMATIC_MCP_ROOTS に有効なルートがありません');
  }
  return { roots };
}

function isWithin(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

/** 存在する最も近い祖先の realpath + 残りの相対部分で実体パスを求める */
function realpathLoose(absPath: string): string {
  let current = absPath;
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = resolve(current, '..');
    if (parent === current) break;
    rest.unshift(current.slice(parent.length + 1));
    current = parent;
  }
  const real = realpathSync(current);
  return rest.length > 0 ? join(real, ...rest) : real;
}

/**
 * ツール引数のパスをルート内の絶対パスへ解決する。
 * 相対パスは先頭ルート基準。ルート外・シンボリックリンク脱出は拒否。
 */
export function resolveWithinRoots(roots: McpRoots, input: string): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new McpToolError('INVALID_ARGUMENT', 'パスが空です');
  }
  const abs = isAbsolute(input) ? resolve(input) : resolve(roots.roots[0], input);
  const real = realpathLoose(abs);
  if (!roots.roots.some(root => isWithin(real, root))) {
    throw new McpToolError(
      'PATH_OUTSIDE_ROOTS',
      `許可ルート外のパスは操作できません: ${input}`,
      { path: input, roots: roots.roots },
    );
  }
  return real;
}
