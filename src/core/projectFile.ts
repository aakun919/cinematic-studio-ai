// Cinematic Studio AI — プロジェクトファイル形式 (Task 14)
//
// 設計:
// - 編集状態のうち「再現に必要なもの」だけを版管理された ProjectFile として保存する。
//   保存対象: projectName / mediaItems(メタ情報のみ) / tracks / transitions /
//             keyframes / exportSettings
//   保存しない: 再生位置・選択状態・Undo履歴・モーダル表示などの一時的状態、
//             そして MediaItem.url (Object URL はセッション限りで無効なため)。
//             実メディアの Blob 本体は mediaStorage (IndexedDB) が持ち、
//             復元時に mediaItems の id で再結合して Object URL を再生成する。
// - version が一致しないファイルは読み込まない (将来はここで移行処理を分岐する)。
// - このモジュールは純粋関数のみ。IndexedDB への読み書きは projectStorage.ts。

import type {
  EditorState, MediaItem, Track, Transition, Keyframe, ExportSettings,
  BeatAnalysis, TranscriptAnalysis, ProjectAnalyses, DuckingSettings,
} from './types.ts';
import { DEFAULT_DUCKING_SETTINGS } from './ducking.ts';

export const PROJECT_FILE_KIND = 'cinematic-studio-project';
export const PROJECT_FILE_VERSION = 2;

export interface ProjectFile {
  kind: typeof PROJECT_FILE_KIND;
  version: typeof PROJECT_FILE_VERSION;
  savedAt: number;
  projectName: string;
  mediaItems: MediaItem[];
  tracks: Track[];
  transitions: Transition[];
  keyframes: Keyframe[];
  exportSettings: ExportSettings;
  /** 音声解析結果 (Package 5)。v1 ファイルからの移行時は空 */
  analyses: ProjectAnalyses;
  /** 発話中ダッキング設定 (Package 7a)。欠落時は既定値 */
  ducking: DuckingSettings;
}

/** RESTORE_PROJECT アクションへ渡す、検証済みの状態スライス */
export interface ProjectStateSlice {
  projectName: string;
  mediaItems: MediaItem[];
  tracks: Track[];
  transitions: Transition[];
  keyframes: Keyframe[];
  exportSettings: ExportSettings;
  analyses: ProjectAnalyses;
  ducking: DuckingSettings;
  totalDuration: number;
}

export const EMPTY_ANALYSES: ProjectAnalyses = { beats: [], transcripts: [] };

function computeTotalDuration(tracks: Track[]): number {
  let max = 0;
  for (const track of tracks) {
    for (const clip of track.clips) {
      const end = clip.startTime + clip.duration;
      if (end > max) max = end;
    }
  }
  return Math.max(max, 60);
}

/**
 * MediaItem を保存可能な形に整える。
 * url (Object URL) はセッションを跨ぐと無効なので落とす。
 * ローカルファイルは復元後に Blob から URL を再生成するまで 'loading' とする。
 */
export function sanitizeMediaItemForSave(item: MediaItem): MediaItem {
  const { url: _url, ...rest } = item;
  return {
    ...rest,
    loadStatus: item.isLocalFile ? 'loading' : item.loadStatus,
  };
}

