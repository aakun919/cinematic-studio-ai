// Cinematic Studio AI — 台本駆動アラインメント (Package 7a)
//
// 試作で有効だった「表示文は台本、時刻は ASR 由来」方式を編集モデルへ入れる。
// 台本の文字列と ASR トークンの文字列を Levenshtein アラインメントし、
// 台本の文ごとに cue を組み直す。置換文字は ASR 文字の時刻を引き継ぎ、
// 台本側の挿入文字は前後の時刻から補間する。

import type { SubtitleCue, SubtitleToken, TranscriptAnalysis } from '../types.ts';
import { normalizeTokens } from './analysisImport.ts';

export interface ScriptAlignStats {
  /** 完全一致した文字数 */
  equal: number;
  /** 置換された文字数 (ASR の誤りを台本で直した数) */
  substituted: number;
  /** 台本側にだけある文字数 (時刻は補間) */
  interpolated: number;
  /** ASR 側にだけある文字数 (落とした数) */
  deleted: number;
}

export interface ScriptAlignResult {
  analysis: TranscriptAnalysis;
  stats: ScriptAlignStats;
}

interface AsrChar {
  ch: string;
  start: number;
  end: number;
}

const SENTENCE_ENDERS = new Set(['。', '！', '？', '!', '?']);
const WHITESPACE = new Set([' ', '\t', '　', '\r']);

/** 台本を文へ分割する。句読点は文に含め、改行は文の区切りとして除く */
export function splitScriptSentences(scriptText: string): string[] {
  const sentences: string[] = [];
  let current = '';
  for (const ch of Array.from(scriptText)) {
    if (ch === '\n') {
      if (current.trim().length > 0) sentences.push(current);
      current = '';
      continue;
    }
    current += ch;
    if (SENTENCE_ENDERS.has(ch)) {
      sentences.push(current);
      current = '';
    }
  }
  if (current.trim().length > 0) sentences.push(current);
  return sentences
    .map(s => Array.from(s).filter(c => !WHITESPACE.has(c)).join(''))
    .filter(s => s.length > 0);
}

/** ASR トークン列を文字単位の時刻つき列へ展開する */
function asrCharStream(analysis: TranscriptAnalysis): AsrChar[] {
  const out: AsrChar[] = [];
  for (const cue of analysis.cues) {
    if (cue.words.length > 0) {
      for (const w of cue.words) {
        const chars = Array.from(w.text).filter(c => !WHITESPACE.has(c));
        if (chars.length === 0) continue;
        const span = Math.max(0, w.end - w.start);
        chars.forEach((ch, i) => {
          out.push({
            ch,
            start: w.start + (span * i) / chars.length,
            end: w.start + (span * (i + 1)) / chars.length,
          });
        });
      }
    } else {
      const chars = Array.from(cue.text).filter(c => !WHITESPACE.has(c));
      const span = Math.max(0, cue.end - cue.start);
      chars.forEach((ch, i) => {
        out.push({
          ch,
          start: cue.start + (span * i) / Math.max(1, chars.length),
          end: cue.start + (span * (i + 1)) / Math.max(1, chars.length),
        });
      });
    }
  }
  return out;
}

type AlignOp =
  | { type: 'equal' | 'sub'; sIdx: number; aIdx: number }
  | { type: 'ins'; sIdx: number }
  | { type: 'del'; aIdx: number };

/** Levenshtein アラインメント (対角優先のトレースバック) */
function alignChars(script: string[], asr: AsrChar[]): AlignOp[] {
  const n = script.length;
  const m = asr.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) dp[i][0] = i;
  for (let j = 1; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const diag = dp[i - 1][j - 1] + (script[i - 1] === asr[j - 1].ch ? 0 : 1);
      const ins = dp[i - 1][j] + 1;
      const del = dp[i][j - 1] + 1;
      dp[i][j] = Math.min(diag, ins, del);
    }
  }
  const ops: AlignOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const cost = script[i - 1] === asr[j - 1].ch ? 0 : 1;
      if (dp[i][j] === dp[i - 1][j - 1] + cost) {
        ops.push({ type: cost === 0 ? 'equal' : 'sub', sIdx: i - 1, aIdx: j - 1 });
        i--; j--;
        continue;
      }
    }
    if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push({ type: 'ins', sIdx: i - 1 });
      i--;
      continue;
    }
    // 残りは削除
    ops.push({ type: 'del', aIdx: j - 1 });
    j--;
  }
  return ops.reverse();
}

