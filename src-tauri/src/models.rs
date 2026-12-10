// 文字起こしモデルのカタログと配布 (Package 7b)
//
// モデルは Hugging Face ggerganov/whisper.cpp から初回にダウンロードし、
// appDataDir()/models/ へ置く。SHA-256 は HF の LFS oid (2026-12-09 取得)
// をピン留めし、ダウンロード完了時に検証する。

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy)]
pub struct ModelSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub file_name: &'static str,
    pub size_bytes: u64,
    pub sha256: &'static str,
    /// whisper.cpp --dtw プリセット名
    pub dtw_preset: &'static str,
}

/// 出典: https://huggingface.co/ggerganov/whisper.cpp (LFS oid, 2026-12-09)
pub const MODEL_CATALOG: &[ModelSpec] = &[
    ModelSpec {
        id: "large-v3-turbo-q5_0",
        label: "large-v3-turbo 量子化 q5_0（推奨）",
        file_name: "ggml-large-v3-turbo-q5_0.bin",
        size_bytes: 574_041_195,
        sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        dtw_preset: "large.v3.turbo",
    },
    ModelSpec {
        id: "large-v3-turbo",
        label: "large-v3-turbo fp16（高品質）",
        file_name: "ggml-large-v3-turbo.bin",
        size_bytes: 1_624_555_275,
        sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
        dtw_preset: "large.v3.turbo",
    },
    ModelSpec {
        id: "small",
        label: "small（軽量）",
        file_name: "ggml-small.bin",
        size_bytes: 487_601_967,
        sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        dtw_preset: "small",
    },
];

pub fn find_model(id: &str) -> Option<&'static ModelSpec> {
    MODEL_CATALOG.iter().find(|m| m.id == id)
}

/// VAD (発話区間検出) モデル。文字起こしの幻聴対策として 2 パス実行の
/// 1 パス目で発話区間だけを取り、2 パス目 (VAD なし) の cue を
/// その区間で絞る。VAD 有効時の t_dtw は除去区間ぶんずれるため、
/// 時刻は 2 パス目から取る (Mac 実測 2026-12-10)。
/// 出典: https://huggingface.co/ggml-org/whisper-vad (2026-12-10 取得・実測)
pub const VAD_MODEL: ModelSpec = ModelSpec {
    id: "silero-vad",
    label: "Silero VAD（発話区間検出）",
    file_name: "ggml-silero-v6.2.0.bin",
    size_bytes: 885_098,
    sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
    dtw_preset: "",
};

pub fn vad_model_url() -> String {
    format!(
        "https://huggingface.co/ggml-org/whisper-vad/resolve/main/{}",
        VAD_MODEL.file_name
    )
}

/// VAD モデルが検証済みの状態で存在するか。
pub fn vad_model_ready(models_dir: &Path) -> bool {
    let path = model_path(models_dir, &VAD_MODEL);
    match file_len(&path) {
        Some(len) if len == VAD_MODEL.size_bytes => {
            sha256_file_hex(&path).map(|h| h == VAD_MODEL.sha256).unwrap_or(false)
        }
        _ => false,
    }
}

pub fn model_url(spec: &ModelSpec) -> String {
    format!(
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/{}",
        spec.file_name
    )
}

pub fn model_path(models_dir: &Path, spec: &ModelSpec) -> PathBuf {
    models_dir.join(spec.file_name)
}

pub fn part_path(models_dir: &Path, spec: &ModelSpec) -> PathBuf {
    models_dir.join(format!("{}.part", spec.file_name))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub sha256: String,
    /// "missing" | "ready" | "partial"
    pub state: String,
    pub downloaded_bytes: u64,
}

fn file_len(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|m| m.len())
}

pub fn model_info(models_dir: &Path, spec: &ModelSpec) -> ModelInfo {
    let final_path = model_path(models_dir, spec);
    let part = part_path(models_dir, spec);
    let (state, downloaded) = match file_len(&final_path) {
        Some(len) if len == spec.size_bytes => ("ready".to_string(), len),
        Some(len) => ("partial".to_string(), len),
        None => match file_len(&part) {
            Some(len) if len > 0 => ("partial".to_string(), len),
            _ => ("missing".to_string(), 0),
        },
    };
    ModelInfo {
        id: spec.id.to_string(),
        label: spec.label.to_string(),
        file_name: spec.file_name.to_string(),
        size_bytes: spec.size_bytes,
        sha256: spec.sha256.to_string(),
        state,
        downloaded_bytes: downloaded,
    }
}

/// 再開用 Range ヘッダ値。既存バイト数が 0 なら None (最初から取得)。
pub fn range_header(existing_bytes: u64) -> Option<String> {
    if existing_bytes == 0 {
        None
    } else {
        Some(format!("bytes={}-", existing_bytes))
    }
}

/// レスポンスが Range を受け付けたか (206) どうかで追記開始位置を決める。
/// サーバが Range を無視して 200 を返したら 0 から書き直す。
pub fn resume_offset(existing_bytes: u64, status_is_partial: bool) -> u64 {
    if status_is_partial {
        existing_bytes
    } else {
        0
    }
}

#[cfg(test)]
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn sha256_file_hex(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{:02x}", b)).collect())
}

#[cfg(test)]
pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_hashes_are_well_formed() {
        for spec in MODEL_CATALOG {
            assert!(is_valid_sha256_hex(spec.sha256), "{}", spec.id);
            assert!(spec.size_bytes > 0);
            assert!(spec.file_name.ends_with(".bin"));
        }
        assert_eq!(MODEL_CATALOG[0].id, "large-v3-turbo-q5_0");
    }

    #[test]
    fn vad_model_spec_well_formed() {
        assert!(is_valid_sha256_hex(VAD_MODEL.sha256));
        assert!(VAD_MODEL.size_bytes > 0);
        assert!(vad_model_url().ends_with("ggml-silero-v6.2.0.bin"));
        let dir = std::env::temp_dir().join(format!("cinematic-vad-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!vad_model_ready(&dir));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn range_header_logic() {
        assert_eq!(range_header(0), None);
        assert_eq!(range_header(1234).as_deref(), Some("bytes=1234-"));
        assert_eq!(resume_offset(1234, true), 1234);
        assert_eq!(resume_offset(1234, false), 0);
    }

    #[test]
    fn sha256_known_vector() {
        // SHA-256("abc") の既知値
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(is_valid_sha256_hex(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        ));
        assert!(!is_valid_sha256_hex("xyz"));
    }

    #[test]
    fn model_info_states() {
        let dir = std::env::temp_dir().join(format!("cinematic-model-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let spec = &MODEL_CATALOG[2]; // small
        let info = model_info(&dir, spec);
        assert_eq!(info.state, "missing");
        assert_eq!(info.downloaded_bytes, 0);
        std::fs::write(part_path(&dir, spec), b"partial-data").unwrap();
        let info = model_info(&dir, spec);
        assert_eq!(info.state, "partial");
        assert_eq!(info.downloaded_bytes, 12);
        std::fs::remove_dir_all(&dir).ok();
    }
}
