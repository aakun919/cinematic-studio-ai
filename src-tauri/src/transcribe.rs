// whisper.cpp サイドカー実行 (Package 7b)
//
// 起動フラグは VM 実測 (whisper.cpp v1.9.6) に基づく:
// - -ojf: トークンを JSON に含める (無印 -oj ではトークンが出ない)
// - -dtw <preset>: トークン時刻 (t_dtw, センチ秒)
// - -nfa: flash attention 有効だと DTW が無効化されるため必須
// - 幻聴対策は 2 パス実行 (Mac 実測 2026-12-10):
//   音楽のみ素材で turbo が「チャンネル登録をお願いいたします」を
//   幻聴した (-nth 0.3 でも抑制不可)。--vad 有効時は幻聴が消えるが
//   t_dtw が除去区間ぶん累積的にずれる (平均 -444ms) ため、
//   1 パス目 (--vad) で発話区間 (セグメント offsets、元タイムライン)
//   だけを取り、2 パス目 (VAD なし) の cue をその区間で絞る。
// - -nth 0.6: 無音判定しきい値 (既定値だが明示する)

use std::path::PathBuf;

/// whisper-cli の場所を解決する。
/// 順序: 環境変数 CINEMATIC_WHISPER_CLI → 実行ファイルと同階層
/// (Tauri externalBin の配置先) → 開発時フォールバック
/// (src-tauri/binaries/whisper-cli-<target> / whisper-cli) → PATH。
pub fn resolve_sidecar_path() -> PathBuf {
    if let Ok(p) = std::env::var("CINEMATIC_WHISPER_CLI") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let exe_name = if cfg!(windows) {
        "whisper-cli.exe"
    } else {
        "whisper-cli"
    };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join(exe_name);
            if candidate.exists() {
                return candidate;
            }
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for name in [
        format!("whisper-cli-{}", target_triple()),
        "whisper-cli".to_string(),
    ] {
        let candidate = manifest.join("binaries").join(name);
        if candidate.exists() {
            return candidate;
        }
    }
    PathBuf::from(exe_name)
}

fn target_triple() -> &'static str {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "aarch64-apple-darwin"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "x86_64-apple-darwin"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "x86_64-unknown-linux-gnu"
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        "aarch64-unknown-linux-gnu"
    } else {
        "unknown"
    }
}

pub fn thread_count() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8)
        .max(1)
}

/// whisper-cli の引数を組み立てる (純粋関数)。
/// vad_model_path が Some のときは発話区間検出パス (--vad) になる。
pub fn whisper_args(
    model_path: &str,
    wav_path: &str,
    language: &str,
    dtw_preset: &str,
    out_base: &str,
    threads: usize,
    vad_model_path: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "-m".into(),
        model_path.into(),
        "-f".into(),
        wav_path.into(),
        "-l".into(),
        language.into(),
        "-t".into(),
        threads.to_string(),
        "-dtw".into(),
        dtw_preset.into(),
        "-nfa".into(),
        "-ojf".into(),
        "-of".into(),
        out_base.into(),
        "-pp".into(),
        "-nth".into(),
        "0.6".into(),
    ];
    if let Some(vad) = vad_model_path {
        args.push("--vad".into());
        args.push("-vm".into());
        args.push(vad.into());
    }
    args
}

/// VAD パスの JSON から発話区間 (秒) を取り出す (純粋関数)。
/// セグメント offsets は元タイムライン基準 (ms) であることを
/// Mac 実測で確認済み。読めない場合は空を返す。
pub fn extract_speech_ranges(json_text: &str) -> Vec<(f64, f64)> {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(json_text) else {
        return Vec::new();
    };
    let Some(segments) = data.get("transcription").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut ranges = Vec::new();
    for seg in segments {
        let Some(offsets) = seg.get("offsets") else { continue };
        let from = offsets.get("from").and_then(|v| v.as_f64());
        let to = offsets.get("to").and_then(|v| v.as_f64());
        if let (Some(f), Some(t)) = (from, to) {
            if t > f {
                ranges.push((f / 1000.0, t / 1000.0));
            }
        }
    }
    ranges.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    ranges
}

