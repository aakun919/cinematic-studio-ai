// MediaLibrary — メディアライブラリパネル (実ファイル読込・ドラッグ＆ドロップ・一覧/グリッド切替・タイムライン配置)

import React, { useMemo, useState, useRef, useEffect } from 'react';
import { useEditorStore } from '../store.ts';
import type { MediaItem, MediaType, SortBy } from '../types.ts';
import { processMediaFile, revokeMediaUrl } from '../utils/mediaManager.ts';
import { mediaStorage } from '../utils/mediaStorage.ts';
import { beatAnalysisFromDetection, parseBeatsJson, parseSrt, parseTranscriptJson } from '../utils/analysisImport.ts';
import { audioEngine } from '../utils/audioEngine.ts';
import { detectBeats } from '../utils/beatDetect.ts';
import { generateMusicSyncSuggestions } from '../utils/musicSync.ts';
import { alignScriptToAnalysis } from '../utils/scriptAlign.ts';
import {
  TauriWhisperCppEngine,
  cancelModelDownload,
  deleteTranscriptionModel,
  downloadPercent,
  downloadTranscriptionModel,
  formatBytes,
  getSelectedModelId,
  getTranscriptionEngine,
  isTauriRuntime,
  listTranscriptionModels,
  listenTauriEvent,
  setSelectedModelId,
  type TranscriptionModelInfo,
} from '../utils/transcription.ts';
import { encodeWav16kMono } from '../utils/wavEncode.ts';
import type { TranscriptAnalysis } from '../types.ts';

// ── ユーティリティ ────────────────────────────────────────────

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatFileSize(bytes?: number): string {
  if (!bytes) return '';
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ── SVG Icons ────────────────────────────────────────────────

function IconVideo() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/>
    </svg>
  );
}

function IconPhoto() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
      <circle cx="8.5" cy="8.5" r="1.5"/>
      <polyline points="21 15 16 10 5 21"/>
    </svg>
  );
}

function IconAudio() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>
    </svg>
  );
}

function IconSearch() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
    </svg>
  );
}

function IconPlus() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
      <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
    </svg>
  );
}

function IconTrash() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
    </svg>
  );
}

function IconGrid() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/>
      <rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>
    </svg>
  );
}

function IconList() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
      <line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>
    </svg>
  );
}

// ── Media Card (Grid View) ───────────────────────────────────

interface MediaCardProps {
  item: MediaItem;
  selected: boolean;
  onSelect: (id: string) => void;
  onAddToTimeline: (id: string) => void;
  onRemove: (id: string) => void;
}

