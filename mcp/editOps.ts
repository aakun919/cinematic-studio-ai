// Package 8a-2 — 編集バッチ (edit_apply) と字幕操作
//
// 編集規則は src/core/editorCore.ts の reducer をそのまま使う。
// reducer は不正な操作を黙って無視するため、MCP 側で操作ごとに
// 事前検証し、適用後の効果も確認する。1件でも不正ならバッチ全体を
// 適用しない (作業用コピーを捨てる)。バッチ全体が undo 1ステップ。

import { randomUUID } from 'node:crypto';
import type {
  AnimatableProperty, Clip, EasingType, EditorState, SubtitleToken, Track, TransitionType,
} from '../src/core/types.ts';
import { editorReducer, takeSnapshot, type EditorAction } from '../src/core/editorCore.ts';
import { SUBTITLE_STYLE } from '../src/core/subtitleStyle.ts';
import { McpToolError, invalidArgument, notFound } from './errors.ts';

export type EditOp = Record<string, unknown> & { op: string };

const ANIMATABLE: AnimatableProperty[] = ['positionX', 'positionY', 'scale', 'rotation', 'opacity'];
const EASINGS: EasingType[] = ['linear', 'ease-in', 'ease-out', 'ease-in-out'];
const TRANSITION_TYPES: TransitionType[] = ['cross-dissolve', 'dip-to-black'];
const MIN_CLIP_LEN = 0.3;
const EPS = 0.11;

function findClip(state: EditorState, clipId: string): { track: Track; clip: Clip } | null {
  for (const track of state.tracks) {
    const clip = track.clips.find(c => c.id === clipId);
    if (clip) return { track, clip };
  }
  return null;
}

function requireClip(state: EditorState, clipId: unknown, opIndex: number): { track: Track; clip: Clip } {
  if (typeof clipId !== 'string' || clipId === '') {
    throw invalidArgument(`操作 ${opIndex}: clipId が必要です`, { opIndex });
  }
  const found = findClip(state, clipId);
  if (!found) throw notFound('クリップ', clipId);
  if (found.track.locked) {
    throw new McpToolError('TRACK_LOCKED', `トラックがロックされています: ${found.track.id}`, { opIndex, trackId: found.track.id });
  }
  return found;
}

function requireFinite(value: unknown, field: string, opIndex: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidArgument(`操作 ${opIndex}: ${field} は有限の数値が必要です`, { opIndex, field });
  }
  return value;
}

function clipCount(state: EditorState): number {
  return state.tracks.reduce((n, t) => n + t.clips.length, 0);
}

function allClipIds(state: EditorState): Set<string> {
  const ids = new Set<string>();
  for (const t of state.tracks) for (const c of t.clips) ids.add(c.id);
  return ids;
}

function rejected(opIndex: number, op: string, reason: string): McpToolError {
  return new McpToolError('OP_REJECTED', `操作 ${opIndex} (${op}) を適用できません: ${reason}`, { opIndex, op });
}

const CLIP_CHANGE_FIELDS: Record<string, 'number' | 'string' | 'textAlign'> = {
  x: 'number', y: 'number', scale: 'number', rotation: 'number',
  fadeIn: 'number', fadeOut: 'number',
  brightness: 'number', contrast: 'number', saturation: 'number', temperature: 'number',
  label: 'string', text: 'string', fontSize: 'number', fontFamily: 'string',
  textAlign: 'textAlign',
};

function validateClipChanges(raw: unknown, opIndex: number): Partial<Clip> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalidArgument(`操作 ${opIndex}: changes はオブジェクトが必要です`, { opIndex });
  }
  const changes: Partial<Clip> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const kind = CLIP_CHANGE_FIELDS[key];
    if (!kind) {
      throw invalidArgument(
        `操作 ${opIndex}: changes.${key} は変更できません (配置・尺は move / trim を使ってください)`,
        { opIndex, field: key },
      );
    }
    if (kind === 'number') {
      (changes as Record<string, unknown>)[key] = requireFinite(value, `changes.${key}`, opIndex);
    } else if (kind === 'string') {
      if (typeof value !== 'string') throw invalidArgument(`操作 ${opIndex}: changes.${key} は文字列が必要です`, { opIndex });
      (changes as Record<string, unknown>)[key] = value;
    } else {
      if (value !== 'left' && value !== 'center' && value !== 'right') {
        throw invalidArgument(`操作 ${opIndex}: changes.textAlign は left / center / right のいずれかです`, { opIndex });
      }
      changes.textAlign = value;
    }
  }
  if (Object.keys(changes).length === 0) {
    throw invalidArgument(`操作 ${opIndex}: changes が空です`, { opIndex });
  }
  return changes;
}

