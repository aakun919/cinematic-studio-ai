// Cinematic Studio AI — 字幕スタイル定数 (Package 5)
//
// プレビュー (PreviewPanel / CSS) と書き出し (compositor / Canvas) が
// 同じ見た目になるよう、字幕の色・配置の定数をここに一本化する。
// 試作 (motion-prototype/beat-subtitles) で検証した「下部中央ピル背景 +
// 発話中トークンの金色強調」を標準とする。

export const SUBTITLE_STYLE = {
  /** ピル背景 */
  pillBackground: 'rgba(0, 0, 0, 0.55)',
  /** 通常トークンの文字色 */
  textColor: '#ffffff',
  /** 発話中トークンの強調色 */
  activeColor: '#e8c476',
  /** 生成字幕クリップの既定フォントサイズ (ステージ高 720 前提) */
  defaultFontSize: 40,
  /** 生成字幕クリップの既定 Y 位置 (%、中心基準。下部寄せ) */
  defaultY: 38,
  /** ピルの左右パディング (フォントサイズ比) */
  pillPaddingXRatio: 0.55,
  /** ピルの上下パディング (フォントサイズ比) */
  pillPaddingYRatio: 0.28,
  /** ピルの角丸 (フォントサイズ比) */
  pillRadiusRatio: 0.45,
  /** フレーム幅に対する字幕最大幅の比。これを超えたら縮小する */
  maxWidthRatio: 0.9,
} as const;
