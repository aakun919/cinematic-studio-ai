// Cinematic Studio AI — 音声解析結果の取込パーサー (Package 5)
//
// 外部ツール (試作パイプラインの librosa / WhisperX 出力、SRT) の
// 生データを、検証・正規化済みの BeatAnalysis / TranscriptAnalysis へ
// 変換する純粋関数群。使えない入力には null を返す (例外は投げない)。
//
// 正規化規則 (変換スパイク cinematic-spike で実測):
// - トークンは cue 範囲へクランプし、長さ 0 以下 (start >= end) の
//   トークン (句読点など) は直前トークンのテキストへ統合する。
// - クランプ後に start >= end となった cue は落とす。
// - ビート列は有限・0 以上・厳密増加に整える。

import type {
  BeatAnalysis, SubtitleCue, SubtitleToken, TranscriptAnalysis,
} from '../types.ts';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finiteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 数値配列を有限・0 以上・厳密増加に整える */
function normalizeTimes(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const times = raw
    .map(finiteNumber)
    .filter((t): t is number => t !== null && t >= 0)
    .sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of times) {
    if (out.length === 0 || t > out[out.length - 1]) out.push(t);
  }
  return out;
}

// ── ビート解析 (librosa 試作 beats.json 形式) ─────────────────

/**
 * 試作 beats.json ({estimated_tempo_bpm, beat_times, onset_times, method})
 * を BeatAnalysis へ変換する。ビートが1件も取れなければ null。
 */
export function parseBeatsJson(raw: unknown, mediaId: string, now: number = Date.now()): BeatAnalysis | null {
  if (!isRecord(raw)) return null;
  const beatTimes = normalizeTimes(raw.beat_times);
  if (beatTimes.length === 0) return null;

  const tempo = finiteNumber(raw.estimated_tempo_bpm);
  const onsetTimes = normalizeTimes(raw.onset_times);
  const method = typeof raw.method === 'string' && raw.method ? raw.method : 'librosa.beat_track';

  return {
    id: `beat-${mediaId}-${now}`,
    mediaId,
    engine: method,
    tempoBpm: tempo ?? 0,
    beatTimes,
    ...(onsetTimes.length > 0 ? { onsetTimes } : {}),
    createdAt: now,
  };
}

/**
 * ブラウザ内ビート検出 (beatDetect.detectBeats) の結果を BeatAnalysis へ包む。
 * id の時刻成分はここで付ける (コンポーネント側で Date.now を呼ばないため)。
 */
export function beatAnalysisFromDetection(
  result: { tempoBpm: number; beatTimes: number[]; onsetTimes: number[] },
  mediaId: string,
  now: number = Date.now(),
): BeatAnalysis {
  return {
    id: `beat-${mediaId}-${now}`,
    mediaId,
    engine: 'js-dp-1',
    tempoBpm: result.tempoBpm,
    beatTimes: result.beatTimes,
    ...(result.onsetTimes.length > 0 ? { onsetTimes: result.onsetTimes } : {}),
    createdAt: now,
  };
}

// ── 文字起こし (WhisperX 試作 transcript.json 形式) ───────────

/** トークン列を cue 範囲へクランプし、長さ0のトークンを直前へ統合する */
export function normalizeTokens(
  rawTokens: { text: string; start: number; end: number }[],
  cueStart: number,
  cueEnd: number,
): SubtitleToken[] {
  const sorted = [...rawTokens].sort((a, b) => a.start - b.start);
  const out: SubtitleToken[] = [];
  for (const tok of sorted) {
    const start = Math.max(cueStart, Math.min(cueEnd, tok.start));
    const end = Math.max(cueStart, Math.min(cueEnd, tok.end));
    if (end <= start) {
      // 長さ0トークン (句読点など) は直前トークンへ統合する
      if (out.length > 0) out[out.length - 1] = { ...out[out.length - 1], text: out[out.length - 1].text + tok.text };
      continue;
    }
    out.push({ text: tok.text, start, end });
  }
  return out;
}

function tokensFromChars(chars: unknown): { text: string; start: number; end: number }[] {
  if (!Array.isArray(chars)) return [];
  const out: { text: string; start: number; end: number }[] = [];
  for (const c of chars) {
    if (!isRecord(c)) continue;
    const start = finiteNumber(c.start);
    const end = finiteNumber(c.end);
    if (typeof c.char !== 'string' || start === null || end === null) continue;
    out.push({ text: c.char, start, end });
  }
  return out;
}