/** 1操作を検証して reducer アクションへ変換し、作業用状態へ適用する */
function applyOneOp(state: EditorState, op: EditOp, opIndex: number): EditorState {
  const dispatch = (action: EditorAction): EditorState => editorReducer(state, action);

  switch (op.op) {
    case 'add_clip': {
      const mediaId = op.mediaId;
      if (typeof mediaId !== 'string' || !state.mediaItems.some(m => m.id === mediaId)) {
        throw notFound('素材', String(mediaId));
      }
      let trackId: string | undefined;
      if (op.trackId !== undefined) {
        const track = state.tracks.find(t => t.id === op.trackId);
        if (!track) throw notFound('トラック', String(op.trackId));
        if (track.locked) throw new McpToolError('TRACK_LOCKED', `トラックがロックされています: ${track.id}`, { opIndex });
        trackId = track.id;
      }
      const startTime = op.startTime !== undefined ? requireFinite(op.startTime, 'startTime', opIndex) : undefined;
      if (startTime !== undefined && startTime < 0) throw invalidArgument(`操作 ${opIndex}: startTime は 0 以上です`, { opIndex });
      const before = clipCount(state);
      const next = dispatch({ type: 'ADD_CLIP_FROM_MEDIA', mediaId, trackId, startTime });
      if (clipCount(next) !== before + 1) throw rejected(opIndex, op.op, '配置先トラックが決められませんでした');
      return next;
    }
    case 'trim': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      const newStartTime = requireFinite(op.newStartTime, 'newStartTime', opIndex);
      const newDuration = requireFinite(op.newDuration, 'newDuration', opIndex);
      if (newStartTime < 0) throw invalidArgument(`操作 ${opIndex}: newStartTime は 0 以上です`, { opIndex });
      if (newDuration < MIN_CLIP_LEN) throw invalidArgument(`操作 ${opIndex}: newDuration は ${MIN_CLIP_LEN} 秒以上です`, { opIndex });
      let newMediaStart: number | undefined;
      if (op.newMediaStart !== undefined) {
        newMediaStart = requireFinite(op.newMediaStart, 'newMediaStart', opIndex);
        if (newMediaStart < 0) throw invalidArgument(`操作 ${opIndex}: newMediaStart は 0 以上です`, { opIndex });
      }
      const media = state.mediaItems.find(m => m.id === clip.mediaId);
      const effectiveMediaStart = newMediaStart ?? Math.max(0, clip.mediaStart + (newStartTime - clip.startTime));
      if (media && media.type !== 'photo' && effectiveMediaStart + newDuration > media.duration + EPS) {
        throw rejected(opIndex, op.op, `素材の尺 (${media.duration}秒) を超えるトリムです`);
      }
      const next = dispatch({ type: 'TRIM_CLIP', clipId: clip.id, newStartTime, newDuration, newMediaStart });
      const after = findClip(next, clip.id);
      if (!after || Math.abs(after.clip.duration - newDuration) > EPS) throw rejected(opIndex, op.op, 'トリムが反映されませんでした');
      return next;
    }
    case 'split': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      const splitTime = requireFinite(op.splitTime, 'splitTime', opIndex);
      if (splitTime <= clip.startTime + MIN_CLIP_LEN || splitTime >= clip.startTime + clip.duration - MIN_CLIP_LEN) {
        throw rejected(opIndex, op.op, `分割位置はクリップ内側 (${clip.startTime + MIN_CLIP_LEN}〜${clip.startTime + clip.duration - MIN_CLIP_LEN}秒) が必要です`);
      }
      const before = clipCount(state);
      const next = dispatch({ type: 'SPLIT_CLIP', clipId: clip.id, splitTime });
      if (clipCount(next) !== before + 1) throw rejected(opIndex, op.op, '分割が反映されませんでした');
      return next;
    }
    case 'move': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      const newStartTime = requireFinite(op.newStartTime, 'newStartTime', opIndex);
      if (newStartTime < 0) throw invalidArgument(`操作 ${opIndex}: newStartTime は 0 以上です`, { opIndex });
      return dispatch({ type: 'MOVE_CLIP', clipId: clip.id, newStartTime });
    }
    case 'remove': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      const next = dispatch({ type: 'DELETE_CLIP', clipId: clip.id });
      if (findClip(next, clip.id)) throw rejected(opIndex, op.op, '削除が反映されませんでした');
      return next;
    }
    case 'ripple_delete': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      const next = dispatch({ type: 'RIPPLE_DELETE_CLIP', clipId: clip.id });
      if (findClip(next, clip.id)) throw rejected(opIndex, op.op, '削除が反映されませんでした');
      return next;
    }
    case 'duplicate': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      const before = clipCount(state);
      const next = dispatch({ type: 'DUPLICATE_CLIP', clipId: clip.id });
      if (clipCount(next) !== before + 1) throw rejected(opIndex, op.op, '複製が反映されませんでした');
      return next;
    }
    case 'update_clip': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      const changes = validateClipChanges(op.changes, opIndex);
      return dispatch({ type: 'COMMIT_CLIP_CHANGE', clipId: clip.id, changes });
    }
    case 'add_transition': {
      const track = state.tracks.find(t => t.id === op.trackId);
      if (!track) throw notFound('トラック', String(op.trackId));
      if (track.locked) throw new McpToolError('TRACK_LOCKED', `トラックがロックされています: ${track.id}`, { opIndex });
      const fromClip = track.clips.find(c => c.id === op.fromClipId);
      const toClip = track.clips.find(c => c.id === op.toClipId);
      if (!fromClip) throw notFound('クリップ', String(op.fromClipId));
      if (!toClip) throw notFound('クリップ', String(op.toClipId));
      if (!TRANSITION_TYPES.includes(op.transitionType as TransitionType)) {
        throw invalidArgument(`操作 ${opIndex}: transitionType は ${TRANSITION_TYPES.join(' / ')} のいずれかです`, { opIndex });
      }
      const gap = Math.abs(toClip.startTime - (fromClip.startTime + fromClip.duration));
      if (gap > 0.2) {
        throw rejected(opIndex, op.op, 'トランジションは隣り合うクリップ同士にだけ付けられます');
      }
      const duplicate = state.transitions.some(t => t.trackId === track.id
        && ((t.fromClipId === fromClip.id && t.toClipId === toClip.id)
          || (t.fromClipId === toClip.id && t.toClipId === fromClip.id)));
      if (duplicate) throw rejected(opIndex, op.op, '同じ境界に既にトランジションがあります');
      const duration = op.duration !== undefined ? requireFinite(op.duration, 'duration', opIndex) : undefined;
      const before = state.transitions.length;
      const next = dispatch({
        type: 'ADD_TRANSITION', trackId: track.id, fromClipId: fromClip.id,
        toClipId: toClip.id, transitionType: op.transitionType as TransitionType, duration,
      });
      if (next.transitions.length !== before + 1) throw rejected(opIndex, op.op, '追加が反映されませんでした');
      return next;
    }
    case 'update_transition': {
      const trans = state.transitions.find(t => t.id === op.id);
      if (!trans) throw notFound('トランジション', String(op.id));
      if (typeof op.changes !== 'object' || op.changes === null) {
        throw invalidArgument(`操作 ${opIndex}: changes はオブジェクトが必要です`, { opIndex });
      }
      const raw = op.changes as Record<string, unknown>;
      const changes: { type?: TransitionType; duration?: number; enabled?: boolean } = {};
      if (raw.type !== undefined) {
        if (!TRANSITION_TYPES.includes(raw.type as TransitionType)) {
          throw invalidArgument(`操作 ${opIndex}: changes.type は ${TRANSITION_TYPES.join(' / ')} のいずれかです`, { opIndex });
        }
        changes.type = raw.type as TransitionType;
      }
      if (raw.duration !== undefined) {
        const d = requireFinite(raw.duration, 'changes.duration', opIndex);
        if (d < 0.2) throw invalidArgument(`操作 ${opIndex}: changes.duration は 0.2 秒以上です`, { opIndex });
        changes.duration = d;
      }
      if (raw.enabled !== undefined) {
        if (typeof raw.enabled !== 'boolean') throw invalidArgument(`操作 ${opIndex}: changes.enabled は真偽値が必要です`, { opIndex });
        changes.enabled = raw.enabled;
      }
      if (Object.keys(changes).length === 0) throw invalidArgument(`操作 ${opIndex}: changes が空です`, { opIndex });
      return dispatch({ type: 'COMMIT_TRANSITION', id: trans.id, changes });
    }
    case 'delete_transition': {
      const trans = state.transitions.find(t => t.id === op.id);
      if (!trans) throw notFound('トランジション', String(op.id));
      const next = dispatch({ type: 'DELETE_TRANSITION', id: trans.id });
      if (next.transitions.some(t => t.id === trans.id)) throw rejected(opIndex, op.op, '削除が反映されませんでした');
      return next;
    }
    case 'set_keyframe': {
      const { clip } = requireClip(state, op.clipId, opIndex);
      if (!ANIMATABLE.includes(op.property as AnimatableProperty)) {
        throw invalidArgument(`操作 ${opIndex}: property は ${ANIMATABLE.join(' / ')} のいずれかです`, { opIndex });
      }
      const time = requireFinite(op.time, 'time', opIndex);
      if (time < 0 || time > clip.duration + EPS) {
        throw rejected(opIndex, op.op, `キーフレーム時刻はクリップ内 (0〜${clip.duration}秒) が必要です`);
      }
      const value = requireFinite(op.value, 'value', opIndex);
      let easing: EasingType | undefined;
      if (op.easing !== undefined) {
        if (!EASINGS.includes(op.easing as EasingType)) {
          throw invalidArgument(`操作 ${opIndex}: easing は ${EASINGS.join(' / ')} のいずれかです`, { opIndex });
        }
        easing = op.easing as EasingType;
      }
      return dispatch({
        type: 'ADD_OR_UPDATE_KEYFRAME', clipId: clip.id,
        property: op.property as AnimatableProperty, time, value, easing,
      });
    }
    case 'delete_keyframe': {
      const kf = state.keyframes.find(k => k.id === op.keyframeId);
      if (!kf) throw notFound('キーフレーム', String(op.keyframeId));
      const next = dispatch({ type: 'DELETE_KEYFRAME', keyframeId: kf.id });
      if (next.keyframes.some(k => k.id === kf.id)) throw rejected(opIndex, op.op, '削除が反映されませんでした');
      return next;
    }
    default:
      throw invalidArgument(`操作 ${opIndex}: 未対応の op です: ${op.op}`, { opIndex, op: op.op });
  }
}