/// stderr の進捗行 "whisper_print_progress_callback: progress = 42%" を読む。
pub fn parse_progress_percent(line: &str) -> Option<u32> {
    let idx = line.find("progress = ")?;
    let rest = &line[idx + "progress = ".len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<u32>().ok().map(|v| v.min(100))
}

/// stdout のセグメント行 "[00:00:04.080 --> 00:00:08.160]  ..." から
/// 終端時刻 (秒) を読む。進捗 % 行が来ない場合の補助に使う。
pub fn parse_segment_end_sec(line: &str) -> Option<f64> {
    let arrow = line.find("-->")?;
    let rest = line[arrow + 3..].trim_start();
    let end = rest.find(']')?;
    parse_hms(&rest[..end])
}

fn parse_hms(s: &str) -> Option<f64> {
    let parts: Vec<&str> = s.trim().split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let h: f64 = parts[0].parse().ok()?;
    let m: f64 = parts[1].parse().ok()?;
    let sec: f64 = parts[2].replace(',', ".").parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + sec)
}

/// WAV バイト列から再生時間 (秒) を読む (fmt チャンク + data チャンク)。
pub fn wav_duration_sec(bytes: &[u8]) -> Option<f64> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut sample_rate: u32 = 0;
    let mut channels: u16 = 0;
    let mut bits: u16 = 0;
    let mut data_bytes: Option<u64> = None;
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().ok()?) as usize;
        let body = pos + 8;
        if id == b"fmt " && body + 16 <= bytes.len() {
            channels = u16::from_le_bytes(bytes[body + 2..body + 4].try_into().ok()?);
            sample_rate = u32::from_le_bytes(bytes[body + 4..body + 8].try_into().ok()?);
            bits = u16::from_le_bytes(bytes[body + 14..body + 16].try_into().ok()?);
        } else if id == b"data" {
            data_bytes = Some(size as u64);
            break;
        }
        pos = body + size + (size % 2);
    }
    let data = data_bytes?;
    if sample_rate == 0 || channels == 0 || bits == 0 {
        return None;
    }
    let bytes_per_sec = sample_rate as f64 * channels as f64 * (bits as f64 / 8.0);
    Some(data as f64 / bytes_per_sec)
}

/// セグメント終端時刻と全体長から進捗 % を出す。
pub fn percent_from_segment(end_sec: f64, duration_sec: f64) -> Option<u32> {
    if duration_sec <= 0.0 {
        return None;
    }
    let p = (end_sec / duration_sec * 100.0).round();
    Some(p.clamp(0.0, 100.0) as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_line_parsing() {
        assert_eq!(
            parse_progress_percent("whisper_print_progress_callback: progress = 42%"),
            Some(42)
        );
        assert_eq!(parse_progress_percent("progress = 100%"), Some(100));
        assert_eq!(parse_progress_percent("no progress here"), None);
        assert_eq!(parse_progress_percent("progress = %"), None);
    }

    #[test]
    fn segment_line_parsing() {
        let line = "[00:00:04.080 --> 00:00:08.160]  ビートを検出すれば";
        assert_eq!(parse_segment_end_sec(line), Some(8.16));
        assert_eq!(parse_segment_end_sec("plain text"), None);
        assert_eq!(percent_from_segment(8.16, 16.32), Some(50));
        assert_eq!(percent_from_segment(8.16, 0.0), None);
    }

    #[test]
    fn wav_duration() {
        // 16kHz mono 16bit, 32000 bytes data = 1.0s
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + 32000u32).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // mono
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&32000u32.to_le_bytes()); // byte rate
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&32000u32.to_le_bytes());
        assert_eq!(wav_duration_sec(&wav), Some(1.0));
        assert_eq!(wav_duration_sec(b"not a wav"), None);
    }

    #[test]
    fn whisper_args_shape() {
        let args = whisper_args("m.bin", "a.wav", "ja", "large.v3.turbo", "out", 4, None);
        assert!(args.windows(2).any(|w| w == ["-dtw", "large.v3.turbo"]));
        assert!(args.contains(&"-nfa".to_string()));
        assert!(args.contains(&"-ojf".to_string()));
        assert!(!args.contains(&"--vad".to_string()));
        let vad_args = whisper_args("m.bin", "a.wav", "ja", "large.v3.turbo", "out", 4, Some("vad.bin"));
        assert!(vad_args.windows(2).any(|w| w == ["-vm", "vad.bin"]));
        assert!(vad_args.contains(&"--vad".to_string()));
    }

    #[test]
    fn speech_ranges_extraction() {
        let json = r#"{"transcription":[
            {"offsets":{"from":4200,"to":7560},"text":"b"},
            {"offsets":{"from":0,"to":3540},"text":"a"},
            {"offsets":{"from":9000,"to":9000},"text":"zero"},
            {"text":"no offsets"}
        ]}"#;
        assert_eq!(
            extract_speech_ranges(json),
            vec![(0.0, 3.54), (4.2, 7.56)]
        );
        assert!(extract_speech_ranges("not json").is_empty());
        assert!(extract_speech_ranges(r#"{"transcription":[]}"#).is_empty());
    }
}
