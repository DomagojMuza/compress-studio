use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_shell::process::{Command, CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use walkdir::WalkDir;

pub const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "tif", "tiff", "avif",
];
pub const VIDEO_EXTS: &[&str] = &[
    "mp4", "mov", "mkv", "avi", "webm", "m4v", "flv", "wmv", "mpg", "mpeg", "ts", "3gp",
];

/// Shared state used to cancel an in-flight job and keep a handle to the
/// currently running ffmpeg child so it can be killed.
#[derive(Default)]
pub struct AppState {
    pub cancel: AtomicBool,
    pub child: Mutex<Option<CommandChild>>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImageSettings {
    pub quality: u8,    // 1..100, higher = better quality / bigger file
    pub format: String, // keep | jpeg | png | webp
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoSettings {
    pub crf: u8,           // 0..51, lower = better quality / bigger file
    pub preset: String,    // ultrafast..veryslow (x264)
    pub remove_audio: bool,
    pub format: String,    // keep | mp4 | webm
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub inputs: Vec<String>,
    pub output_dir: String,
    pub recursive: bool,
    pub copy_unsupported: bool,
    /// Files the user chose to pass through verbatim (copy, don't compress).
    #[serde(default)]
    pub copy_only: Vec<String>,
    pub image: ImageSettings,
    pub video: VideoSettings,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub kind: String, // image | video | other
    pub size: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub index: usize,
    pub total: usize,
    pub file: String,
    pub status: String, // processing | done | copied | skipped | error
    pub percent: f64,   // 0..100 while processing, -1 when unknown
    pub orig_size: u64,
    pub new_size: u64,
    pub message: Option<String>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct JobSummary {
    pub total: usize,
    pub compressed: usize,
    pub copied: usize,
    pub skipped: usize,
    pub errors: usize,
    pub orig_bytes: u64,
    pub new_bytes: u64,
    pub cancelled: bool,
}

fn kind_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some(e) => {
            let e = e.to_ascii_lowercase();
            if IMAGE_EXTS.contains(&e.as_str()) {
                "image"
            } else if VIDEO_EXTS.contains(&e.as_str()) {
                "video"
            } else {
                "other"
            }
        }
        None => "other",
    }
}

/// Expand the user's selection (files and/or folders) into concrete
/// (source, relative-output) pairs. Folders keep their internal structure
/// under a top folder named after the dropped directory.
fn collect_tasks(inputs: &[String], recursive: bool) -> Vec<(PathBuf, PathBuf)> {
    let mut tasks = Vec::new();
    for input in inputs {
        let p = PathBuf::from(input);
        if p.is_dir() {
            let base = p
                .file_name()
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("folder"));
            let walker = WalkDir::new(&p).min_depth(1);
            let walker = if recursive { walker } else { walker.max_depth(1) };
            for entry in walker.into_iter().filter_map(|e| e.ok()) {
                if entry.file_type().is_file() {
                    if let Ok(rel) = entry.path().strip_prefix(&p) {
                        tasks.push((entry.path().to_path_buf(), base.join(rel)));
                    }
                }
            }
        } else if p.is_file() {
            let name = p
                .file_name()
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("file"));
            tasks.push((p.clone(), name));
        }
    }
    tasks
}

fn target_ext(src: &Path, kind: &str, image: &ImageSettings, video: &VideoSettings) -> String {
    let src_ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match kind {
        "image" => match image.format.as_str() {
            "jpeg" => "jpg".into(),
            "png" => "png".into(),
            "webp" => "webp".into(),
            _ => src_ext,
        },
        "video" => match video.format.as_str() {
            "mp4" => "mp4".into(),
            "webm" => "webm".into(),
            _ => src_ext,
        },
        _ => src_ext,
    }
}

fn image_args(src: &str, out: &str, out_ext: &str, s: &ImageSettings) -> Vec<String> {
    let mut a: Vec<String> = vec!["-y".into(), "-i".into(), src.into()];
    let q = s.quality.clamp(1, 100);
    match out_ext {
        "jpg" | "jpeg" => {
            // ffmpeg mjpeg quality scale is 2 (best) .. 31 (worst)
            let scale = (2.0 + (100 - q) as f64 * 29.0 / 100.0).round() as i32;
            a.extend(["-qscale:v".into(), scale.clamp(2, 31).to_string()]);
        }
        "webp" => {
            a.extend([
                "-quality".into(),
                q.to_string(),
                "-compression_level".into(),
                "6".into(),
            ]);
        }
        "png" => {
            // PNG is lossless; max zlib compression is the meaningful knob.
            a.extend(["-compression_level".into(), "9".into()]);
        }
        _ => {}
    }
    a.push(out.into());
    a
}

