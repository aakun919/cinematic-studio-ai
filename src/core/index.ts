// Cinematic Studio AI — 編集コア (Package 8a-1)
//
// React・ブラウザ API 非依存の純粋モジュール群。GUI (store / components) と
// 将来の MCP サーバー (Package 8a-2) が共有する。ここへは window /
// document / AudioContext / IndexedDB に触れるコードを入れない
// (coreBoundary.test.ts が機械的に検査する)。
//
// 段階抽出 (8a-1): 型・ProjectFile・字幕・ダッキング・
// 台本整列・ビート・スナップ・補間・書き出し計画・解析取り込み・
// WAV 符号化・フレーム状態・音声計画・編集 reducer (editorCore)。
// 旧 utils/ パスは再輸出シムとして互換を保つ。

export * from './types.ts';
export * from './editorCore.ts';
export * from './projectFile.ts';
export * from './subtitles.ts';
export * from './subtitleStyle.ts';
export * from './ducking.ts';
export * from './scriptAlign.ts';
export * from './musicSync.ts';
export * from './beatDetect.ts';
export * from './snapTargets.ts';
export * from './interpolation.ts';
export * from './exportPlan.ts';
export * from './analysisImport.ts';
export * from './wavEncode.ts';
export * from './frameState.ts';
export * from './audioPlan.ts';
export * from './audioMixdownPlan.ts';