function MediaCard({ item, selected, onSelect, onAddToTimeline, onRemove }: MediaCardProps) {
  const [hovered, setHovered] = useState(false);

  const audioBarHeights = useMemo(() => {
    if (item.type !== 'audio') return [];
    return Array.from({ length: 20 }, (_, i) => {
      const base = Math.sin(i * 0.8) * 0.5 + 0.5;
      return Math.round(15 + base * 55);
    });
  }, [item.type]);

  const isDataUrlOrHttp = item.thumbnail.startsWith('data:') || item.thumbnail.startsWith('blob:') || item.thumbnail.startsWith('http');

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData('application/json', JSON.stringify({ mediaId: item.id, type: item.type }));
    e.dataTransfer.effectAllowed = 'copy';
  };

  return (
    <div
      className={`media-card${selected ? ' selected' : ''}`}
      onClick={() => onSelect(item.id)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      role="button"
      tabIndex={0}
      aria-selected={selected}
      draggable
      onDragStart={handleDragStart}
      onKeyDown={e => e.key === 'Enter' && onSelect(item.id)}
    >
      {/* Thumbnail */}
      <div
        className="media-thumb"
        style={{
          background: isDataUrlOrHttp ? '#0b0b10' : item.thumbnail,
          backgroundImage: isDataUrlOrHttp ? `url("${item.thumbnail}")` : undefined,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
        }}
      >
        {/* Audio: waveform */}
        {item.type === 'audio' && (
          <div className="audio-waveform" style={{ color: '#22c55e' }}>
            {audioBarHeights.map((h, i) => (
              <div key={i} className="audio-bar" style={{ height: `${h}%` }} />
            ))}
          </div>
        )}

        {/* Type icon */}
        <div className="media-type-icon">
          {item.type === 'video' && <IconVideo />}
          {item.type === 'photo' && <IconPhoto />}
          {item.type === 'audio' && <IconAudio />}
        </div>

        {/* Duration badge */}
        <div className="media-duration-badge">
          {formatDuration(item.duration)}
        </div>

        {/* Hover overlay actions */}
        {hovered && (
          <div className="media-thumb-overlay" style={{ background: 'rgba(0,0,0,0.65)', display: 'flex', gap: 6, justifyContent: 'center', alignItems: 'center' }}>
            <button
              className="media-overlay-btn"
              title="Add to timeline"
              onClick={(e) => {
                e.stopPropagation();
                onAddToTimeline(item.id);
              }}
              style={{
                background: 'var(--accent)',
                color: '#fff',
                border: 'none',
                borderRadius: '4px',
                padding: '4px 8px',
                fontSize: '11px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <IconPlus /> Add
            </button>
            {item.isLocalFile && (
              <button
                className="media-overlay-btn"
                title="Remove media"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(item.id);
                }}
                style={{
                  background: 'rgba(239, 68, 68, 0.8)',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '4px 6px',
                  cursor: 'pointer',
                }}
              >
                <IconTrash />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Info */}
      <div className="media-card-info">
        <div className="media-card-name" title={item.name}>{item.name}</div>
        <div className="media-card-meta">
          {item.width && item.height ? `${item.width}x${item.height} · ` : ''}
          {item.fileSize ? `${formatFileSize(item.fileSize)} · ` : ''}
          {formatDuration(item.duration)}
        </div>
      </div>
    </div>
  );
}

// ── Media List Row (List View) ────────────────────────────────

interface MediaListRowProps {
  item: MediaItem;
  selected: boolean;
  onSelect: (id: string) => void;
  onAddToTimeline: (id: string) => void;
  onRemove: (id: string) => void;
}

function MediaListRow({ item, selected, onSelect, onAddToTimeline, onRemove }: MediaListRowProps) {
  const isDataUrlOrHttp = item.thumbnail.startsWith('data:') || item.thumbnail.startsWith('blob:') || item.thumbnail.startsWith('http');

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData('application/json', JSON.stringify({ mediaId: item.id, type: item.type }));
    e.dataTransfer.effectAllowed = 'copy';
  };

  return (
    <div
      className={`media-list-row${selected ? ' selected' : ''}`}
      onClick={() => onSelect(item.id)}
      draggable
      onDragStart={handleDragStart}
    >
      <div
        className="media-list-thumb"
        style={{
          background: isDataUrlOrHttp ? '#0b0b10' : item.thumbnail,
          backgroundImage: isDataUrlOrHttp ? `url("${item.thumbnail}")` : undefined,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
        }}
      />
      <div className="media-list-details">
        <div className="media-list-name" title={item.name}>{item.name}</div>
        <div className="media-list-meta">
          <span className="media-meta-badge">{item.type.toUpperCase()}</span>
          <span>{formatDuration(item.duration)}</span>
          {item.width && item.height && <span>{item.width}×{item.height}</span>}
          {item.fileSize && <span>{formatFileSize(item.fileSize)}</span>}
        </div>
      </div>
      <div className="media-list-actions">
        <button
          className="media-row-action-btn"
          title="Add to timeline"
          onClick={(e) => {
            e.stopPropagation();
            onAddToTimeline(item.id);
          }}
        >
          <IconPlus />
        </button>
        {item.isLocalFile && (
          <button
            className="media-row-action-btn delete"
            title="Remove media"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(item.id);
            }}
          >
            <IconTrash />
          </button>
        )}
      </div>
    </div>
  );
}

// ── Media Library ─────────────────────────────────────────────

const TABS: { key: MediaType; label: string; icon: React.ReactNode }[] = [
  { key: 'video', label: 'Video', icon: <IconVideo /> },
  { key: 'photo', label: 'Photo', icon: <IconPhoto /> },
  { key: 'audio', label: 'Audio', icon: <IconAudio /> },
];

const SORT_OPTIONS: { value: SortBy; label: string }[] = [
  { value: 'date', label: 'Date Added' },
  { value: 'name', label: 'Name (A-Z)' },
  { value: 'duration', label: 'Duration' },
];