fn video_args(src: &str, out: &str, out_ext: &str, s: &VideoSettings) -> Vec<String> {
    let mut a: Vec<String> = vec!["-y".into(), "-i".into(), src.into()];
    let crf = s.crf.clamp(0, 51);
    let webm = out_ext == "webm";

    if webm {
        a.extend([
            "-c:v".into(),
            "libvpx-vp9".into(),
            "-b:v".into(),
            "0".into(),
            "-crf".into(),
            crf.to_string(),
        ]);
    } else {
        a.extend([
            "-c:v".into(),
            "libx264".into(),
            "-crf".into(),
            crf.to_string(),
            "-preset".into(),
            s.preset.clone(),
            "-pix_fmt".into(),
            "yuv420p".into(),
        ]);
    }

    if s.remove_audio {
        a.push("-an".into());
    } else if webm {
        a.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), "128k".into()]);
    } else {
        a.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "128k".into()]);
    }

    // Machine-readable progress on stdout so we can report a percentage.
    a.extend(["-progress".into(), "pipe:1".into(), "-nostats".into()]);
    a.push(out.into());
    a
}

fn emit(
    app: &AppHandle,
    index: usize,
    total: usize,
    file: &str,
    status: &str,
    percent: f64,
    orig: u64,
    new: u64,
    msg: Option<String>,
) {
    let _ = app.emit(
        "progress",
        Progress {
            index,
            total,
            file: file.to_string(),
            status: status.to_string(),
            percent,
            orig_size: orig,
            new_size: new,
            message: msg,
        },
    );
}

fn last_line(s: &str) -> String {
    s.lines()
        .rev()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("ffmpeg failed")
        .to_string()
}

/// Resolve a runnable ffmpeg/ffprobe command. Prefers the binary shipped next
/// to the app (Tauri sidecar); if that file is missing (e.g. the user copied
/// only the .exe, or antivirus removed it) falls back to one found on PATH.
fn tool_command(app: &AppHandle, name: &str) -> Result<Command, String> {
    let beside_exe = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join(format!("{name}{}", std::env::consts::EXE_SUFFIX))))
        .map(|p| p.exists())
        .unwrap_or(false);

    if beside_exe {
        app.shell().sidecar(name).map_err(|e| diagnose(name, &e.to_string()))
    } else {
        // Not bundled next to us in this run — try a system install.
        Ok(app.shell().command(name))
    }
}

/// Turn a raw spawn failure into something a non-technical user can act on.
fn diagnose(name: &str, raw: &str) -> String {
    let dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let exists = dir.as_ref().map(|d| d.join(&file).exists()).unwrap_or(false);
    let loc = dir.map(|d| d.display().to_string()).unwrap_or_default();
    if exists {
        format!("{name} is present but could not start — it is likely blocked by antivirus or Windows SmartScreen. Allow it and try again. ({raw})")
    } else {
        format!("{name} was not found next to the app (\"{loc}\") and none is installed on the system. Install Compress Studio with the installer (do not copy just the .exe), and allow it in antivirus. ({raw})")
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResult {
    pub temp_path: String,
    pub orig_size: u64,
    pub new_size: u64,
}

/// Compress a single image to a throwaway temp file for the live preview.
#[tauri::command]
pub async fn preview_compress(
    app: AppHandle,
    path: String,
    image: ImageSettings,
) -> Result<PreviewResult, String> {
    let src = PathBuf::from(&path);
    if kind_of(&src) != "image" {
        return Err("Preview is only available for images".into());
    }
    let src_ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    let ext = match image.format.as_str() {
        "jpeg" => "jpg".to_string(),
        "png" => "png".to_string(),
        "webp" => "webp".to_string(),
        _ => src_ext,
    };

    // One reused temp dir; clear it each call so files don't pile up.
    let dir = std::env::temp_dir().join("compress-studio-preview");
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let _ = std::fs::remove_file(e.path());
        }
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let out = dir.join(format!("p{stamp}.{ext}"));
    let out_str = out.to_string_lossy().to_string();

    let args = image_args(&path, &out_str, &ext, &image);
    let cmd = tool_command(&app, "ffmpeg")?;
    let output = cmd
        .args(args)
        .output()
        .await
        .map_err(|e| diagnose("ffmpeg", &e.to_string()))?;
    if !output.status.success() {
        return Err(last_line(&String::from_utf8_lossy(&output.stderr)));
    }

    Ok(PreviewResult {
        orig_size: std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0),
        new_size: std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0),
        temp_path: out_str,
    })
}

