// Package 8a-2 — ffprobe によるメディア情報取得
//
// ffprobe の解決順 (スパイク記録 docs/PACKAGE8A_SPIKE.md):
// 環境変数 CINEMATIC_FFPROBE → 実行ファイル同階層 (ffprobe /
// ffprobe-<triple>) → 開発時フォールバック (src-tauri/binaries/) → PATH。
// 見つからない場合は捏造せず FFPROBE_NOT_FOUND エラーにする。

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MediaType } from '../src/core/types.ts';
import { McpToolError } from './errors.ts';

/** GUI (mediaManager) と同じ対応拡張子。MCP 側の取り込み許可リストもこれを使う */
export const SUPPORTED_EXTENSIONS: Record<MediaType, string[]> = {
  video: ['mp4', 'mov', 'webm', 'm4v'],
  photo: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
  audio: ['mp3', 'wav', 'aac', 'm4a', 'ogg'],
};

export const MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/x-m4v',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', m4a: 'audio/mp4', ogg: 'audio/ogg',
};

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

export function detectMediaTypeByExtension(filename: string): MediaType | null {
  const ext = extensionOf(filename);
  for (const type of ['video', 'photo', 'audio'] as MediaType[]) {
    if (SUPPORTED_EXTENSIONS[type].includes(ext)) return type;
  }
  return null;
}

function targetTriple(): string {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'darwin') return `${arch}-apple-darwin`;
  if (process.platform === 'win32') return `${arch}-pc-windows-msvc`;
  return `${arch}-unknown-linux-gnu`;
}

export function resolveFfprobePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env.CINEMATIC_FFPROBE;
  if (fromEnv && fromEnv !== '') {
    return existsSync(fromEnv) ? fromEnv : null;
  }
  const exeDir = dirname(process.execPath);
  const candidates = [
    join(exeDir, 'ffprobe'),
    join(exeDir, `ffprobe-${targetTriple()}`),
    join(process.cwd(), 'src-tauri', 'binaries', `ffprobe-${targetTriple()}`),
    join(process.cwd(), 'src-tauri', 'binaries', 'ffprobe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ffprobe'], { encoding: 'utf8' });
  if (which.status === 0) {
    const found = which.stdout.trim().split('\n')[0]?.trim();
    if (found) return found;
  }
  return null;
}

export interface MediaProbeResult {
  type: MediaType;
  durationSec: number;
  width?: number;
  height?: number;
  frameRate?: number;
  hasAudio: boolean;
  audioSampleRate?: number;
  videoCodec?: string;
  audioCodec?: string;
  formatName?: string;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_rate?: string;
  disposition?: { attached_pic?: number };
}

function parseFrameRate(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const [num, den] = raw.split('/').map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0 || num === 0) return undefined;
  return Math.round((num / den) * 100) / 100;
}

/** ffprobe を実行してメディア情報を返す。失敗は構造化エラー */
export function probeMedia(filePath: string, env: NodeJS.ProcessEnv = process.env): MediaProbeResult {
  const ffprobe = resolveFfprobePath(env);
  if (!ffprobe) {
    throw new McpToolError(
      'FFPROBE_NOT_FOUND',
      'ffprobe が見つかりません。scripts/fetch-ffprobe.sh で静的ビルドを取得するか、' +
      '環境変数 CINEMATIC_FFPROBE に ffprobe のパスを指定してください',
    );
  }
  const run = spawnSync(
    ffprobe,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (run.status !== 0) {
    throw new McpToolError(
      'PROBE_FAILED',
      `ffprobe がメディア情報を取得できませんでした: ${(run.stderr || '').trim().slice(0, 300)}`,
      { path: filePath },
    );
  }
  let parsed: { streams?: FfprobeStream[]; format?: { duration?: string; format_name?: string } };
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    throw new McpToolError('PROBE_FAILED', 'ffprobe の出力を解析できませんでした', { path: filePath });
  }
  const streams = parsed.streams ?? [];
  const video = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audio = streams.find(s => s.codec_type === 'audio');
  const byExt = detectMediaTypeByExtension(filePath);
  const type: MediaType | null = byExt ?? (video ? 'video' : audio ? 'audio' : null);
  if (!type) {
    throw new McpToolError('UNSUPPORTED_MEDIA', `対応していないメディア形式です: ${filePath}`, { path: filePath });
  }
  const rawDuration = Number(parsed.format?.duration);
  const durationSec = type === 'photo'
    ? 5 // GUI の画像標準表示時間と合わせる
    : (Number.isFinite(rawDuration) ? Math.round(rawDuration * 100) / 100 : 0);
  if (type !== 'photo' && !(durationSec > 0)) {
    throw new McpToolError('PROBE_FAILED', `メディアの尺を取得できませんでした: ${filePath}`, { path: filePath });
  }
  const sampleRate = audio?.sample_rate ? Number(audio.sample_rate) : undefined;
  return {
    type,
    durationSec,
    width: video?.width,
    height: video?.height,
    frameRate: parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate),
    hasAudio: audio !== undefined,
    audioSampleRate: Number.isFinite(sampleRate) ? sampleRate : undefined,
    videoCodec: video?.codec_name,
    audioCodec: audio?.codec_name,
    formatName: parsed.format?.format_name,
  };
}