/** EditorState から ProjectFile を組み立てる */
export function serializeProject(state: EditorState, now: number = Date.now()): ProjectFile {
  return {
    kind: PROJECT_FILE_KIND,
    version: PROJECT_FILE_VERSION,
    savedAt: now,
    projectName: state.projectName,
    mediaItems: state.mediaItems.map(sanitizeMediaItemForSave),
    tracks: structuredClone(state.tracks),
    transitions: structuredClone(state.transitions),
    keyframes: structuredClone(state.keyframes),
    exportSettings: { ...state.exportSettings },
    analyses: structuredClone(state.analyses),
    ducking: { ...state.ducking },
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidMediaItem(v: unknown): v is MediaItem {
  return isRecord(v)
    && typeof v.id === 'string'
    && typeof v.name === 'string'
    && (v.type === 'video' || v.type === 'photo' || v.type === 'audio')
    && (v.sourcePath === undefined || typeof v.sourcePath === 'string');
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isValidBeatAnalysis(v: unknown): v is BeatAnalysis {
  return isRecord(v)
    && typeof v.id === 'string'
    && typeof v.mediaId === 'string'
    && typeof v.engine === 'string'
    && isFiniteNumber(v.tempoBpm)
    && Array.isArray(v.beatTimes)
    && v.beatTimes.every(isFiniteNumber)
    && (v.onsetTimes === undefined || (Array.isArray(v.onsetTimes) && v.onsetTimes.every(isFiniteNumber)))
    && isFiniteNumber(v.createdAt);
}

function isValidTranscriptAnalysis(v: unknown): v is TranscriptAnalysis {
  if (!isRecord(v)) return false;
  if (typeof v.id !== 'string' || typeof v.mediaId !== 'string') return false;
  if (typeof v.engine !== 'string' || typeof v.language !== 'string') return false;
  if (!isFiniteNumber(v.createdAt) || !Array.isArray(v.cues)) return false;
  return v.cues.every(cue => isRecord(cue)
    && typeof cue.id === 'string'
    && isFiniteNumber(cue.start)
    && isFiniteNumber(cue.end)
    && typeof cue.text === 'string'
    && Array.isArray(cue.words)
    && cue.words.every(w => isRecord(w)
      && typeof w.text === 'string'
      && isFiniteNumber(w.start)
      && isFiniteNumber(w.end)));
}

/** ducking 設定を検証する。欠落・不正な項目は既定値へ寄せる (Package 7a) */
export function parseDucking(raw: unknown): DuckingSettings {
  if (!isRecord(raw)) return { ...DEFAULT_DUCKING_SETTINGS };
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_DUCKING_SETTINGS.enabled;
  const amount = isFiniteNumber(raw.amountDb)
    ? Math.min(0, Math.max(-24, raw.amountDb))
    : DEFAULT_DUCKING_SETTINGS.amountDb;
  return { enabled, amountDb: amount };
}

/** analyses を検証する。不正な要素だけを落とす (mediaItems と同じ方針) */
function parseAnalyses(raw: unknown): ProjectAnalyses {
  if (!isRecord(raw)) return structuredClone(EMPTY_ANALYSES);
  return {
    beats: Array.isArray(raw.beats) ? (raw.beats as unknown[]).filter(isValidBeatAnalysis) : [],
    transcripts: Array.isArray(raw.transcripts) ? (raw.transcripts as unknown[]).filter(isValidTranscriptAnalysis) : [],
  };
}

/**
 * 未知のデータを ProjectFile として検証する。
 * 形式・版・必須配列が揃わない場合は null (読み込まない)。
 * mediaItems と analyses の要素は個別に検証し、不正な要素だけを落とす。
 * v1 ファイルは analyses 空として v2 へ移行する (Package 5)。
 */
export function parseProjectFile(raw: unknown): ProjectFile | null {
  if (!isRecord(raw)) return null;
  if (raw.kind !== PROJECT_FILE_KIND) return null;
  if (raw.version !== 1 && raw.version !== PROJECT_FILE_VERSION) return null;
  if (typeof raw.projectName !== 'string') return null;
  if (!Array.isArray(raw.mediaItems)) return null;
  if (!Array.isArray(raw.tracks)) return null;
  if (!Array.isArray(raw.transitions)) return null;
  if (!Array.isArray(raw.keyframes)) return null;
  if (!isRecord(raw.exportSettings)) return null;

  return {
    kind: PROJECT_FILE_KIND,
    version: PROJECT_FILE_VERSION,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
    projectName: raw.projectName,
    mediaItems: (raw.mediaItems as unknown[]).filter(isValidMediaItem),
    tracks: raw.tracks as Track[],
    transitions: raw.transitions as Transition[],
    keyframes: raw.keyframes as Keyframe[],
    exportSettings: raw.exportSettings as unknown as ExportSettings,
    analyses: raw.version === 1 ? structuredClone(EMPTY_ANALYSES) : parseAnalyses(raw.analyses),
    ducking: raw.version === 1 ? { ...DEFAULT_DUCKING_SETTINGS } : parseDucking(raw.ducking),
  };
}

/** ProjectFile を store へ復元できる状態スライスに変換する */
export function projectToStateSlice(file: ProjectFile): ProjectStateSlice {
  return {
    projectName: file.projectName,
    mediaItems: file.mediaItems.map(m => ({ ...m })),
    tracks: structuredClone(file.tracks),
    transitions: structuredClone(file.transitions),
    keyframes: structuredClone(file.keyframes),
    exportSettings: { ...file.exportSettings },
    analyses: structuredClone(file.analyses),
    ducking: { ...file.ducking },
    totalDuration: computeTotalDuration(file.tracks),
  };
}
