//! Multi-grid Mosaic Video Renderer (aligned with `DoubaoEXE/app/core/mosaic_render.pyc`).
//! Supports all 8 multi-grid layouts with independent per-cell camera motion, title/selling-point overlay, and BGM mixing.

use crate::media::{
    audio::{mix_bgm, AudioLayer},
    encode_video_args, escape_drawtext,
    p2v::{join_concat, join_xfade, SegmentPlan},
    probe_capabilities, run_ffmpeg,
};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct GridCell {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MosaicOptions {
    pub images: Vec<PathBuf>,
    pub output: PathBuf,
    pub layout: String, // auto | two_rows | two_cols | three_rows | big_top_three | big_top_two | top_two_bottom_one | left_full_right_two | two_by_two
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub scene_duration: f64,
    pub title: Option<String>,
    pub selling_point: Option<String>,
    pub bgm_path: Option<PathBuf>,
    pub bgm_volume: f32,
}

impl Default for MosaicOptions {
    fn default() -> Self {
        Self {
            images: vec![],
            output: PathBuf::from("mosaic.mp4"),
            layout: "auto".into(),
            width: 1080,
            height: 1920,
            fps: 30,
            bitrate_kbps: 5000,
            scene_duration: 3.0,
            title: None,
            selling_point: None,
            bgm_path: None,
            bgm_volume: 0.35,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MosaicRenderResult {
    pub output: String,
    pub layout: String,
    pub scenes: usize,
    pub encoder: String,
    pub mixed_audio: bool,
}

pub fn layout_cells(layout: &str, w: u32, h: u32, gap: u32) -> Vec<GridCell> {
    let g = gap;
    match layout {
        "two_rows" => {
            let rh = (h - g * 3) / 2;
            vec![
                GridCell { x: g, y: g, w: w - g * 2, h: rh },
                GridCell { x: g, y: g * 2 + rh, w: w - g * 2, h: rh },
            ]
        }
        "two_cols" => {
            let cw = (w - g * 3) / 2;
            vec![
                GridCell { x: g, y: g, w: cw, h: h - g * 2 },
                GridCell { x: g * 2 + cw, y: g, w: cw, h: h - g * 2 },
            ]
        }
        "three_rows" => {
            let rh = (h - g * 4) / 3;
            vec![
                GridCell { x: g, y: g, w: w - g * 2, h: rh },
                GridCell { x: g, y: g * 2 + rh, w: w - g * 2, h: rh },
                GridCell { x: g, y: g * 3 + rh * 2, w: w - g * 2, h: rh },
            ]
        }
        "big_top_two" => {
            let th = ((h - g * 3) as f64 * 0.58) as u32;
            let bh = h - g * 3 - th;
            let cw = (w - g * 3) / 2;
            vec![
                GridCell { x: g, y: g, w: w - g * 2, h: th },
                GridCell { x: g, y: g * 2 + th, w: cw, h: bh },
                GridCell { x: g * 2 + cw, y: g * 2 + th, w: cw, h: bh },
            ]
        }
        "big_top_three" => {
            let th = ((h - g * 3) as f64 * 0.58) as u32;
            let bh = h - g * 3 - th;
            let cw = (w - g * 4) / 3;
            vec![
                GridCell { x: g, y: g, w: w - g * 2, h: th },
                GridCell { x: g, y: g * 2 + th, w: cw, h: bh },
                GridCell { x: g * 2 + cw, y: g * 2 + th, w: cw, h: bh },
                GridCell { x: g * 3 + cw * 2, y: g * 2 + th, w: cw, h: bh },
            ]
        }
        "top_two_bottom_one" => {
            let th = ((h - g * 3) as f64 * 0.44) as u32;
            let bh = h - g * 3 - th;
            let cw = (w - g * 3) / 2;
            vec![
                GridCell { x: g, y: g, w: cw, h: th },
                GridCell { x: g * 2 + cw, y: g, w: cw, h: th },
                GridCell { x: g, y: g * 2 + th, w: w - g * 2, h: bh },
            ]
        }
        "left_full_right_two" => {
            let lw = ((w - g * 3) as f64 * 0.52) as u32;
            let rw = w - g * 3 - lw;
            let rh = (h - g * 3) / 2;
            vec![
                GridCell { x: g, y: g, w: lw, h: h - g * 2 },
                GridCell { x: g * 2 + lw, y: g, w: rw, h: rh },
                GridCell { x: g * 2 + lw, y: g * 2 + rh, w: rw, h: rh },
            ]
        }
        _ => {
            // two_by_two default
            let cw = (w - g * 3) / 2;
            let ch = (h - g * 3) / 2;
            vec![
                GridCell { x: g, y: g, w: cw, h: ch },
                GridCell { x: g * 2 + cw, y: g, w: cw, h: ch },
                GridCell { x: g, y: g * 2 + ch, w: cw, h: ch },
                GridCell { x: g * 2 + cw, y: g * 2 + ch, w: cw, h: ch },
            ]
        }
    }
}

pub fn render_mosaic(ffmpeg: &Path, ffprobe: Option<&Path>, opts: &MosaicOptions) -> Result<MosaicRenderResult> {
    if opts.images.len() < 2 {
        bail!("Mosaic mode requires at least 2 images");
    }
    let chosen_layout = if opts.layout == "auto" {
        match opts.images.len() {
            2 => "two_rows",
            3 => "big_top_two",
            _ => "two_by_two",
        }
        .to_string()
    } else {
        opts.layout.clone()
    };

    let cells = layout_cells(&chosen_layout, opts.width, opts.height, 8);
    let caps = probe_capabilities(ffmpeg, ffprobe)?;
    let enc_args = encode_video_args(&caps.recommended_encoder, opts.bitrate_kbps);
    let tmp = tempfile::tempdir()?;

    // Partition images into scenes (each scene fills all cells, cycling if needed)
    let scene_count = ((opts.images.len() + cells.len() - 1) / cells.len()).max(1);
    let mut scene_files = Vec::new();
    let mut plans = Vec::new();
    let frames = (opts.scene_duration * opts.fps as f64).round() as u32;

    for s_idx in 0..scene_count {
        let mut args: Vec<String> = vec!["-y".into(), "-hide_banner".into(), "-loglevel".into(), "error".into()];
        let mut filters: Vec<String> = vec![format!(
            "color=c=0x111111:s={}x{}:d={:.2}:r={}[base0]",
            opts.width, opts.height, opts.scene_duration, opts.fps
        )];

        for (c_idx, cell) in cells.iter().enumerate() {
            let img = &opts.images[(s_idx * cells.len() + c_idx) % opts.images.len()];
            args.extend([
                "-loop".into(),
                "1".into(),
                "-t".into(),
                format!("{:.2}", opts.scene_duration),
                "-i".into(),
                img.to_string_lossy().to_string(),
            ]);
            // Alternate zoom-in / zoom-out per cell for rich independent motion
            let z_expr = if (s_idx + c_idx) % 2 == 0 {
                format!("1.0+0.12*on/{}", frames.max(1))
            } else {
                format!("1.12-0.12*on/{}", frames.max(1))
            };
            filters.push(format!(
                "[{i}:v]scale={cw}:{ch}:force_original_aspect_ratio=increase,crop={cw}:{ch},\
                 zoompan=z='{z}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d={f}:s={cw}x{ch}:fps={fps}[cell{i}]",
                i = c_idx,
                cw = cell.w,
                ch = cell.h,
                z = z_expr,
                f = frames.max(1),
                fps = opts.fps
            ));
            filters.push(format!(
                "[base{i}][cell{i}]overlay={x}:{y}:shortest=1[base{next}]",
                i = c_idx,
                x = cell.x,
                y = cell.y,
                next = c_idx + 1
            ));
        }

        let mut last = format!("[base{}]", cells.len());
        let mut text_filters = Vec::new();
        if let Some(t) = opts.title.as_ref().filter(|s| !s.trim().is_empty()) {
            text_filters.push(format!(
                "drawtext=text='{}':fontcolor=white:fontsize=56:x=(w-text_w)/2:y=120:box=1:boxcolor=black@0.55:boxborderw=16",
                escape_drawtext(t)
            ));
        }
        if let Some(sp) = opts.selling_point.as_ref().filter(|s| !s.trim().is_empty()) {
            text_filters.push(format!(
                "drawtext=text='{}':fontcolor=0xFFE066:fontsize=42:x=(w-text_w)/2:y=h-220:box=1:boxcolor=black@0.55:boxborderw=14",
                escape_drawtext(sp)
            ));
        }
        if !text_filters.is_empty() {
            filters.push(format!("{}{}[vout]", last, text_filters.join(",")));
            last = "[vout]".to_string();
        }

        let scene_out = tmp.path().join(format!("scene_{:03}.mp4", s_idx));
        args.extend([
            "-filter_complex".into(),
            filters.join(";"),
            "-map".into(),
            last,
            "-t".into(),
            format!("{:.2}", opts.scene_duration),
        ]);
        args.extend(enc_args.clone());
        args.push(scene_out.to_string_lossy().to_string());
        run_ffmpeg(ffmpeg, &args)?;
        scene_files.push(scene_out);
        plans.push(SegmentPlan {
            index: s_idx,
            kind: "mosaic".into(),
            image_path: String::new(),
            duration_sec: opts.scene_duration,
            anim: chosen_layout.clone(),
            transition: "dissolve".into(),
            brightness: 0.0,
            contrast: 1.0,
            saturation: 1.0,
        });
    }

    let silent_out = tmp.path().join("mosaic_silent.mp4");
    if scene_files.len() == 1 {
        fs::copy(&scene_files[0], &silent_out)?;
    } else if caps.supports_xfade {
        if join_xfade(ffmpeg, &scene_files, &plans, 0.4, &enc_args, &silent_out).is_err() {
            join_concat(ffmpeg, &scene_files, &silent_out)?;
        }
    } else {
        join_concat(ffmpeg, &scene_files, &silent_out)?;
    }

    if let Some(parent) = opts.output.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let mixed_audio = if let Some(bgm) = opts.bgm_path.as_ref().filter(|p| p.is_file()) {
        let layer = AudioLayer {
            path: bgm.clone(),
            volume: opts.bgm_volume,
        };
        mix_bgm(ffmpeg, ffprobe, &silent_out, &opts.output, Some(&layer), None)?;
        true
    } else {
        fs::copy(&silent_out, &opts.output)?;
        false
    };

    Ok(MosaicRenderResult {
        output: opts.output.to_string_lossy().to_string(),
        layout: chosen_layout,
        scenes: scene_count,
        encoder: caps.recommended_encoder,
        mixed_audio,
    })
}
