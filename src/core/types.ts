// Cinematic Studio AI — 共通型定義

export type MediaType = 'video' | 'photo' | 'audio';
export type AspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '21:9';
export type PreviewQuality = 'full' | 'half' | 'quarter';
export type TrackType = 'video' | 'text' | 'audio';
export type SaveStatus = 'saved' | 'unsaved' | 'saving';
export type AIStatus = 'idle' | 'analyzing' | 'suggesting' | 'done';
export type SortBy = 'name' | 'date' | 'duration';
export type TransitionType = 'cross-dissolve' | 'dip-to-black';
export type AnimatableProperty = 'positionX' | 'positionY' | 'scale' | 'rotation' | 'opacity';
export type EasingType = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';

export type ExportFormat = 'prores' | 'h264' | 'hevc';
export type ExportResolution = '4k' | '1080p' | '720p';
export type ExportFramerate = '24' | '30' | '60';

export interface MediaItem {
  id: string;
  name: string;
  type: MediaType;
  duration: number; // 秒
  thumbnail: string; // CSS gradient 文字列 または DataURL / ObjectURL
  tags: string[];
  addedAt: number; // timestamp
  // 実メディア管理用の拡張メタデータ (Task 09)
  fileSize?: number; // バイト数
  mimeType?: string;
  width?: number; // px
  height?: number; // px
  frameRate?: number; // fps (動画)
  aspectRatio?: string; // 例: "16:9"
  url?: string; // プレビュー用 ObjectURL
  isLocalFile?: boolean; // 実ローカルファイルかどうか
  sourcePath?: string; // Package 8: フォルダ形式プロジェクトでの media/ からの相対パス (任意、欠落時は従来動作)
  loadStatus?: 'loading' | 'ready' | 'error';
  errorMessage?: string;
}

export interface Clip {
  id: string;
  mediaId: string;
  trackId: string;
  startTime: number; // タイムライン上の絶対秒数
  duration: number;
  mediaStart: number;
  label: string;
  // Transform
  x: number; // % (-50 ~ 50)
  y: number;
  scale: number; // 倍率 (0.1 ~ 3.0)
  rotation: number; // 度 (-180 ~ 180)
  // Timing
  fadeIn: number; // 秒
  fadeOut: number;
  // Color
  brightness: number; // -100 ~ 100
  contrast: number;
  saturation: number;
  temperature: number;
  // Text (text track のみ)
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  textAlign?: 'left' | 'center' | 'right';
  // Subtitles (Package 5: 字幕生成で作られたクリップ)
  /** クリップ内相対秒のトークン列。ある場合カラオケ字幕として描画する */
  subtitleWords?: SubtitleToken[];
  /** 生成元 cue の id。再生成時に古い生成クリップを取り除くための印 */
  subtitleCueId?: string;
  /** 生成元 TranscriptAnalysis の id (Package 7a: 一括シフト・再生成の対象特定) */
  subtitleSourceId?: string;
}

// ── 音声解析 (Package 5: 音ハメ・字幕) ──────────────────────
// 解析結果は素材内秒 (media time) で保持し、クリップ配置
// (startTime / mediaStart) でタイムライン秒へ写像する。

export interface BeatAnalysis {
  id: string;
  mediaId: string;
  /** 検出エンジン名 (例: 'librosa.beat_track') */
  engine: string;
  tempoBpm: number;
  /** 素材内秒。厳密に増加する */
  beatTimes: number[];
  onsetTimes?: number[];
  createdAt: number;
}

/** 字幕トークン (単語または文字。日本語アラインメントは文字単位) */
export interface SubtitleToken {
  text: string;
  start: number; // 秒 (素材内秒、またはクリップ内相対秒)
  end: number;
}

export interface SubtitleCue {
  id: string;
  start: number; // 素材内秒
  end: number;
  text: string;
  /** 空配列の場合はカラオケ強調なし (SRT 取込など) */
  words: SubtitleToken[];
}

