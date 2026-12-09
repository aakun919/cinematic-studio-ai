// Cinematic Studio AI — Tauri バックエンド (Package 7b)
//
// コマンド:
// - list_models / download_model / cancel_download / delete_model
// - save_temp_wav / transcribe / cancel_transcribe
// 進捗は "model-download-progress" と "transcribe-progress" イベントで通知する。

mod models;
mod transcribe;

use futures_util::StreamExt;
use models::{
    find_model, model_info, model_path, model_url, part_path, resume_offset, ModelInfo,
    MODEL_CATALOG,
};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
struct AppState {
    /// モデル ID → ダウンロード中止フラグ
    download_cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// 実行中の whisper-cli 子プロセス (キャンセル用)
    transcribe_child: Arc<Mutex<Option<Child>>>,
    transcribe_cancelled: AtomicBool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    id: String,
    downloaded: u64,
    total: u64,
}

#[derive(Serialize, Clone)]
struct TranscribeProgress {
    percent: u32,
}

fn models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("アプリデータフォルダを取得できませんでした: {}", e))?
        .join("models");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("モデルフォルダを作成できませんでした: {}", e))?;
    Ok(dir)
}

fn temp_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("キャッシュフォルダを取得できませんでした: {}", e))?
        .join("transcribe-tmp");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("一時フォルダを作成できませんでした: {}", e))?;
    Ok(dir)
}

#[tauri::command]
fn list_models(app: AppHandle) -> Result<Vec<ModelInfo>, String> {
    let dir = models_dir(&app)?;
    Ok(MODEL_CATALOG
        .iter()
        .map(|spec| model_info(&dir, spec))
        .collect())
}

#[tauri::command]
async fn download_model(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let spec = find_model(&id).ok_or_else(|| format!("不明なモデルです: {}", id))?;
    let dir = models_dir(&app)?;
    let final_path = model_path(&dir, spec);
    let part = part_path(&dir, spec);

    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut map = state.download_cancels.lock().unwrap();
        if map.contains_key(&id) {
            return Err("このモデルはすでにダウンロード中です".to_string());
        }
        map.insert(id.clone(), cancel.clone());
    }
    let result = download_model_inner(&app, spec, &final_path, &part, &cancel).await;
    state.download_cancels.lock().unwrap().remove(&id);
    result
}

async fn download_model_inner(
    app: &AppHandle,
    spec: &'static models::ModelSpec,
    final_path: &PathBuf,
    part: &PathBuf,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let existing = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    let client = reqwest::Client::builder()
        .build()
        .map_err(|e| format!("通信の初期化に失敗しました: {}", e))?;
    let mut req = client.get(model_url(spec));
    if let Some(range) = models::range_header(existing) {
        req = req.header(reqwest::header::RANGE, range);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("モデルサーバへ接続できませんでした: {}", e))?;
    if !resp.status().is_success() && resp.status().as_u16() != 206 {
        return Err(format!(
            "モデルのダウンロードに失敗しました (HTTP {})",
            resp.status()
        ));
    }
    let offset = resume_offset(existing, resp.status().as_u16() == 206);
    let total = spec.size_bytes;

    let mut file = if offset > 0 {
        std::fs::OpenOptions::new()
            .append(true)
            .open(part)
            .map_err(|e| format!("一時ファイルを開けませんでした: {}", e))?
    } else {
        std::fs::File::create(part)
            .map_err(|e| format!("一時ファイルを作成できませんでした: {}", e))?
    };

    let mut downloaded = offset;
    let mut last_emit = downloaded;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err("ダウンロードをキャンセルしました（再開できます）".to_string());
        }
        let chunk = chunk.map_err(|e| format!("ダウンロード中に通信が切れました: {}", e))?;
        file.write_all(&chunk)
            .map_err(|e| format!("ファイルへの書き込みに失敗しました: {}", e))?;
        downloaded += chunk.len() as u64;
        if downloaded - last_emit >= 1_000_000 || downloaded >= total {
            last_emit = downloaded;
            let _ = app.emit(
                "model-download-progress",
                DownloadProgress {
                    id: spec.id.to_string(),
                    downloaded,
                    total,
                },
            );
        }
    }
    drop(file);

    let actual = models::sha256_file_hex(part)
        .map_err(|e| format!("ダウンロード結果を検証できませんでした: {}", e))?;
    if actual != spec.sha256 {
        let _ = std::fs::remove_file(part);
        return Err("ダウンロードしたモデルの検証に失敗しました。再度お試しください".to_string());
    }
    std::fs::rename(part, final_path)
        .map_err(|e| format!("モデルファイルの配置に失敗しました: {}", e))?;
    let _ = app.emit(
        "model-download-progress",
        DownloadProgress {
            id: spec.id.to_string(),
            downloaded: total,
            total,
        },
    );
    Ok(())
}

#[tauri::command]
fn cancel_download(state: State<'_, AppState>, id: String) {
    if let Some(flag) = state.download_cancels.lock().unwrap().get(&id) {
        flag.store(true, Ordering::SeqCst);
    }
}