/**
 * 台本を ASR 解析へ対応付け、新しい TranscriptAnalysis を作る。
 * cue は台本の文単位、cue.text は台本の文そのもの。
 * 台本が空・ASR 文字が無い場合は null。
 */
export function alignScriptToAnalysis(
  scriptText: string,
  analysis: TranscriptAnalysis,
  now: number = Date.now(),
): ScriptAlignResult | null {
  const sentences = splitScriptSentences(scriptText);
  if (sentences.length === 0) return null;
  const asr = asrCharStream(analysis);
  if (asr.length === 0) return null;

  const scriptChars: string[] = [];
  const sentenceOf: number[] = [];
  sentences.forEach((s, si) => {
    for (const ch of Array.from(s)) {
      scriptChars.push(ch);
      sentenceOf.push(si);
    }
  });

  const ops = alignChars(scriptChars, asr);
  const stats: ScriptAlignStats = { equal: 0, substituted: 0, interpolated: 0, deleted: 0 };
  const starts = new Array<number>(scriptChars.length).fill(NaN);
  const endHints = new Array<number>(scriptChars.length).fill(NaN);

  for (const op of ops) {
    if (op.type === 'equal') stats.equal++;
    else if (op.type === 'sub') stats.substituted++;
    else if (op.type === 'ins') stats.interpolated++;
    else stats.deleted++;
    if (op.type === 'equal' || op.type === 'sub') {
      starts[op.sIdx] = asr[op.aIdx].start;
      endHints[op.sIdx] = asr[op.aIdx].end;
    }
  }

  // 挿入文字の開始時刻を前後の対応文字から補間する
  let idx = 0;
  while (idx < scriptChars.length) {
    if (!Number.isNaN(starts[idx])) { idx++; continue; }
    let runEnd = idx;
    while (runEnd < scriptChars.length && Number.isNaN(starts[runEnd])) runEnd++;
    const runLen = runEnd - idx;
    const prevEnd = idx > 0 ? endHints[idx - 1] : 0;
    const nextStart = runEnd < scriptChars.length ? starts[runEnd] : prevEnd + runLen * 0.05;
    for (let k = 0; k < runLen; k++) {
      starts[idx + k] = prevEnd + ((nextStart - prevEnd) * k) / runLen;
      endHints[idx + k] = prevEnd + ((nextStart - prevEnd) * (k + 1)) / runLen;
    }
    idx = runEnd;
  }

  // 単調性を保証する (補間や重なりで逆転しないように)
  for (let i = 1; i < starts.length; i++) {
    if (starts[i] < starts[i - 1]) starts[i] = starts[i - 1];
  }

  // トークン境界列: 各文字の開始 + 最終文字の終了。
  // 隙間ゼロの挿入文字でも長さが確保できるよう、厳密増加へ微調整する。
  const lastIdx = scriptChars.length - 1;
  const boundaries = [...starts, Math.max(endHints[lastIdx], starts[lastIdx] + 0.01)];
  for (let i = 1; i < boundaries.length; i++) {
    if (boundaries[i] <= boundaries[i - 1]) boundaries[i] = boundaries[i - 1] + 0.001;
  }

  const cues: SubtitleCue[] = [];
  sentences.forEach((sentence, si) => {
    const charIdx = scriptChars
      .map((_, i) => i)
      .filter(i => sentenceOf[i] === si);
    if (charIdx.length === 0) return;
    const rawTokens: SubtitleToken[] = charIdx.map(ci => {
      const start = boundaries[ci];
      let end = boundaries[ci + 1];
      // 長さ0の句読点は normalizeTokens で直前へ統合させるため end=start に戻す
      if (SENTENCE_ENDERS.has(scriptChars[ci]) || scriptChars[ci] === '、') {
        if (endHints[ci] <= starts[ci]) end = start;
      }
      return { text: scriptChars[ci], start, end };
    });
    const cueStart = rawTokens[0].start;
    let cueEnd = Math.max(...rawTokens.map(t => t.end), endHints[charIdx[charIdx.length - 1]]);
    if (!(cueEnd > cueStart)) cueEnd = cueStart + 0.05;
    const words = normalizeTokens(rawTokens, cueStart, cueEnd);
    cues.push({
      id: `cue-script-${now}-${si + 1}`,
      start: cueStart,
      end: cueEnd,
      text: sentence,
      words,
    });
  });
  if (cues.length === 0) return null;

  return {
    analysis: {
      id: `transcript-script-${analysis.mediaId}-${now}`,
      mediaId: analysis.mediaId,
      engine: `${analysis.engine}+script`,
      language: analysis.language,
      cues,
      createdAt: now,
    },
    stats,
  };
}