export interface BatchResult {
  state: EditorState;
  applied: number;
  createdClipIds: string[];
  createdTransitionIds: string[];
  createdKeyframeIds: string[];
  removedClipIds: string[];
}

/** 編集バッチを原子的に適用する (失敗時は例外、元の状態は不変) */
export function applyEditBatch(state: EditorState, rawOps: unknown): BatchResult {
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    throw invalidArgument('operations は1件以上の配列が必要です');
  }
  const ops = rawOps.map((raw, i) => {
    if (typeof raw !== 'object' || raw === null || typeof (raw as { op?: unknown }).op !== 'string') {
      throw invalidArgument(`操作 ${i}: op フィールドを持つオブジェクトが必要です`, { opIndex: i });
    }
    return raw as EditOp;
  });

  const beforeClips = allClipIds(state);
  const beforeTrans = new Set(state.transitions.map(t => t.id));
  const beforeKfs = new Set(state.keyframes.map(k => k.id));

  let working = state;
  ops.forEach((op, i) => {
    working = applyOneOp(working, op, i);
  });

  // バッチ全体を undo 1ステップにする (reducer の操作ごとの履歴を畳む)
  const past = [...state.past, takeSnapshot(state)].slice(-50);
  working = { ...working, past, future: [] };

  const afterClips = allClipIds(working);
  return {
    state: working,
    applied: ops.length,
    createdClipIds: [...afterClips].filter(id => !beforeClips.has(id)),
    createdTransitionIds: working.transitions.map(t => t.id).filter(id => !beforeTrans.has(id)),
    createdKeyframeIds: working.keyframes.map(k => k.id).filter(id => !beforeKfs.has(id)),
    removedClipIds: [...beforeClips].filter(id => !afterClips.has(id)),
  };
}