export interface TranscriptAnalysis {
  id: string;
  mediaId: string;
  engine: string;
  language: string;
  cues: SubtitleCue[];
  createdAt: number;
}

export interface ProjectAnalyses {
  beats: BeatAnalysis[];
  transcripts: TranscriptAnalysis[];
}

/** 発話中ダッキング設定 (Package 7a) */
export interface DuckingSettings {
  enabled: boolean;
  /** 発話中の減衰量 (dB、-24〜0)。0 は減衰なし */
  amountDb: number;
}

export interface Track {
  id: string;
  type: TrackType;
  label: string;
  muted: boolean;
  locked: boolean;
  clips: Clip[];
}

export interface SelectedGap {
  trackId: string;
  startTime: number;
  duration: number;
}

export interface Transition {
  id: string;
  type: TransitionType;
  trackId: string;
  fromClipId: string;
  toClipId: string;
  startTime: number; // タイムライン上の開始秒数 (boundaryTime - duration / 2)
  duration: number;  // 秒 (初期値1.0s, 最小0.2s)
  enabled: boolean;
}

export interface Keyframe {
  id: string;
  clipId: string;
  property: AnimatableProperty;
  time: number; // クリップ開始位置からの相対秒数 (0 <= time <= clip.duration)
  value: number;
  easing: EasingType;
}

/** AI 提案の構造化ペイロード (Package 6: 音ハメ分割) */
export type AISuggestionPayload = {
  kind: 'split_at_beats';
  clipId: string;
  /** 分割するタイムライン秒 (昇順) */
  times: number[];
  tempoBpm: number;
  beatCount: number;
};

export interface AISuggestion {
  id: string;
  type: 'trim' | 'transition' | 'music_sync' | 'color_grade';
  description: string;
  clipId?: string;
  accepted: boolean | null; // null = 未決定
  payload?: AISuggestionPayload;
}

export interface HistoryEntry {
  tracks: Track[];
  transitions: Transition[];
  keyframes: Keyframe[];
  selectedClipIds: string[];
  selectedClipId: string | null;
  selectedTransitionId: string | null;
  selectedKeyframeId: string | null;
}

export interface ExportSettings {
  format: ExportFormat;
  resolution: ExportResolution;
  framerate: ExportFramerate;
}

export interface EditorState {
  // Project
  projectName: string;
  saveStatus: SaveStatus;
  // 起動時のプロジェクト復元が完了したかどうか (Task 14)。
  // false の間は自動保存を行わない (復元前の初期状態で保存済みデータを上書きしないため)
  projectRestored: boolean;
  // Media library
  mediaItems: MediaItem[];
  activeMediaTab: MediaType;
  mediaSearch: string;
  mediaSortBy: SortBy;
  // Playback
  isPlaying: boolean;
  currentTime: number;
  totalDuration: number;
  aspectRatio: AspectRatio;
  previewQuality: PreviewQuality;
  showSafeAreas: boolean;
  // Timeline
  tracks: Track[];
  transitions: Transition[];
  keyframes: Keyframe[];
  selectedClipId: string | null; // 単一選択・アクティブクリップ
  selectedClipIds: string[]; // 複数選択された全クリップID
  selectedTransitionId: string | null; // 選択されたトランジションID
  selectedKeyframeId: string | null; // 選択されたキーフレームID
  selectedTrackId: string | null;
  selectedGap: SelectedGap | null; // 選択されたギャップ
  timelineZoom: number; // px / 秒
  timelineScrollLeft: number;
  snapEnabled: boolean; // スナップ吸着の有効/無効
  beatSnapEnabled: boolean; // ビート時刻への吸着の有効/無効 (Package 5)
  analyses: ProjectAnalyses; // 音声解析結果 (Package 5)
  ducking: DuckingSettings; // 発話中ダッキング (Package 7a)
  // Undo / Redo
  past: HistoryEntry[];
  future: HistoryEntry[];
  // AI
  aiStatus: AIStatus;
  aiSuggestions: AISuggestion[];
  // Export
  showExportModal: boolean;
  exportSettings: ExportSettings;
}