/// Frontend self-check on startup: confirms ffmpeg can actually run here.
#[tauri::command]
pub async fn check_ffmpeg(app: AppHandle) -> Result<String, String> {
    let cmd = tool_command(&app, "ffmpeg")?;
    match cmd.args(["-version"]).output().await {
        Ok(out) if out.status.success() => Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()
            .unwrap_or("ffmpeg ready")
            .to_string()),
        Ok(out) => Err(diagnose(
            "ffmpeg",
            String::from_utf8_lossy(&out.stderr)
                .lines()
                .next()
                .unwrap_or("non-zero exit"),
        )),
        Err(e) => Err(diagnose("ffmpeg", &e.to_string())),
    }
}

async fn probe_duration(app: &AppHandle, src: &str) -> f64 {
    if let Ok(cmd) = tool_command(app, "ffprobe") {
        if let Ok(output) = cmd
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=nokey=1:noprint_wrappers=1",
                src,
            ])
            .output()
            .await
        {
            if let Ok(text) = String::from_utf8(output.stdout) {
                return text.trim().parse::<f64>().unwrap_or(0.0);
            }
        }
    }
    0.0
}

#[allow(clippy::too_many_arguments)]
async fn run_ffmpeg(
    app: &AppHandle,
    st: &AppState,
    args: Vec<String>,
    index: usize,
    total: usize,
    fname: &str,
    orig_size: u64,
    duration: f64,
) -> Result<(), String> {
    let cmd = tool_command(app, "ffmpeg")?;
    let (mut rx, child) = cmd.args(args).spawn().map_err(|e| diagnose("ffmpeg", &e.to_string()))?;
    *st.child.lock().unwrap() = Some(child);

    let mut err_tail = String::new();

    while let Some(event) = rx.recv().await {
        if st.cancel.load(Ordering::SeqCst) {
            if let Some(c) = st.child.lock().unwrap().take() {
                let _ = c.kill();
            }
            return Err("cancelled".into());
        }
        match event {
            CommandEvent::Stdout(bytes) => {
                if duration > 0.0 {
                    let text = String::from_utf8_lossy(&bytes);
                    for line in text.lines() {
                        // both keys are reported in microseconds by ffmpeg
                        let micros = line
                            .strip_prefix("out_time_us=")
                            .or_else(|| line.strip_prefix("out_time_ms="))
                            .and_then(|v| v.trim().parse::<f64>().ok());
                        if let Some(us) = micros {
                            let pct = ((us / 1_000_000.0) / duration * 100.0).clamp(0.0, 99.0);
                            emit(app, index, total, fname, "processing", pct, orig_size, 0, None);
                        }
                    }
                }
            }
            CommandEvent::Stderr(bytes) => {
                err_tail.push_str(&String::from_utf8_lossy(&bytes));
                if err_tail.len() > 4000 {
                    let cut = err_tail.len() - 4000;
                    err_tail.drain(0..cut);
                }
            }
            CommandEvent::Terminated(payload) => {
                st.child.lock().unwrap().take();
                return if payload.code == Some(0) {
                    Ok(())
                } else {
                    Err(last_line(&err_tail))
                };
            }
            _ => {}
        }
    }

    st.child.lock().unwrap().take();
    Ok(())
}

/// Resolve a selection into a flat list of files with type + size, for the UI.
#[tauri::command]
pub fn inspect_paths(paths: Vec<String>, recursive: bool) -> Vec<FileEntry> {
    collect_tasks(&paths, recursive)
        .into_iter()
        .map(|(src, _)| {
            let size = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
            FileEntry {
                name: src
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string(),
                kind: kind_of(&src).to_string(),
                path: src.to_string_lossy().to_string(),
                size,
            }
        })
        .collect()
}