// ─── 字幕 ─────────────────────────────────────────────────────

export interface CaptionCueInput {
  start: number;
  end: number;
  text: string;
  words?: SubtitleToken[];
}

export interface CaptionsAddResult {
  state: EditorState;
  clipIds: string[];
  sourceId: string;
  trackId: string;
}

function withSingleHistory(before: EditorState, after: EditorState): EditorState {
  return { ...after, past: [...before.past, takeSnapshot(before)].slice(-50), future: [] };
}

/** タイムライン秒の cue 列を字幕クリップとして追加する (undo 1ステップ) */
export function addCaptions(
  state: EditorState,
  rawCues: unknown,
  opts: { trackId?: string; sourceId?: string } = {},
): CaptionsAddResult {
  if (!Array.isArray(rawCues) || rawCues.length === 0) {
    throw invalidArgument('cues は1件以上の配列が必要です');
  }
  const cues: CaptionCueInput[] = rawCues.map((raw, i) => {
    if (typeof raw !== 'object' || raw === null) throw invalidArgument(`cue ${i}: オブジェクトが必要です`, { cueIndex: i });
    const cue = raw as Record<string, unknown>;
    const start = requireFinite(cue.start, 'start', i);
    const end = requireFinite(cue.end, 'end', i);
    if (start < 0) throw invalidArgument(`cue ${i}: start は 0 以上です`, { cueIndex: i });
    if (end <= start) throw invalidArgument(`cue ${i}: end は start より後が必要です`, { cueIndex: i });
    if (typeof cue.text !== 'string' || cue.text.trim() === '') {
      throw invalidArgument(`cue ${i}: text は空でない文字列が必要です`, { cueIndex: i });
    }
    let words: SubtitleToken[] | undefined;
    if (cue.words !== undefined) {
      if (!Array.isArray(cue.words)) throw invalidArgument(`cue ${i}: words は配列が必要です`, { cueIndex: i });
      words = cue.words.map((w, j) => {
        if (typeof w !== 'object' || w === null) throw invalidArgument(`cue ${i} words ${j}: オブジェクトが必要です`);
        const token = w as Record<string, unknown>;
        const ws = requireFinite(token.start, 'words.start', i);
        const we = requireFinite(token.end, 'words.end', i);
        if (typeof token.text !== 'string' || we <= ws) {
          throw invalidArgument(`cue ${i} words ${j}: text と start < end が必要です`);
        }
        // words はタイムライン秒で受け、クリップ内相対秒へ変換する
        return { text: token.text, start: Math.max(0, ws - start), end: Math.min(end - start, we - start) };
      }).filter(w => w.end > w.start);
    }
    return { start, end, text: cue.text, words };
  });

  let track: Track | undefined;
  if (opts.trackId) {
    track = state.tracks.find(t => t.id === opts.trackId);
    if (!track) throw notFound('トラック', opts.trackId);
    if (track.type !== 'text') throw invalidArgument(`字幕の配置先は text トラックが必要です: ${track.id}`);
  } else {
    track = state.tracks.find(t => t.type === 'text');
  }
  if (track?.locked) {
    throw new McpToolError('TRACK_LOCKED', `トラックがロックされています: ${track.id}`, { trackId: track.id });
  }

  const sourceId = opts.sourceId ?? `mcp-captions-${randomUUID()}`;
  const trackId = track?.id ?? `track-text-${Date.now()}`;
  const newClips: Clip[] = cues.map(cue => ({
    id: `sub-${randomUUID()}`,
    mediaId: '',
    trackId,
    startTime: cue.start,
    duration: Math.round((cue.end - cue.start) * 1000) / 1000,
    mediaStart: 0,
    label: `字幕: ${cue.text.slice(0, 16)}`,
    x: 0,
    y: SUBTITLE_STYLE.defaultY,
    scale: 1,
    rotation: 0,
    fadeIn: 0,
    fadeOut: 0,
    brightness: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    text: cue.text,
    fontSize: SUBTITLE_STYLE.defaultFontSize,
    fontFamily: 'system-ui',
    textAlign: 'center',
    subtitleWords: cue.words ?? [],
    subtitleCueId: `cue-${randomUUID()}`,
    subtitleSourceId: sourceId,
  }));

  let tracks: Track[];
  if (track) {
    tracks = state.tracks.map(t => t.id === trackId
      ? { ...t, clips: [...t.clips, ...newClips].sort((a, b) => a.startTime - b.startTime) }
      : t);
  } else {
    tracks = [...state.tracks, {
      id: trackId, type: 'text', label: 'Subtitles', muted: false, locked: false, clips: newClips,
    }];
  }
  const next = withSingleHistory(state, {
    ...state, tracks,
    totalDuration: Math.max(state.totalDuration, ...newClips.map(c => c.startTime + c.duration)),
    saveStatus: 'unsaved',
  });
  return { state: next, clipIds: newClips.map(c => c.id), sourceId, trackId };
}

