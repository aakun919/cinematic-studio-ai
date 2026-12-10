// Package 8a-2 — MCP ツール定義とハンドラ
//
// ツール一覧は設計書 (Package 8 8a) のとおり。書き出し (8b) と
// 解析系 (8c) のツールはここに含めない。

import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Clip, MediaItem } from '../src/core/types.ts';
import { PROJECT_FILE_VERSION } from '../src/core/projectFile.ts';
import { editorReducer } from '../src/core/editorCore.ts';
import { clipsToSrt } from '../src/core/subtitles.ts';
import { McpToolError, invalidArgument, notFound } from './errors.ts';
import { resolveWithinRoots, type McpRoots } from './roots.ts';
import {
  closeProject, createProject, listProjects, openProject, requireWritable,
  saveProject, MEDIA_DIR_NAME, type ProjectSession,
} from './projectStore.ts';
import { applyEditBatch, addCaptions, updateCaptions } from './editOps.ts';
import {
  detectMediaTypeByExtension, extensionOf, probeMedia, resolveFfprobePath,
  MIME_BY_EXT, SUPPORTED_EXTENSIONS,
} from './probe.ts';

export const MCP_SERVER_VERSION = '0.1.0';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];

const DEFAULT_MAX_MEDIA_BYTES = 2 * 1024 * 1024 * 1024;

export interface ToolContext {
  roots: McpRoots;
  session: ProjectSession | null;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (ctx: ToolContext, args: Record<string, unknown>) => unknown;
}

function reqString(args: Record<string, unknown>, field: string): string {
  const v = args[field];
  if (typeof v !== 'string' || v.trim() === '') throw invalidArgument(`${field} は空でない文字列が必要です`, { field });
  return v;
}