#[tauri::command]
fn delete_model(app: AppHandle, id: String) -> Result<(), String> {
    let spec = find_model(&id).ok_or_else(|| format!("不明なモデルです: {}", id))?;
    let dir = models_dir(&app)?;
    let final_path = model_path(&dir, spec);
    let part = part_path(&dir, spec);
    if final_path.exists() {
        std::fs::remove_file(&final_path)
            .map_err(|e| format!("モデルを削除できませんでした: {}", e))?;
    }
    if part.exists() {
        let _ = std::fs::remove_file(&part);
    }
    Ok(())
}

#[tauri::command]
fn save_temp_wav(app: AppHandle, bytes: Vec<u8>) -> Result<String, String> {
    let dir = temp_dir(&app)?;
    // 古い一時ファイルを掃除する
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    let name = format!(
        "cinematic-{}-{}.wav",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let path = dir.join(name);
    std::fs::write(&path, &bytes).map_err(|e| format!("一時WAVを書き出せませんでした: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
async fn transcribe(
    app: AppHandle,
    state: State<'_, AppState>,
    wav_path: String,
    model_id: String,
    language: String,
) -> Result<String, String> {
    let spec = find_model(&model_id).ok_or_else(|| format!("不明なモデルです: {}", model_id))?;
    let dir = models_dir(&app)?;
    let mpath = model_path(&dir, spec);
    if !mpath.exists() {
        return Err(
            "文字起こしモデルが未ダウンロードです。モデル管理からダウンロードしてください"
                .to_string(),
        );
    }
    let wav_bytes =
        std::fs::read(&wav_path).map_err(|e| format!("一時WAVを読めませんでした: {}", e))?;
    let duration_sec = transcribe::wav_duration_sec(&wav_bytes).unwrap_or(0.0);
    let out_base = format!("{}.out", wav_path);
    let out_json = format!("{}.json", out_base);

    let sidecar = transcribe::resolve_sidecar_path();
    let args = transcribe::whisper_args(
        &mpath.to_string_lossy(),
        &wav_path,
        &language,
        spec.dtw_preset,
        &out_base,
        transcribe::thread_count(),
    );

    state.transcribe_cancelled.store(false, Ordering::SeqCst);
    let child_handle = state.transcribe_child.clone();
    let app_clone = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_whisper_cli(&app_clone, &child_handle, &sidecar, &args, duration_sec)
    })
    .await
    .map_err(|e| format!("文字起こしタスクが異常終了しました: {}", e))?;

    let _ = std::fs::remove_file(&wav_path);
    match result {
        Ok(()) => {
            let text = std::fs::read_to_string(&out_json)
                .map_err(|e| format!("文字起こし結果を読めませんでした: {}", e))?;
            let _ = std::fs::remove_file(&out_json);
            Ok(text)
        }
        Err(msg) => {
            let _ = std::fs::remove_file(&out_json);
            Err(msg)
        }
    }
}

fn run_whisper_cli(
    app: &AppHandle,
    child_handle: &Arc<Mutex<Option<Child>>>,
    sidecar: &PathBuf,
    args: &[String],
    duration_sec: f64,
) -> Result<(), String> {
    let mut child = Command::new(sidecar)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            format!(
                "文字起こしエンジン (whisper-cli) を起動できませんでした: {}。サイドカーの配置を確認してください",
                e
            )
        })?;

    let stderr = child.stderr.take();
    let stdout = child.stdout.take();
    *child_handle.lock().unwrap() = Some(child);

    let (tx, rx) = std::sync::mpsc::channel::<String>();
    if let Some(err) = stderr {
        let tx2 = tx.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                let _ = tx2.send(line);
            }
        });
    }
    if let Some(out) = stdout {
        let tx3 = tx.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                let _ = tx3.send(line);
            }
        });
    }
    drop(tx);

    let mut last_percent: u32 = 0;
    let status = loop {
        match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(line) => {
                let percent = transcribe::parse_progress_percent(&line).or_else(|| {
                    transcribe::parse_segment_end_sec(&line)
                        .and_then(|end| transcribe::percent_from_segment(end, duration_sec))
                });
                if let Some(p) = percent {
                    if p > last_percent {
                        last_percent = p;
                        let _ = app.emit("transcribe-progress", TranscribeProgress { percent: p });
                    }
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {}
        }
        let mut guard = child_handle.lock().unwrap();
        match guard.as_mut() {
            Some(child) => match child.try_wait() {
                Ok(Some(status)) => {
                    *guard = None;
                    break status;
                }
                Ok(None) => continue,
                Err(e) => {
                    *guard = None;
                    return Err(format!("文字起こしプロセスの監視に失敗しました: {}", e));
                }
            },
            None => {
                // cancel_transcribe が子プロセスを終了させた
                return Err("文字起こしをキャンセルしました".to_string());
            }
        }
    };

    if status.success() {
        let _ = app.emit("transcribe-progress", TranscribeProgress { percent: 100 });
        Ok(())
    } else {
        Err(format!(
            "文字起こしエンジンがエラーで終了しました (終了コード {})",
            status
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "不明".to_string())
        ))
    }
}

#[tauri::command]
fn cancel_transcribe(state: State<'_, AppState>) {
    state.transcribe_cancelled.store(true, Ordering::SeqCst);
    let mut guard = state.transcribe_child.lock().unwrap();
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            list_models,
            download_model,
            cancel_download,
            delete_model,
            save_temp_wav,
            transcribe,
            cancel_transcribe
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