export interface CaptionsUpdateTarget {
  clipIds?: string[];
  sourceId?: string;
  trackId?: string;
}

export interface CaptionsUpdateChanges {
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  textAlign?: 'left' | 'center' | 'right';
  x?: number;
  y?: number;
  scale?: number;
  shiftSec?: number;
}

function isSubtitleClip(clip: Clip): boolean {
  return clip.subtitleCueId !== undefined
    || clip.subtitleSourceId !== undefined
    || (clip.subtitleWords !== undefined && clip.subtitleWords.length > 0)
    || clip.text !== undefined;
}

/** 字幕クリップ群へスタイル変更・一律シフトを適用する (レーン一括、undo 1ステップ) */
export function updateCaptions(
  state: EditorState,
  target: CaptionsUpdateTarget,
  changes: CaptionsUpdateChanges,
): { state: EditorState; updatedClipIds: string[] } {
  const targetIds = new Set<string>();
  if (target.clipIds && target.clipIds.length > 0) {
    for (const id of target.clipIds) {
      if (!findClip(state, id)) throw notFound('クリップ', id);
      targetIds.add(id);
    }
  } else if (target.sourceId) {
    for (const t of state.tracks) {
      for (const c of t.clips) if (c.subtitleSourceId === target.sourceId) targetIds.add(c.id);
    }
    if (targetIds.size === 0) throw notFound('字幕グループ (sourceId)', target.sourceId);
  } else if (target.trackId) {
    const track = state.tracks.find(t => t.id === target.trackId);
    if (!track) throw notFound('トラック', target.trackId);
    for (const c of track.clips) if (isSubtitleClip(c)) targetIds.add(c.id);
    if (targetIds.size === 0) throw invalidArgument(`トラックに字幕クリップがありません: ${track.id}`);
  } else {
    throw invalidArgument('対象指定 (clipIds / sourceId / trackId のいずれか) が必要です');
  }

  for (const track of state.tracks) {
    if (track.locked && track.clips.some(c => targetIds.has(c.id))) {
      throw new McpToolError('TRACK_LOCKED', `トラックがロックされています: ${track.id}`, { trackId: track.id });
    }
  }

  if (changes.text !== undefined && targetIds.size !== 1) {
    throw invalidArgument('text の変更は単一クリップ指定のときだけ使えます');
  }
  if (changes.shiftSec !== undefined && !target.sourceId && targetIds.size !== 1) {
    throw invalidArgument('shiftSec は sourceId 指定か単一クリップ指定のときだけ使えます');
  }
  const styleChanges: Partial<Clip> = {};
  if (changes.text !== undefined) styleChanges.text = changes.text;
  if (changes.fontSize !== undefined) styleChanges.fontSize = requireFinite(changes.fontSize, 'fontSize', 0);
  if (changes.fontFamily !== undefined) styleChanges.fontFamily = changes.fontFamily;
  if (changes.textAlign !== undefined) {
    if (!['left', 'center', 'right'].includes(changes.textAlign)) {
      throw invalidArgument('textAlign は left / center / right のいずれかです');
    }
    styleChanges.textAlign = changes.textAlign;
  }
  if (changes.x !== undefined) styleChanges.x = requireFinite(changes.x, 'x', 0);
  if (changes.y !== undefined) styleChanges.y = requireFinite(changes.y, 'y', 0);
  if (changes.scale !== undefined) styleChanges.scale = requireFinite(changes.scale, 'scale', 0);
  if (Object.keys(styleChanges).length === 0 && changes.shiftSec === undefined) {
    throw invalidArgument('changes が空です');
  }

  let working = state;
  for (const id of targetIds) {
    if (Object.keys(styleChanges).length > 0) {
      working = editorReducer(working, { type: 'COMMIT_CLIP_CHANGE', clipId: id, changes: styleChanges });
    }
  }
  if (changes.shiftSec !== undefined) {
    const delta = requireFinite(changes.shiftSec, 'shiftSec', 0);
    const singleId = targetIds.size === 1 ? [...targetIds][0] : undefined;
    working = editorReducer(working, {
      type: 'SHIFT_SUBTITLE_CLIPS',
      sourceId: target.sourceId,
      clipId: target.sourceId ? undefined : singleId,
      deltaSec: delta,
    });
  }
  return { state: withSingleHistory(state, working), updatedClipIds: [...targetIds] };
}