export function MediaLibrary() {
  const { state, dispatch } = useEditorStore();
  const { mediaItems, activeMediaTab, mediaSearch, mediaSortBy, analyses, tracks, ducking } = state;

  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [detectingMediaId, setDetectingMediaId] = useState<string | null>(null);
  const [transcribingMediaId, setTranscribingMediaId] = useState<string | null>(null);
  const [transcribeProgress, setTranscribeProgress] = useState<number | null>(null);
  // 文字起こしモデル管理 (Package 7b, Tauri 版のみ)
  const tauriAvailable = isTauriRuntime();
  const [models, setModels] = useState<TranscriptionModelInfo[]>([]);
  const [selectedModelId, setSelectedModelIdState] = useState<string>(() => getSelectedModelId());
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [modelProgress, setModelProgress] = useState<Record<string, { downloaded: number; total: number }>>({});
  const [modelHighlight, setModelHighlight] = useState(false);
  const modelSectionRef = useRef<HTMLDivElement>(null);
  // DTW 補正 (Package 7a): DTW 時刻が約75ms早い実測への初期補正。既定ON
  const [dtwShiftEnabled, setDtwShiftEnabled] = useState(true);
  const [scriptForId, setScriptForId] = useState<string | null>(null);
  const [scriptText, setScriptText] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [importStatus, setImportStatus] = useState<{ message: string; type: 'info' | 'error' | 'success' } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const analysisJsonInputRef = useRef<HTMLInputElement>(null);
  const srtInputRef = useRef<HTMLInputElement>(null);

  // ── 音声解析の取込 (Package 5) ──────────────────────────────
  // 対象素材: 選択中の音声/動画、なければ最初の音声素材
  const analysisTargetMedia = useMemo(() => {
    const selected = mediaItems.find(m => m.id === selectedMediaId);
    if (selected && (selected.type === 'audio' || selected.type === 'video')) return selected;
    return mediaItems.find(m => m.type === 'audio') ?? null;
  }, [mediaItems, selectedMediaId]);

  const showAnalysisStatus = (message: string, type: 'info' | 'error' | 'success') => {
    setImportStatus({ message, type });
    setTimeout(() => setImportStatus(null), 4500);
  };

  const handleAnalysisJson = async (file: File) => {
    const target = analysisTargetMedia;
    if (!target) {
      showAnalysisStatus('解析の対象になる音声素材がありません。先に音声ファイルを取り込んでください。', 'error');
      return;
    }
    try {
      const raw: unknown = JSON.parse(await file.text());
      const isBeats = typeof raw === 'object' && raw !== null && Array.isArray((raw as { beat_times?: unknown }).beat_times);
      if (isBeats) {
        const analysis = parseBeatsJson(raw, target.id);
        if (!analysis) throw new Error('ビート列を読み取れませんでした');
        dispatch({ type: 'IMPORT_BEAT_ANALYSIS', analysis });
        showAnalysisStatus(`ビート解析を取り込みました（${analysis.beatTimes.length}拍 / ${analysis.tempoBpm.toFixed(1)} BPM）`, 'success');
      } else {
        const analysis = parseTranscriptJson(raw, target.id);
        if (!analysis) throw new Error('文字起こしを読み取れませんでした');
        dispatch({ type: 'IMPORT_TRANSCRIPT_ANALYSIS', analysis });
        showAnalysisStatus(`文字起こしを取り込みました（字幕${analysis.cues.length}件）`, 'success');
      }
    } catch (err) {
      showAnalysisStatus(`解析JSONの取込に失敗しました: ${err instanceof Error ? err.message : '不明なエラー'}`, 'error');
    }
  };

  const handleSrtFile = async (file: File) => {
    const target = analysisTargetMedia;
    if (!target) {
      showAnalysisStatus('解析の対象になる音声素材がありません。先に音声ファイルを取り込んでください。', 'error');
      return;
    }
    const analysis = parseSrt(await file.text(), target.id);
    if (!analysis) {
      showAnalysisStatus('SRTを読み取れませんでした', 'error');
      return;
    }
    dispatch({ type: 'IMPORT_TRANSCRIPT_ANALYSIS', analysis });
    showAnalysisStatus(`SRTを取り込みました（字幕${analysis.cues.length}件）`, 'success');
  };

  const mediaNameOf = (mediaId: string) => mediaItems.find(m => m.id === mediaId)?.name ?? mediaId;

  // ── ブラウザ内ビート検出 (Package 6) ────────────────────────
  const handleDetectBeats = async (item: MediaItem) => {
    if (detectingMediaId) return;
    setDetectingMediaId(item.id);
    try {
      const buffer = audioEngine.getBuffer(item.id) ?? await audioEngine.load(item);
      if (!buffer) {
        showAnalysisStatus(`「${item.name}」の音声を読み込めませんでした`, 'error');
        return;
      }
      // 検出中表示を描画してから同期計算へ入る
      await new Promise(r => setTimeout(r, 30));
      const mono = new Float32Array(buffer.length);
      for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < buffer.length; i++) mono[i] += data[i] / buffer.numberOfChannels;
      }
      const result = detectBeats(mono, buffer.sampleRate);
      if (!result) {
        showAnalysisStatus(`「${item.name}」からビートを検出できませんでした（無音・短すぎる・拍が不明瞭）`, 'error');
        return;
      }
      dispatch({
        type: 'IMPORT_BEAT_ANALYSIS',
        analysis: beatAnalysisFromDetection(result, item.id),
      });
      showAnalysisStatus(
        `ビート検出が完了しました（${result.beatTimes.length}拍 / ${result.tempoBpm.toFixed(1)} BPM）`,
        'success',
      );
    } catch (err) {
      showAnalysisStatus(`ビート検出に失敗しました: ${err instanceof Error ? err.message : '不明なエラー'}`, 'error');
    } finally {
      setDetectingMediaId(null);
    }
  };

  // ── 文字起こしモデル管理 (Package 7b) ────────────────────────
  const refreshModels = async () => {
    if (!tauriAvailable) return;
    try {
      setModels(await listTranscriptionModels());
    } catch (err) {
      showAnalysisStatus(
        `モデル一覧を取得できませんでした: ${err instanceof Error ? err.message : '不明なエラー'}`,
        'error',
      );
    }
  };

  useEffect(() => {
    if (!tauriAvailable) return;
    void refreshModels();
    let unlisten: (() => void) | null = null;
    let active = true;
    listenTauriEvent<{ id: string; downloaded: number; total: number }>(
      'model-download-progress',
      p => setModelProgress(prev => ({ ...prev, [p.id]: { downloaded: p.downloaded, total: p.total } })),
    ).then(fn => { if (active) unlisten = fn; else fn(); }).catch(() => { /* 購読失敗時は進捗なしで続行 */ });
    return () => { active = false; unlisten?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tauriAvailable]);

  const handleDownloadModel = async (id: string) => {
    if (downloadingIds[id]) return;
    setDownloadingIds(prev => ({ ...prev, [id]: true }));
    try {
      await downloadTranscriptionModel(id);
      showAnalysisStatus('モデルのダウンロードが完了しました', 'success');
    } catch (err) {
      showAnalysisStatus(err instanceof Error ? err.message : 'ダウンロードに失敗しました', 'error');
    } finally {
      setDownloadingIds(prev => ({ ...prev, [id]: false }));
      void refreshModels();
    }
  };

  const handleDeleteModel = async (id: string) => {
    try {
      await deleteTranscriptionModel(id);
      showAnalysisStatus('モデルを削除しました', 'success');
    } catch (err) {
      showAnalysisStatus(err instanceof Error ? err.message : 'モデルを削除できませんでした', 'error');
    } finally {
      void refreshModels();
    }
  };

  const handleSelectModel = (id: string) => {
    setSelectedModelIdState(id);
    setSelectedModelId(id);
  };

  const focusModelSection = () => {
    modelSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setModelHighlight(true);
    setTimeout(() => setModelHighlight(false), 2400);
  };

  // ── 文字起こし (Package 7b: whisper.cpp サイドカー) ──────────
  const handleTranscribe = async (item: MediaItem) => {
    if (transcribingMediaId) return;
    const engine = getTranscriptionEngine();
    if (!engine.isAvailable()) {
      showAnalysisStatus(
        '内蔵文字起こしは Tauri 版で有効になります。Web 版では解析JSON取込をご利用ください',
        'info',
      );
      analysisJsonInputRef.current?.click();
      return;
    }
    const selected = models.find(m => m.id === selectedModelId);
    if (!selected || selected.state !== 'ready') {
      showAnalysisStatus(
        '文字起こしモデルが未ダウンロードです。下のモデル管理からダウンロードしてください',
        'info',
      );
      focusModelSection();
      return;
    }
    setTranscribingMediaId(item.id);
    setTranscribeProgress(0);
    try {
      const buffer = audioEngine.getBuffer(item.id) ?? await audioEngine.load(item);
      if (!buffer) {
        showAnalysisStatus(`「${item.name}」の音声を読み込めませんでした`, 'error');
        return;
      }
      const channels: Float32Array[] = [];
      for (let ch = 0; ch < buffer.numberOfChannels; ch++) channels.push(buffer.getChannelData(ch));
      const wav = encodeWav16kMono(channels, buffer.sampleRate);
      const analysis = await engine.transcribe({
        mediaId: item.id,
        wav,
        language: 'ja',
        modelId: selectedModelId,
        onProgress: p => setTranscribeProgress(p),
      });
      dispatch({ type: 'ADD_TRANSCRIPT_ANALYSIS', analysis });
      showAnalysisStatus(
        `文字起こしが完了しました（字幕${analysis.cues.length}件）。「字幕生成」でタイムラインへ配置できます`,
        'success',
      );
    } catch (err) {
      showAnalysisStatus(
        err instanceof Error ? err.message : '文字起こしに失敗しました',
        'error',
      );
    } finally {
      setTranscribingMediaId(null);
      setTranscribeProgress(null);
    }
  };

  const handleCancelTranscribe = async () => {
    try {
      await new TauriWhisperCppEngine().cancel();
    } catch {
      // キャンセル失敗は文字起こし側のエラー表示に委ねる
    }
  };

  // ── 台本駆動アラインメント (Package 7a) ─────────────────────
  const handleScriptApply = (target: TranscriptAnalysis) => {
    const result = alignScriptToAnalysis(scriptText, target);
    if (!result) {
      showAnalysisStatus('台本を対応付けできませんでした（台本が空、または文字起こしに文字がありません）', 'error');
      return;
    }
    dispatch({ type: 'ADD_TRANSCRIPT_ANALYSIS', analysis: result.analysis });
    const s = result.stats;
    showAnalysisStatus(
      `台本版を作成しました（一致${s.equal} / 置換${s.substituted} / 補間${s.interpolated} / 削除${s.deleted}）`,
      'success',
    );
    setScriptForId(null);
  };

  // ── 音ハメ自動カット提案 (Package 6) ────────────────────────
  const handleMusicSyncSuggest = () => {
    const suggestions = generateMusicSyncSuggestions(tracks, analyses);
    if (suggestions.length === 0) {
      showAnalysisStatus(
        '分割提案を作れる組み合わせがありません（ビート解析済みの音声クリップと重なる映像クリップが必要です）',
        'error',
      );
      return;
    }
    dispatch({ type: 'START_AI_EDIT' });
    dispatch({ type: 'SET_AI_SUGGESTIONS', suggestions });
    showAnalysisStatus(`音ハメ分割の提案を ${suggestions.length}件 作りました。AIパネルで確認してください`, 'success');
  };

  // 初回マウント時に IndexedDB 内の実メディアBlobから ObjectURL を再生成して復元
  useEffect(() => {
    let active = true;
    const restoreBlobs = async () => {
      for (const item of mediaItems) {
        if (item.isLocalFile && !item.url) {
          const blob = await mediaStorage.getBlob(item.id);
          if (blob && active) {
            const url = URL.createObjectURL(blob);
            dispatch({ type: 'UPDATE_MEDIA_URL', id: item.id, url });
          }
        }
      }
    };
    restoreBlobs();
    return () => {
      active = false;
    };
  }, [mediaItems, dispatch]);

  const filteredItems = useMemo(() => {
    let list = mediaItems.filter(item => item.type === activeMediaTab);

    if (mediaSearch.trim()) {
      const q = mediaSearch.toLowerCase();
      list = list.filter(item =>
        item.name.toLowerCase().includes(q) || item.tags.some(t => t.toLowerCase().includes(q))
      );
    }

    return [...list].sort((a, b) => {
      if (mediaSortBy === 'name') return a.name.localeCompare(b.name);
      if (mediaSortBy === 'duration') return b.duration - a.duration;
      return b.addedAt - a.addedAt;
    });
  }, [mediaItems, activeMediaTab, mediaSearch, mediaSortBy]);

  const handleSelect = (id: string) => {
    setSelectedMediaId(id);
  };

  const handleAddToTimeline = (mediaId: string) => {
    dispatch({ type: 'ADD_CLIP_FROM_MEDIA', mediaId });
  };

  const handleRemoveMedia = (mediaId: string) => {
    revokeMediaUrl(mediaId);
    mediaStorage.deleteBlob(mediaId);
    dispatch({ type: 'REMOVE_MEDIA_ITEM', id: mediaId });
    if (selectedMediaId === mediaId) {
      setSelectedMediaId(null);
    }
  };

  // ファイル読込処理の共通ハンドラ
  const handleImportFiles = async (files: FileList | File[]) => {
    // FileList は生きた参照で、input.value='' で空になるため先に配列へ写す
    // (写さないと非同期処理中に2件目以降が消える)
    const fileArray = Array.from(files ?? []);
    if (fileArray.length === 0) return;

    setImportStatus({ message: `Importing ${fileArray.length} file(s)...`, type: 'info' });

    let successCount = 0;
    let failCount = 0;
    const errors: string[] = [];

    for (let i = 0; i < fileArray.length; i++) {
      const file = fileArray[i];
      const result = await processMediaFile(file);
      if (result.success && result.item) {
        dispatch({ type: 'ADD_MEDIA_ITEM', item: result.item });
        successCount++;
      } else {
        failCount++;
        if (result.error) errors.push(result.error);
      }
    }

    if (failCount === 0) {
      setImportStatus({ message: `Successfully imported ${successCount} file(s)`, type: 'success' });
    } else if (successCount > 0) {
      setImportStatus({
        message: `Imported ${successCount} file(s). ${failCount} failed: ${errors[0] || 'Unsupported format'}`,
        type: 'error',
      });
    } else {
      setImportStatus({
        message: `Failed to import: ${errors[0] || 'Unsupported format'}`,
        type: 'error',
      });
    }

    setTimeout(() => {
      setImportStatus(null);
    }, 4500);
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      handleImportFiles(e.target.files);
      e.target.value = '';
    }
  };

  // ドラッグ＆ドロップ受け付け
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleImportFiles(e.dataTransfer.files);
    }
  };

  return (
    <aside
      className={`media-library${isDraggingOver ? ' drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* 隠しファイル入力 */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="video/mp4,video/quicktime,video/webm,image/jpeg,image/png,image/webp,image/gif,audio/mpeg,audio/mp3,audio/wav,audio/aac,audio/m4a,audio/ogg,.mp3,.wav,.m4a,.ogg"
        style={{ display: 'none' }}
        onChange={handleFileInputChange}
      />

      {/* Tabs & View Switch */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 8 }}>
        <div className="media-tabs" role="tablist">
          {TABS.map(tab => (
            <button
              key={tab.key}
              className={`media-tab${activeMediaTab === tab.key ? ' active' : ''}`}
              onClick={() => dispatch({ type: 'SET_ACTIVE_MEDIA_TAB', tab: tab.key })}
              role="tab"
              aria-selected={activeMediaTab === tab.key}
            >
              {tab.icon}
              {tab.label}
            </button>
          ))}
        </div>

        <div className="media-view-toggle">
          <button
            className={`media-view-btn${viewMode === 'grid' ? ' active' : ''}`}
            onClick={() => setViewMode('grid')}
            title="Grid View"
          >
            <IconGrid />
          </button>
          <button
            className={`media-view-btn${viewMode === 'list' ? ' active' : ''}`}
            onClick={() => setViewMode('list')}
            title="List View"
          >
            <IconList />
          </button>
        </div>
      </div>

      {/* Search & Sort */}
      <div className="media-search-row">
        <div className="media-search-input-wrap">
          <IconSearch />
          <input
            className="media-search-input"
            type="text"
            placeholder="Search clips…"
            value={mediaSearch}
            onChange={e => dispatch({ type: 'SET_MEDIA_SEARCH', search: e.target.value })}
            aria-label="Search media"
          />
          {mediaSearch && (
            <button
              className="media-search-clear"
              onClick={() => dispatch({ type: 'SET_MEDIA_SEARCH', search: '' })}
              aria-label="Clear search"
            >
              ×
            </button>
          )}
        </div>
        <select
          className="media-sort-select"
          value={mediaSortBy}
          onChange={e => dispatch({ type: 'SET_MEDIA_SORT', sortBy: e.target.value as SortBy })}
          aria-label="Sort media"
        >
          {SORT_OPTIONS.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </div>

      {/* Import Status Toast */}
      {importStatus && (
        <div className={`media-import-status ${importStatus.type}`}>
          {importStatus.message}
        </div>
      )}

      {/* 音声解析 (Package 5: 音ハメ・字幕) */}
      <div className="analysis-panel">
        <div className="analysis-panel-header">
          <span>音声解析（音ハメ・字幕）</span>
          <span className="analysis-panel-target">
            対象: {analysisTargetMedia ? analysisTargetMedia.name : 'なし'}
          </span>
        </div>
        <div className="analysis-panel-actions">
          <button
            className="tb-btn analysis-btn"
            onClick={() => analysisJsonInputRef.current?.click()}
            title="librosa / WhisperX の解析JSONを取り込む"
          >
            解析JSON取込
          </button>
          <button
            className="tb-btn analysis-btn"
            onClick={() => srtInputRef.current?.click()}
            title="SRT字幕ファイルを取り込む"
          >
            SRT取込
          </button>
          <button
            className="tb-btn analysis-btn"
            data-testid="music-sync-suggest-btn"
            onClick={handleMusicSyncSuggest}
            title="ビート解析から映像クリップの分割提案を作る"
          >
            自動カット提案
          </button>
          <label
            className="analysis-check"
            title="DTW単語時刻が強制アラインメントより約75ms早い実測への補正（実音声で要検証）"
          >
            <input
              type="checkbox"
              data-testid="dtw-shift-toggle"
              checked={dtwShiftEnabled}
              onChange={e => setDtwShiftEnabled(e.target.checked)}
            />
            DTW補正 +75ms
          </label>
          <input
            ref={analysisJsonInputRef}
            data-testid="analysis-json-input"
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={e => {
              const f = e.target.files?.[0];
              if (f) void handleAnalysisJson(f);
              e.target.value = '';
            }}
          />
          <input
            ref={srtInputRef}
            data-testid="srt-input"
            type="file"
            accept=".srt,text/plain"
            style={{ display: 'none' }}
            onChange={e => {
              const f = e.target.files?.[0];
              if (f) void handleSrtFile(f);
              e.target.value = '';
            }}
          />
        </div>
        <div className="analysis-row ducking-row">
          <label className="analysis-check" title="発話区間ではBGM等の非発話素材を自動で下げる">
            <input
              type="checkbox"
              data-testid="ducking-toggle"
              checked={ducking.enabled}
              onChange={e => dispatch({ type: 'SET_DUCKING', enabled: e.target.checked })}
            />
            発話中ダッキング
          </label>
          <input
            type="range"
            data-testid="ducking-amount"
            min={-24}
            max={0}
            step={1}
            value={ducking.amountDb}
            disabled={!ducking.enabled}
            onChange={e => dispatch({ type: 'SET_DUCKING', amountDb: Number(e.target.value) })}
            title="発話中の減衰量"
          />
          <span className="analysis-row-main">{ducking.amountDb} dB</span>
        </div>
        {tauriAvailable && (
          <div
            ref={modelSectionRef}
            className={`model-section${modelHighlight ? ' highlight' : ''}`}
            data-testid="model-section"
          >
            <div className="analysis-panel-header">
              <span>文字起こしモデル</span>
              <span className="analysis-panel-target">初回のみダウンロード</span>
            </div>
            {models.map(m => {
              const progress = modelProgress[m.id];
              const downloading = !!downloadingIds[m.id];
              const pct = progress ? downloadPercent(progress.downloaded, progress.total) : 0;
              return (
                <div key={m.id} className="analysis-row model-row">
                  <label className="analysis-check" title="このモデルを既定にする">
                    <input
                      type="radio"
                      name="transcription-model"
                      data-testid={`model-select-${m.id}`}
                      checked={selectedModelId === m.id}
                      onChange={() => handleSelectModel(m.id)}
                    />
                    <span className="analysis-row-main">{m.label}</span>
                  </label>
                  <span className="analysis-row-main">{formatBytes(m.sizeBytes)}</span>
                  {m.state === 'ready' && !downloading && (
                    <>
                      <span className="model-state-ready">準備完了</span>
                      <button
                        className="analysis-row-btn"
                        data-testid={`model-delete-${m.id}`}
                        onClick={() => void handleDeleteModel(m.id)}
                        title="このモデルを削除する"
                      >
                        削除
                      </button>
                    </>
                  )}
                  {downloading && (
                    <>
                      <span className="model-progress" data-testid={`model-progress-${m.id}`}>
                        {Math.round(pct * 100)}%
                      </span>
                      <button
                        className="analysis-row-btn"
                        data-testid={`model-cancel-${m.id}`}
                        onClick={() => void cancelModelDownload(m.id)}
                        title="ダウンロードを中止する（再開できます）"
                      >
                        中止
                      </button>
                    </>
                  )}
                  {m.state !== 'ready' && !downloading && (
                    <button
                      className="analysis-row-btn primary"
                      data-testid={`model-download-${m.id}`}
                      onClick={() => void handleDownloadModel(m.id)}
                      title={m.state === 'partial' ? '途中から再開する' : 'モデルをダウンロードする'}
                    >
                      {m.state === 'partial' ? '再開' : 'ダウンロード'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {mediaItems.filter(m => m.type === 'audio').map(item => (
          <div key={`detect-${item.id}`} className="analysis-row">
            <span className="analysis-row-main">♩ {item.name}</span>
            <button
              className="analysis-row-btn primary"
              data-testid={`detect-beats-${item.id}`}
              disabled={detectingMediaId !== null}
              onClick={() => void handleDetectBeats(item)}
              title="この音声素材のビートをブラウザ内で検出する"
            >
              {detectingMediaId === item.id ? '検出中…' : 'ビート検出'}
            </button>
            {transcribingMediaId === item.id ? (
              <>
                <span className="model-progress" data-testid="transcribe-progress">
                  {transcribeProgress !== null ? `${Math.round(transcribeProgress * 100)}%` : '…'}
                </span>
                <button
                  className="analysis-row-btn"
                  data-testid="transcribe-cancel"
                  onClick={() => void handleCancelTranscribe()}
                  title="文字起こしを中止する"
                >
                  中止
                </button>
              </>
            ) : (
              <button
                className="analysis-row-btn"
                data-testid={`transcribe-${item.id}`}
                disabled={transcribingMediaId !== null}
                onClick={() => void handleTranscribe(item)}
                title="この音声素材を文字起こしする (Tauri版で有効)"
              >
                文字起こし
              </button>
            )}
          </div>
        ))}
        {mediaItems.filter(m => m.type === 'video').map(item => (
          <div key={`transcribe-video-${item.id}`} className="analysis-row">
            <span className="analysis-row-main">🎬 {item.name}</span>
            {transcribingMediaId === item.id ? (
              <>
                <span className="model-progress" data-testid="transcribe-progress">
                  {transcribeProgress !== null ? `${Math.round(transcribeProgress * 100)}%` : '…'}
                </span>
                <button
                  className="analysis-row-btn"
                  data-testid="transcribe-cancel"
                  onClick={() => void handleCancelTranscribe()}
                  title="文字起こしを中止する"
                >
                  中止
                </button>
              </>
            ) : (
              <button
                className="analysis-row-btn"
                data-testid={`transcribe-${item.id}`}
                disabled={transcribingMediaId !== null}
                onClick={() => void handleTranscribe(item)}
                title="動画の音声を抽出して文字起こしする (Tauri版で有効)"
              >
                文字起こし
              </button>
            )}
          </div>
        ))}
        {analyses.beats.map(b => (
          <div key={b.id} className="analysis-row">
            <span className="analysis-row-main">
              ♩ {mediaNameOf(b.mediaId)} — {b.tempoBpm.toFixed(1)} BPM / {b.beatTimes.length}拍
            </span>
            <button
              className="analysis-row-btn"
              onClick={() => dispatch({ type: 'DELETE_ANALYSIS', kind: 'beat', id: b.id })}
              title="このビート解析を削除"
            >
              削除
            </button>
          </div>
        ))}
        {analyses.transcripts.map(t => (
          <React.Fragment key={t.id}>
            <div className="analysis-row">
              <span className="analysis-row-main">
                字幕 {mediaNameOf(t.mediaId)} — {t.cues.length}件（{t.engine}）
              </span>
              <button
                className="analysis-row-btn primary"
                data-testid={`generate-subtitles-btn-${t.id}`}
                onClick={() => dispatch({
                  type: 'GENERATE_SUBTITLES',
                  transcriptId: t.id,
                  shiftSec: dtwShiftEnabled ? 0.075 : 0,
                })}
                title="タイムラインへ字幕クリップを生成する"
              >
                字幕生成
              </button>
              <button
                className="analysis-row-btn"
                data-testid={`subtitle-shift-minus-${t.id}`}
                onClick={() => dispatch({ type: 'SHIFT_SUBTITLE_CLIPS', sourceId: t.id, deltaSec: -0.05 })}
                title="この文字起こしの字幕クリップを50ms早める"
              >
                -50ms
              </button>
              <button
                className="analysis-row-btn"
                data-testid={`subtitle-shift-plus-${t.id}`}
                onClick={() => dispatch({ type: 'SHIFT_SUBTITLE_CLIPS', sourceId: t.id, deltaSec: 0.05 })}
                title="この文字起こしの字幕クリップを50ms遅らせる"
              >
                +50ms
              </button>
              <button
                className="analysis-row-btn"
                data-testid={`script-align-btn-${t.id}`}
                onClick={() => setScriptForId(scriptForId === t.id ? null : t.id)}
                title="台本テキストで字幕文を置き換える (時刻はASR由来)"
              >
                台本で置換
              </button>
              <button
                className="analysis-row-btn"
                onClick={() => dispatch({ type: 'DELETE_ANALYSIS', kind: 'transcript', id: t.id })}
                title="この文字起こしを削除"
              >
                削除
              </button>
            </div>
            {scriptForId === t.id && (
              <div className="script-align-box">
                <textarea
                  data-testid="script-textarea"
                  value={scriptText}
                  onChange={e => setScriptText(e.target.value)}
                  placeholder="台本テキストを貼り付けてください（文ごとに改行、または。で区切る）"
                  rows={5}
                />
                <div className="script-align-actions">
                  <button
                    className="analysis-row-btn primary"
                    data-testid="script-apply-btn"
                    onClick={() => handleScriptApply(t)}
                  >
                    台本版を作成
                  </button>
                  <button
                    className="analysis-row-btn"
                    onClick={() => setScriptForId(null)}
                  >
                    閉じる
                  </button>
                </div>
              </div>
            )}
          </React.Fragment>
        ))}
      </div>

      {/* Drag & Drop Visual Hint */}
      {isDraggingOver && (
        <div className="media-dropzone-overlay">
          <div className="media-dropzone-box">
            <IconPlus />
            <span>Drop Media Files to Import</span>
          </div>
        </div>
      )}

      {/* Content Area (Grid or List) */}
      {viewMode === 'grid' ? (
        <div className="media-grid" role="listbox" aria-label="Media items">
          {filteredItems.length === 0 ? (
            <div style={{
              gridColumn: '1/-1',
              textAlign: 'center',
              padding: '36px 16px',
              color: 'var(--text-muted)',
              fontSize: '12px',
              lineHeight: 1.8,
            }}>
              {mediaSearch ? `No clips found for "${mediaSearch}"` : 'No media in this category'}
            </div>
          ) : (
            filteredItems.map(item => (
              <MediaCard
                key={item.id}
                item={item}
                selected={selectedMediaId === item.id}
                onSelect={handleSelect}
                onAddToTimeline={handleAddToTimeline}
                onRemove={handleRemoveMedia}
              />
            ))
          )}
        </div>
      ) : (
        <div className="media-list" role="listbox" aria-label="Media list items">
          {filteredItems.length === 0 ? (
            <div style={{
              textAlign: 'center',
              padding: '36px 16px',
              color: 'var(--text-muted)',
              fontSize: '12px',
            }}>
              {mediaSearch ? `No clips found for "${mediaSearch}"` : 'No media in this category'}
            </div>
          ) : (
            filteredItems.map(item => (
              <MediaListRow
                key={item.id}
                item={item}
                selected={selectedMediaId === item.id}
                onSelect={handleSelect}
                onAddToTimeline={handleAddToTimeline}
                onRemove={handleRemoveMedia}
              />
            ))
          )}
        </div>
      )}

      {/* Import Media Button */}
      <button
        className="media-add-btn"
        onClick={() => fileInputRef.current?.click()}
        aria-label="Import Media"
      >
        <IconPlus />
        <span>Import Media</span>
      </button>
    </aside>
  );
}
