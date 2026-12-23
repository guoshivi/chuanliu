//! Audio mixing engine (aligned with `p2vsdk_bin/audio.pyc:mix_bgm`).
//! Applies `loudnorm=I=-14:TP=-1.0:LRA=11` to BGM + optional ambient layers, encodes 128k AAC.

use crate::media::{probe_duration_sec, run_ffmpeg};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const LOUDNORM_CHAIN: &str = "loudnorm=I=-14:TP=-1.0:LRA=11";
pub const DEFAULT_AUDIO_BITRATE: &str = "128k";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioLayer {
    pub path: PathBuf,
    pub volume: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MixResult {
    pub output_path: String,
    pub layers_mixed: usize,
    pub duration_sec: Option<f64>,
}

pub fn mix_bgm(
    ffmpeg: &Path,
    ffprobe: Option<&Path>,
    input_video: &Path,
    output_video: &Path,
    bgm: Option<&AudioLayer>,
    ambient: Option<&AudioLayer>,
) -> Result<MixResult> {
    let mut layers: Vec<&AudioLayer> = Vec::new();
    if let Some(b) = bgm {
        if b.path.is_file() {
            layers.push(b);
        }
    }
    if let Some(a) = ambient {
        if a.path.is_file() {
            layers.push(a);
        }
    }
    if layers.is_empty() {
        bail!("No valid BGM or ambient audio file supplied");
    }

    let dur = probe_duration_sec(ffmpeg, ffprobe, input_video);
    let mut args: Vec<String> = vec![
        "-y".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-i".into(),
        input_video.to_string_lossy().to_string(),
    ];

    for layer in &layers {
        args.extend([
            "-stream_loop".into(),
            "-1".into(),
            "-i".into(),
            layer.path.to_string_lossy().to_string(),
        ]);
    }

    let mut chains: Vec<String> = Vec::new();
    let mut labels: Vec<String> = Vec::new();
    for (idx, layer) in layers.iter().enumerate() {
        let in_idx = idx + 1;
        let lbl = format!("[a{}]", idx);
        let fade_out = dur
            .map(|d| format!(",afade=t=out:st={:.2}:d=0.6", (d - 0.6).max(0.0)))
            .unwrap_or_default();
        chains.push(format!(
            "[{}:a]{},volume={:.3}{}[a{}]",
            in_idx,
            LOUDNORM_CHAIN,
            layer.volume.clamp(0.01, 2.0),
            fade_out,
            idx
        ));
        labels.push(lbl);
    }

    let final_filter = if labels.len() == 1 {
        format!("{};{}anull[aout]", chains.join(";"), labels[0])
    } else {
        format!(
            "{};{}amix=inputs={}:duration=shortest:normalize=0[aout]",
            chains.join(";"),
            labels.join(""),
            labels.len()
        )
    };

    if let Some(parent) = output_video.parent() {
        std::fs::create_dir_all(parent)?;
    }

    args.extend([
        "-filter_complex".into(),
        final_filter,
        "-map".into(),
        "0:v:0".into(),
        "-map".into(),
        "[aout]".into(),
        "-c:v".into(),
        "copy".into(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        DEFAULT_AUDIO_BITRATE.into(),
        "-shortest".into(),
        "-movflags".into(),
        "+faststart".into(),
        output_video.to_string_lossy().to_string(),
    ]);

    run_ffmpeg(ffmpeg, &args)?;
    Ok(MixResult {
        output_path: output_video.to_string_lossy().to_string(),
        layers_mixed: layers.len(),
        duration_sec: dur,
    })
}
