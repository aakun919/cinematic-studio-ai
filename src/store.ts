// Cinematic Studio AI — 状態管理 (useReducer + Context + Hook)
//
// 編集規則 (reducer・アクション型・履歴) は Package 8a-1 後半で
// src/core/editorCore.ts へ抽出済み。ここは React への接続と
// モックデータ入りの初期状態だけを持つ。既存 import 互換のため
// editorReducer / EditorAction は再輸出する。

import { createContext, useContext, useReducer, useMemo, createElement } from 'react';
import type { Dispatch, ReactNode } from 'react';
import type { EditorState } from './types.ts';
import { mockMediaItems, mockTracks, mockTransitions, mockKeyframes } from './mockData.ts';
import { createEditorState, editorReducer } from './core/editorCore.ts';
import type { EditorAction } from './core/editorCore.ts';

export { editorReducer };
export type { EditorAction };

// ─── 初期状態 ─────────────────────────────────────────────────

export const initialState: EditorState = createEditorState({
  projectName: 'Summer Memories 2024',
  mediaItems: mockMediaItems,
  tracks: mockTracks,
  transitions: mockTransitions,
  keyframes: mockKeyframes,
});

// ─── Context ──────────────────────────────────────────────────

interface EditorContextValue {
  state: EditorState;
  dispatch: Dispatch<EditorAction>;
}

const EditorContext = createContext<EditorContextValue | null>(null);

export function EditorProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(editorReducer, initialState);
  const value = useMemo(() => ({ state, dispatch }), [state]);
  return createElement(EditorContext.Provider, { value }, children);
}

export function useEditorStore(): EditorContextValue {
  const ctx = useContext(EditorContext);
  if (!ctx) throw new Error('useEditorStore must be inside EditorProvider');
  return ctx;
}