function tokensFromWords(words: unknown): { text: string; start: number; end: number }[] {
  if (!Array.isArray(words)) return [];
  const out: { text: string; start: number; end: number }[] = [];
  for (const w of words) {
    if (!isRecord(w)) continue;
    const start = finiteNumber(w.start);
    const end = finiteNumber(w.end);
    if (typeof w.word !== 'string' || start === null || end === null) continue;
    out.push({ text: w.word, start, end });
  }
  return out;
}

function buildCue(
  id: string,
  startRaw: unknown,
  endRaw: unknown,
  textRaw: unknown,
  rawTokens: { text: string; start: number; end: number }[],
): SubtitleCue | null {
  const start = finiteNumber(startRaw);
  const end = finiteNumber(endRaw);
  if (start === null || end === null || typeof textRaw !== 'string' || textRaw.length === 0) return null;
  const clampedStart = Math.max(0, start);
  const clampedEnd = Math.max(0, end);
  if (clampedEnd <= clampedStart) return null;
  return {
    id,
    start: clampedStart,
    end: clampedEnd,
    text: textRaw,
    words: normalizeTokens(rawTokens, clampedStart, clampedEnd),
  };
}

/**
 * 試作 transcript.json を TranscriptAnalysis へ変換する。
 * display_phrases (表示文 + 文字単位トークン) を優先し、なければ
 * segments[].words へフォールバックする。cue が1件も取れなければ null。
 */
export function parseTranscriptJson(raw: unknown, mediaId: string, now: number = Date.now()): TranscriptAnalysis | null {
  if (!isRecord(raw)) return null;

  const cues: SubtitleCue[] = [];
  if (Array.isArray(raw.display_phrases)) {
    raw.display_phrases.forEach((phrase, i) => {
      if (!isRecord(phrase)) return;
      const cue = buildCue(`cue-${now}-${i + 1}`, phrase.start, phrase.end, phrase.text, tokensFromChars(phrase.chars));
      if (cue) cues.push(cue);
    });
  }
  if (cues.length === 0 && Array.isArray(raw.segments)) {
    raw.segments.forEach((seg, i) => {
      if (!isRecord(seg)) return;
      const cue = buildCue(`cue-${now}-${i + 1}`, seg.start, seg.end, seg.text, tokensFromWords(seg.words));
      if (cue) cues.push(cue);
    });
  }
  if (cues.length === 0) return null;

  cues.sort((a, b) => a.start - b.start);
  const engineParts = [raw.engine, raw.model].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  return {
    id: `transcript-${mediaId}-${now}`,
    mediaId,
    engine: engineParts.length > 0 ? engineParts.join(' ') : 'whisperx',
    language: typeof raw.language === 'string' && raw.language ? raw.language : 'ja',
    cues,
    createdAt: now,
  };
}

// ── SRT 取込 ─────────────────────────────────────────────────

const SRT_TIME_RE = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;

function srtTimeToSec(h: string, m: string, s: string, ms: string): number {
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;
}

/** SRT テキストを TranscriptAnalysis へ変換する (トークンなし = カラオケなし) */
export function parseSrt(text: string, mediaId: string, now: number = Date.now()): TranscriptAnalysis | null {
  if (typeof text !== 'string' || text.trim().length === 0) return null;
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    const timeIdx = lines.findIndex(l => SRT_TIME_RE.test(l));
    if (timeIdx < 0) continue;
    const m = lines[timeIdx].match(SRT_TIME_RE);
    if (!m) continue;
    const start = srtTimeToSec(m[1], m[2], m[3], m[4]);
    const end = srtTimeToSec(m[5], m[6], m[7], m[8]);
    const cueText = lines.slice(timeIdx + 1).join('\n');
    const cue = buildCue(`cue-${now}-${cues.length + 1}`, start, end, cueText, []);
    if (cue) cues.push(cue);
  }
  if (cues.length === 0) return null;

  cues.sort((a, b) => a.start - b.start);
  return {
    id: `transcript-${mediaId}-${now}`,
    mediaId,
    engine: 'srt-import',
    language: 'ja',
    cues,
    createdAt: now,
  };
}