#[tauri::command]
pub fn cancel_job(state: State<'_, AppState>) {
    state.cancel.store(true, Ordering::SeqCst);
    if let Some(c) = state.child.lock().unwrap().take() {
        let _ = c.kill();
    }
}

#[tauri::command]
pub async fn run_job(
    app: AppHandle,
    state: State<'_, AppState>,
    job: Job,
) -> Result<JobSummary, String> {
    state.cancel.store(false, Ordering::SeqCst);
    let st: &AppState = &state;

    let tasks = collect_tasks(&job.inputs, job.recursive);
    let copy_only: HashSet<&str> = job.copy_only.iter().map(|s| s.as_str()).collect();
    let total = tasks.len();
    let out_root = PathBuf::from(&job.output_dir);
    let mut summary = JobSummary {
        total,
        ..Default::default()
    };

    if total == 0 {
        return Ok(summary);
    }
    std::fs::create_dir_all(&out_root).map_err(|e| e.to_string())?;

    for (index, (src, rel)) in tasks.into_iter().enumerate() {
        if st.cancel.load(Ordering::SeqCst) {
            summary.cancelled = true;
            break;
        }

        let kind = kind_of(&src);
        let fname = src
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();
        let orig_size = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);

        emit(
            &app,
            index,
            total,
            &fname,
            "processing",
            if kind == "video" { 0.0 } else { -1.0 },
            orig_size,
            0,
            None,
        );

        // Files the user un-checked are passed through verbatim, never encoded.
        let force_copy = copy_only.contains(src.to_string_lossy().as_ref());
        let recompress = !force_copy && kind != "other";

        // Build the output path, swapping the extension only when re-encoding.
        let mut out_path = out_root.join(&rel);
        let out_ext = target_ext(&src, kind, &job.image, &job.video);
        if recompress {
            out_path.set_extension(&out_ext);
        }
        if let Some(parent) = out_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }

        // ── copy verbatim (unsupported, or user opted out of compression) ───
        if !recompress {
            // Only unsupported files respect the "copy unsupported" toggle;
            // an explicit copy-only choice always copies.
            if kind == "other" && !force_copy && !job.copy_unsupported {
                summary.skipped += 1;
                emit(&app, index, total, &fname, "skipped", 100.0, orig_size, 0, None);
                continue;
            }
            match std::fs::copy(&src, &out_path) {
                Ok(_) => {
                    summary.copied += 1;
                    summary.orig_bytes += orig_size;
                    summary.new_bytes += orig_size;
                    emit(&app, index, total, &fname, "copied", 100.0, orig_size, orig_size, None);
                }
                Err(e) => {
                    summary.errors += 1;
                    emit(&app, index, total, &fname, "error", 100.0, orig_size, 0, Some(e.to_string()));
                }
            }
            continue;
        }

        // ── image / video via ffmpeg ───────────────────────────────────────
        // Avoid encoding in place (would clobber the input mid-read).
        let same_as_src = out_path == src;
        let write_path = if same_as_src {
            out_path.with_extension(format!("__cs_tmp__.{}", out_ext))
        } else {
            out_path.clone()
        };
        let write_str = write_path.to_string_lossy().to_string();
        let src_str = src.to_string_lossy().to_string();

        let (args, duration) = if kind == "image" {
            (image_args(&src_str, &write_str, &out_ext, &job.image), 0.0)
        } else {
            let d = probe_duration(&app, &src_str).await;
            (video_args(&src_str, &write_str, &out_ext, &job.video), d)
        };

        match run_ffmpeg(&app, st, args, index, total, &fname, orig_size, duration).await {
            Ok(()) => {
                if same_as_src {
                    let _ = std::fs::rename(&write_path, &out_path);
                }
                let new_size = std::fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                summary.compressed += 1;
                summary.orig_bytes += orig_size;
                summary.new_bytes += new_size;
                emit(&app, index, total, &fname, "done", 100.0, orig_size, new_size, None);
            }
            Err(e) => {
                let _ = std::fs::remove_file(&write_path);
                if e == "cancelled" {
                    summary.cancelled = true;
                    break;
                }
                summary.errors += 1;
                emit(&app, index, total, &fname, "error", 100.0, orig_size, 0, Some(e));
            }
        }
    }

    Ok(summary)
}