function optString(args: Record<string, unknown>, field: string): string | undefined {
  const v = args[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw invalidArgument(`${field} は文字列が必要です`, { field });
  return v;
}

function optNumber(args: Record<string, unknown>, field: string): number | undefined {
  const v = args[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw invalidArgument(`${field} は有限の数値が必要です`, { field });
  return v;
}

function requireSession(ctx: ToolContext): ProjectSession {
  if (!ctx.session) {
    throw new McpToolError('NO_PROJECT_OPEN', 'プロジェクトが開かれていません。project_create か project_open を先に実行してください');
  }
  return ctx.session;
}

function ensureNoDirtySession(ctx: ToolContext): void {
  if (ctx.session?.dirty) {
    throw new McpToolError(
      'UNSAVED_CHANGES',
      '開いているプロジェクトに未保存の変更があります。project_save するか project_close (save: false) してから開き直してください',
      { path: ctx.session.dir },
    );
  }
  if (ctx.session) {
    closeProject(ctx.session, false);
    ctx.session = null;
  }
}

function sessionSummary(session: ProjectSession): Record<string, unknown> {
  const { state } = session;
  return {
    name: state.projectName,
    path: session.dir,
    readOnly: session.readOnly,
    dirty: session.dirty,
    totalDuration: state.totalDuration,
    mediaCount: state.mediaItems.length,
    clipCount: state.tracks.reduce((n, t) => n + t.clips.length, 0),
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
  };
}

function aspectRatioString(width?: number, height?: number): string | undefined {
  if (!width || !height) return undefined;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(width, height);
  return `${width / g}:${height / g}`;
}

const THUMBNAIL_BY_TYPE: Record<string, string> = {
  video: 'linear-gradient(135deg, #0f2027 0%, #203a43 50%, #2c5364 100%)',
  photo: 'linear-gradient(135deg, #c0392b 0%, #8e44ad 100%)',
  audio: 'linear-gradient(135deg, #0f0c29 0%, #302b63 50%, #24243e 100%)',
};

function atomicWriteText(path: string, content: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

function overlaps(clip: Clip, fromSec?: number, toSec?: number): boolean {
  const start = clip.startTime;
  const end = clip.startTime + clip.duration;
  if (fromSec !== undefined && end <= fromSec) return false;
  if (toSec !== undefined && start >= toSec) return false;
  return true;
}

export function buildTools(): ToolDefinition[] {
  return [
    {
      name: 'cinematic_version',
      description: 'MCP サーバーの版・対応 ProjectFile 版・許可ルート・ffprobe の有無を返す',
      inputSchema: { type: 'object', properties: {} },
      handler: (ctx) => ({
        name: 'cinematic-mcp',
        serverVersion: MCP_SERVER_VERSION,
        projectFileVersion: PROJECT_FILE_VERSION,
        supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
        roots: ctx.roots.roots,
        ffprobe: resolveFfprobePath(),
        openProject: ctx.session ? sessionSummary(ctx.session) : null,
      }),
    },
    {
      name: 'project_list',
      description: '許可ルート内のフォルダ形式プロジェクト一覧を返す',
      inputSchema: { type: 'object', properties: {} },
      handler: (ctx) => ({ projects: listProjects(ctx.roots) }),
    },
    {
      name: 'project_create',
      description: 'フォルダ形式プロジェクトを新規作成して開く (project.json + media/)',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'プロジェクトフォルダのパス (許可ルート内)' },
          name: { type: 'string', description: 'プロジェクト名' },
        },
        required: ['path', 'name'],
      },
      handler: (ctx, args) => {
        ensureNoDirtySession(ctx);
        const session = createProject(ctx.roots, reqString(args, 'path'), reqString(args, 'name'));
        ctx.session = session;
        return sessionSummary(session);
      },
    },
    {
      name: 'project_open',
      description: '既存のフォルダ形式プロジェクトを開く。他プロセス編集中なら読み取り専用になる',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'プロジェクトフォルダのパス' } },
        required: ['path'],
      },
      handler: (ctx, args) => {
        ensureNoDirtySession(ctx);
        const session = openProject(ctx.roots, reqString(args, 'path'));
        ctx.session = session;
        return sessionSummary(session);
      },
    },
    {
      name: 'project_save',
      description: '開いているプロジェクトを project.json へ原子的保存する',
      inputSchema: { type: 'object', properties: {} },
      handler: (ctx) => {
        const session = requireSession(ctx);
        const result = saveProject(session);
        return { ...result, ...sessionSummary(session) };
      },
    },
    {
      name: 'project_close',
      description: 'プロジェクトを閉じてロックを解放する。save: true で保存してから閉じる',
      inputSchema: {
        type: 'object',
        properties: { save: { type: 'boolean', description: '閉じる前に保存するか (既定 false)' } },
      },
      handler: (ctx, args) => {
        const session = requireSession(ctx);
        const summary = sessionSummary(session);
        closeProject(session, args.save === true);
        ctx.session = null;
        return { closed: true, ...summary };
      },
    },
    {
      name: 'timeline_read',
      description: 'タイムライン (トラック・クリップ・素材・字幕・解析結果) を ID 付きで返す。trackId / fromSec / toSec で部分取得できる',
      inputSchema: {
        type: 'object',
        properties: {
          trackId: { type: 'string', description: 'このトラックだけ返す' },
          fromSec: { type: 'number', description: 'この秒以降と重なるクリップだけ返す' },
          toSec: { type: 'number', description: 'この秒より前と重なるクリップだけ返す' },
          analyses: {
            type: 'string', enum: ['summary', 'full', 'none'],
            description: '解析結果の返し方 (既定 summary)',
          },
        },
      },
      handler: (ctx, args) => {
        const session = requireSession(ctx);
        const { state } = session;
        const trackId = optString(args, 'trackId');
        const fromSec = optNumber(args, 'fromSec');
        const toSec = optNumber(args, 'toSec');
        const analysesMode = optString(args, 'analyses') ?? 'summary';
        if (!['summary', 'full', 'none'].includes(analysesMode)) {
          throw invalidArgument('analyses は summary / full / none のいずれかです');
        }
        if (trackId && !state.tracks.some(t => t.id === trackId)) throw notFound('トラック', trackId);

        const tracks = state.tracks
          .filter(t => !trackId || t.id === trackId)
          .map(t => ({
            id: t.id, type: t.type, label: t.label, muted: t.muted, locked: t.locked,
            clips: t.clips.filter(c => overlaps(c, fromSec, toSec)),
          }));
        const includedClipIds = new Set(tracks.flatMap(t => t.clips.map(c => c.id)));
        const transitions = state.transitions.filter(tr =>
          (!trackId || tr.trackId === trackId)
          && includedClipIds.has(tr.fromClipId) && includedClipIds.has(tr.toClipId));
        const keyframes = state.keyframes.filter(kf => includedClipIds.has(kf.clipId));

        const analyses = analysesMode === 'none'
          ? undefined
          : analysesMode === 'full'
            ? state.analyses
            : {
              beats: state.analyses.beats.map(b => ({
                id: b.id, mediaId: b.mediaId, engine: b.engine, tempoBpm: b.tempoBpm,
                beatCount: b.beatTimes.length, createdAt: b.createdAt,
              })),
              transcripts: state.analyses.transcripts.map(t => ({
                id: t.id, mediaId: t.mediaId, engine: t.engine, language: t.language,
                cueCount: t.cues.length, createdAt: t.createdAt,
              })),
            };

        return {
          project: sessionSummary(session),
          exportSettings: state.exportSettings,
          ducking: state.ducking,
          mediaItems: state.mediaItems,
          tracks,
          transitions,
          keyframes,
          analyses,
        };
      },
    },
    {
      name: 'media_probe',
      description: 'ffprobe でメディアファイルの尺・解像度・音声有無などを返す (取り込みはしない)',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'メディアファイルのパス (許可ルート内)' } },
        required: ['path'],
      },
      handler: (ctx, args) => {
        const path = resolveWithinRoots(ctx.roots, reqString(args, 'path'));
        if (!existsSync(path) || !statSync(path).isFile()) throw notFound('ファイル', path);
        const probe = probeMedia(path);
        return { path, fileSize: statSync(path).size, ...probe };
      },
    },
    {
      name: 'media_import',
      description: 'メディアファイルをプロジェクトの media/ へコピーして素材として登録する',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '取り込むメディアファイルのパス (許可ルート内)' },
          name: { type: 'string', description: '素材の表示名 (既定はファイル名)' },
          addToTimeline: {
            type: 'object',
            description: '指定すると取り込み後にタイムラインへ配置する',
            properties: {
              trackId: { type: 'string' },
              startTime: { type: 'number' },
            },
          },
        },
        required: ['path'],
      },
      handler: (ctx, args) => {
        const session = requireSession(ctx);
        requireWritable(session);
        const sourcePath = resolveWithinRoots(ctx.roots, reqString(args, 'path'));
        if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) throw notFound('ファイル', sourcePath);

        const ext = extensionOf(sourcePath);
        const typeByExt = detectMediaTypeByExtension(sourcePath);
        if (!typeByExt) {
          throw new McpToolError(
            'UNSUPPORTED_MEDIA',
            `対応していない拡張子です: .${ext} (対応: ${Object.values(SUPPORTED_EXTENSIONS).flat().join(', ')})`,
            { path: sourcePath },
          );
        }
        const size = statSync(sourcePath).size;
        const maxBytes = Number(process.env.CINEMATIC_MCP_MAX_MEDIA_BYTES) || DEFAULT_MAX_MEDIA_BYTES;
        if (size > maxBytes) {
          throw new McpToolError(
            'MEDIA_TOO_LARGE',
            `ファイルサイズが上限 (${maxBytes} バイト) を超えています: ${size} バイト`,
            { path: sourcePath, size, maxBytes },
          );
        }
        const probe = probeMedia(sourcePath);

        const mediaDir = join(session.dir, MEDIA_DIR_NAME);
        mkdirSync(mediaDir, { recursive: true });
        const baseName = basename(sourcePath);
        let destName = baseName;
        const dot = baseName.lastIndexOf('.');
        const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
        const suffix = dot > 0 ? baseName.slice(dot) : '';
        for (let i = 1; existsSync(join(mediaDir, destName)); i++) {
          destName = `${stem}-${i}${suffix}`;
        }
        copyFileSync(sourcePath, join(mediaDir, destName));

        const item: MediaItem = {
          id: `media-${randomUUID()}`,
          name: optString(args, 'name') ?? stem,
          type: probe.type,
          duration: probe.durationSec,
          thumbnail: THUMBNAIL_BY_TYPE[probe.type],
          tags: [],
          addedAt: Date.now(),
          fileSize: size,
          mimeType: MIME_BY_EXT[ext],
          width: probe.width,
          height: probe.height,
          frameRate: probe.frameRate,
          aspectRatio: aspectRatioString(probe.width, probe.height),
          isLocalFile: true,
          sourcePath: `${MEDIA_DIR_NAME}/${destName}`,
          loadStatus: 'ready',
        };
        const before = session.state.mediaItems.length;
        session.state = editorReducer(session.state, { type: 'ADD_MEDIA_ITEM', item });
        session.dirty = true;
        const registered = session.state.mediaItems.find(m => m.id === item.id);
        const duplicate = !registered || session.state.mediaItems.length === before;

        let placedClipId: string | undefined;
        const addToTimeline = args.addToTimeline as { trackId?: string; startTime?: number } | undefined;
        if (addToTimeline && registered) {
          const result = applyEditBatch(session.state, [{
            op: 'add_clip', mediaId: item.id,
            trackId: addToTimeline.trackId, startTime: addToTimeline.startTime,
          }]);
          session.state = result.state;
          placedClipId = result.createdClipIds[0];
        }
        return {
          media: registered ?? session.state.mediaItems.find(m => m.name === item.name && m.fileSize === item.fileSize),
          duplicate,
          placedClipId,
          probe,
        };
      },
    },
    {
      name: 'edit_apply',
      description: '編集操作のバッチを原子的に適用する (全体が undo 1ステップ。1件でも不正なら全体を適用しない)',
      inputSchema: {
        type: 'object',
        properties: {
          operations: {
            type: 'array',
            description: '操作の配列。各要素は op フィールドを持つ。op: add_clip / trim / split / move / remove / ripple_delete / duplicate / update_clip / add_transition / update_transition / delete_transition / set_keyframe / delete_keyframe',
            items: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] },
          },
        },
        required: ['operations'],
      },
      handler: (ctx, args) => {
        const session = requireSession(ctx);
        requireWritable(session);
        const result = applyEditBatch(session.state, args.operations);
        session.state = result.state;
        session.dirty = true;
        return {
          applied: result.applied,
          createdClipIds: result.createdClipIds,
          createdTransitionIds: result.createdTransitionIds,
          createdKeyframeIds: result.createdKeyframeIds,
          removedClipIds: result.removedClipIds,
          project: sessionSummary(session),
        };
      },
    },
    {
      name: 'edit_undo',
      description: '直前の編集 (バッチ単位) を取り消す',
      inputSchema: { type: 'object', properties: {} },
      handler: (ctx) => {
        const session = requireSession(ctx);
        requireWritable(session);
        if (session.state.past.length === 0) {
          throw new McpToolError('NOTHING_TO_UNDO', '取り消せる編集がありません');
        }
        session.state = editorReducer(session.state, { type: 'UNDO' });
        session.dirty = true;
        return { undone: true, project: sessionSummary(session) };
      },
    },
    {
      name: 'edit_redo',
      description: '取り消した編集をやり直す',
      inputSchema: { type: 'object', properties: {} },
      handler: (ctx) => {
        const session = requireSession(ctx);
        requireWritable(session);
        if (session.state.future.length === 0) {
          throw new McpToolError('NOTHING_TO_REDO', 'やり直せる編集がありません');
        }
        session.state = editorReducer(session.state, { type: 'REDO' });
        session.dirty = true;
        return { redone: true, project: sessionSummary(session) };
      },
    },
    {
      name: 'captions_add',
      description: 'タイムライン秒の字幕 cue 列を字幕クリップとして追加する (undo 1ステップ)',
      inputSchema: {
        type: 'object',
        properties: {
          cues: {
            type: 'array',
            description: '字幕 cue の配列',
            items: {
              type: 'object',
              properties: {
                start: { type: 'number', description: '開始 (タイムライン秒)' },
                end: { type: 'number', description: '終了 (タイムライン秒)' },
                text: { type: 'string' },
                words: {
                  type: 'array',
                  description: 'カラオケ用トークン (タイムライン秒)',
                  items: {
                    type: 'object',
                    properties: { text: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' } },
                    required: ['text', 'start', 'end'],
                  },
                },
              },
              required: ['start', 'end', 'text'],
            },
          },
          trackId: { type: 'string', description: '配置先 text トラック (既定は最初の text トラック、無ければ作成)' },
          sourceId: { type: 'string', description: '字幕グループ ID (既定は自動生成)' },
        },
        required: ['cues'],
      },
      handler: (ctx, args) => {
        const session = requireSession(ctx);
        requireWritable(session);
        const result = addCaptions(session.state, args.cues, {
          trackId: optString(args, 'trackId'),
          sourceId: optString(args, 'sourceId'),
        });
        session.state = result.state;
        session.dirty = true;
        return {
          clipIds: result.clipIds, sourceId: result.sourceId, trackId: result.trackId,
          project: sessionSummary(session),
        };
      },
    },
    {
      name: 'captions_update',
      description: '字幕クリップ群のスタイルを一括変更する (レーン一括スタイル対応)。対象は clipIds / sourceId / trackId のいずれか',
      inputSchema: {
        type: 'object',
        properties: {
          clipIds: { type: 'array', items: { type: 'string' } },
          sourceId: { type: 'string' },
          trackId: { type: 'string', description: 'この text トラックの字幕全体が対象 (レーン一括)' },
          changes: {
            type: 'object',
            properties: {
              text: { type: 'string', description: '単一クリップ指定時のみ' },
              fontSize: { type: 'number' },
              fontFamily: { type: 'string' },
              textAlign: { type: 'string', enum: ['left', 'center', 'right'] },
              x: { type: 'number' },
              y: { type: 'number' },
              scale: { type: 'number' },
              shiftSec: { type: 'number', description: '一律シフト秒 (sourceId か単一クリップ指定時のみ)' },
            },
          },
        },
        required: ['changes'],
      },
      handler: (ctx, args) => {
        const session = requireSession(ctx);
        requireWritable(session);
        const changesRaw = args.changes;
        if (typeof changesRaw !== 'object' || changesRaw === null) throw invalidArgument('changes はオブジェクトが必要です');
        const result = updateCaptions(session.state, {
          clipIds: Array.isArray(args.clipIds) ? args.clipIds as string[] : undefined,
          sourceId: optString(args, 'sourceId'),
          trackId: optString(args, 'trackId'),
        }, changesRaw as Record<string, unknown>);
        session.state = result.state;
        session.dirty = true;
        return { updatedClipIds: result.updatedClipIds, project: sessionSummary(session) };
      },
    },
    {
      name: 'export_srt',
      description: '字幕クリップを SRT ファイルへ書き出す (既存の clipsToSrt を再利用)',
      inputSchema: {
        type: 'object',
        properties: {
          outputPath: { type: 'string', description: '出力先 (既定はプロジェクト内の subtitles.srt)' },
          trackId: { type: 'string', description: 'このトラックの字幕だけ書き出す' },
        },
      },
      handler: (ctx, args) => {
        const session = requireSession(ctx);
        const trackId = optString(args, 'trackId');
        let clips: Clip[];
        if (trackId) {
          const track = session.state.tracks.find(t => t.id === trackId);
          if (!track) throw notFound('トラック', trackId);
          clips = track.clips;
        } else {
          clips = session.state.tracks.filter(t => t.type === 'text').flatMap(t => t.clips);
        }
        const srt = clipsToSrt(clips);
        if (srt === '') {
          throw new McpToolError('NO_CAPTIONS', '書き出せる字幕クリップがありません');
        }
        const outputPath = args.outputPath !== undefined
          ? resolveWithinRoots(ctx.roots, reqString(args, 'outputPath'))
          : join(session.dir, 'subtitles.srt');
        mkdirSync(dirname(outputPath), { recursive: true });
        atomicWriteText(outputPath, srt);
        const cueCount = srt.split('\n\n').filter(block => block.trim() !== '').length;
        return { path: outputPath, cueCount, srt };
      },
    },
  ];
}

export function callTool(ctx: ToolContext, tools: ToolDefinition[], name: string, args: unknown): unknown {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new McpToolError('UNKNOWN_TOOL', `未知のツールです: ${name}`, { name });
  const record = (typeof args === 'object' && args !== null && !Array.isArray(args))
    ? args as Record<string, unknown>
    : {};
  return tool.handler(ctx, record);
}
