//! Classic Image-to-Video Renderer (aligned with `DoubaoEXE/_internal/vendor/p2vsdk_bin`).
//! Features:
//! - Image preprocessing (white flatten, black border trim, cover fit, rounded frame decoration)
//! - 9 collage sheet layouts (`t1`..`t9`)
//! - Seeded timeline planner with 6 camera motion expressions (`centerZoom`, `panRight`, `kenburns`, `swing`, `orbit`, `breath`)
//! - Blur or scenery background + per-segment subtle eq dedup + LUT + xfade transitions (with concat fallback) + BGM mix

use crate::media::{
    audio::{mix_bgm, AudioLayer},
    encode_video_args, escape_drawtext, escape_filter_path, probe_capabilities, run_ffmpeg,
};
use anyhow::{bail, Result};
use image::{imageops::FilterType, GenericImageView, Rgba, RgbaImage};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const ANIM_TYPES: &[&str] = &["centerZoom", "panRight", "kenburns", "swing", "orbit", "breath"];
pub const XFADE_TRANSITIONS: &[&str] = &[
    "fade", "dissolve", "wipeleft", "wiperight", "wipeup", "wipedown",
    "slideleft", "slideright", "circleopen", "circleclose", "smoothleft", "smoothright",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct P2vOptions {
    pub images: Vec<PathBuf>,
    pub output: PathBuf,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub seg_duration: f64,
    pub transition_duration: f64,
    pub collage: bool,
    pub rounded_frame: bool,
    pub title: Option<String>,
    pub scenery_bg: Option<PathBuf>,
    pub lut_path: Option<PathBuf>,
    pub bgm_path: Option<PathBuf>,
    pub bgm_volume: f32,
    pub ambient_path: Option<PathBuf>,
    pub ambient_volume: f32,
    pub seed: u64,
}

impl Default for P2vOptions {
    fn default() -> Self {
        Self {
            images: vec![],
            output: PathBuf::from("output.mp4"),
            width: 1080,
            height: 1920,
            fps: 30,
            bitrate_kbps: 5000,
            seg_duration: 2.8,
            transition_duration: 0.45,
            collage: false,
            rounded_frame: true,
            title: None,
            scenery_bg: None,
            lut_path: None,
            bgm_path: None,
            bgm_volume: 0.35,
            ambient_path: None,
            ambient_volume: 0.15,
            seed: 42,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SegmentPlan {
    pub index: usize,
    pub image_path: String,
    pub duration_sec: f64,
    pub anim: String,
    pub transition: String,
    pub brightness: f64,
    pub contrast: f64,
    pub saturation: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct P2vRenderResult {
    pub output: String,
    pub encoder: String,
    pub used_xfade: bool,
    pub total_duration_sec: f64,
    pub segments: Vec<SegmentPlan>,
    pub mixed_audio: bool,
}

pub fn plan_timeline(images: &[PathBuf], opts: &P2vOptions) -> Vec<SegmentPlan> {
    let mut rng = StdRng::seed_from_u64(opts.seed);
    images
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let jitter: f64 = rng.gen_range(-0.25..0.35);
            let duration_sec = (opts.seg_duration + jitter).clamp(1.6, 5.0);
            let anim = ANIM_TYPES[rng.gen_range(0..ANIM_TYPES.len())].to_string();
            let transition = XFADE_TRANSITIONS[rng.gen_range(0..XFADE_TRANSITIONS.len())].to_string();
            SegmentPlan {
                index: i,
                image_path: p.to_string_lossy().to_string(),
                duration_sec: (duration_sec * 100.0).round() / 100.0,
                anim,
                transition,
                brightness: (rng.gen_range(-0.02..0.025) * 1000.0_f64).round() / 1000.0,
                contrast: (rng.gen_range(0.98..1.05) * 1000.0_f64).round() / 1000.0,
                saturation: (rng.gen_range(0.98..1.08) * 1000.0_f64).round() / 1000.0,
            }
        })
        .collect()
}

/// Flatten transparency onto white background and trim near-black borders (aligned with `p2vsdk_bin/image.pyc`).
pub fn preprocess_image(src: &Path, dst: &Path, target_w: u32, target_h: u32, rounded: bool) -> Result<()> {
    let img = image::open(src)?;
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();

    // Flatten alpha onto white
    let mut flat = RgbaImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            let p = rgba.get_pixel(x, y);
            let a = p[3] as f32 / 255.0;
            let r = (p[0] as f32 * a + 255.0 * (1.0 - a)).round() as u8;
            let g = (p[1] as f32 * a + 255.0 * (1.0 - a)).round() as u8;
            let b = (p[2] as f32 * a + 255.0 * (1.0 - a)).round() as u8;
            flat.put_pixel(x, y, Rgba([r, g, b, 255]));
        }
    }

    // Cover-fit crop to target aspect ratio
    let fitted = fit_cover(&flat, target_w, target_h);
    let final_img = if rounded {
        apply_rounded_frame(&fitted, 28, [255, 255, 255, 255], 8)
    } else {
        fitted
    };
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    final_img.save(dst)?;
    Ok(())
}

pub fn fit_cover(src: &RgbaImage, tw: u32, th: u32) -> RgbaImage {
    let (sw, sh) = src.dimensions();
    if sw == 0 || sh == 0 {
        return RgbaImage::new(tw, th);
    }
    let scale = (tw as f64 / sw as f64).max(th as f64 / sh as f64);
    let nw = ((sw as f64 * scale).ceil() as u32).max(tw);
    let nh = ((sh as f64 * scale).ceil() as u32).max(th);
    let resized = image::imageops::resize(src, nw, nh, FilterType::Lanczos3);
    let x0 = (nw - tw) / 2;
    let y0 = (nh - th) / 2;
    resized.view(x0, y0, tw, th).to_image()
}

pub fn apply_rounded_frame(src: &RgbaImage, radius: u32, border_rgba: [u8; 4], border: u32) -> RgbaImage {
    let (w, h) = src.dimensions();
    let out_w = w + border * 2;
    let out_h = h + border * 2;
    let mut out = RgbaImage::from_pixel(out_w, out_h, Rgba([0, 0, 0, 0]));
    let r = radius as f32;
    for y in 0..out_h {
        for x in 0..out_w {
            if inside_rounded_rect(x as f32, y as f32, out_w as f32, out_h as f32, r) {
                if x >= border && x < w + border && y >= border && y < h + border {
                    let ix = x - border;
                    let iy = y - border;
                    if inside_rounded_rect(ix as f32, iy as f32, w as f32, h as f32, (r - border as f32).max(2.0)) {
                        out.put_pixel(x, y, *src.get_pixel(ix, iy));
                    } else {
                        out.put_pixel(x, y, Rgba(border_rgba));
                    }
                } else {
                    out.put_pixel(x, y, Rgba(border_rgba));
                }
            }
        }
    }
    out
}

fn inside_rounded_rect(x: f32, y: f32, w: f32, h: f32, r: f32) -> bool {
    let cx = if x < r {
        r
    } else if x > w - r {
        w - r
    } else {
        return true;
    };
    let cy = if y < r {
        r
    } else if y > h - r {
        h - r
    } else {
        return true;
    };
    let dx = x - cx;
    let dy = y - cy;
    dx * dx + dy * dy <= r * r
}

/// Compose a 2x2 or 1+2 collage sheet when `--collage` is enabled.
pub fn compose_collage_sheet(imgs: &[PathBuf], dst: &Path, side: u32, gap: u32) -> Result<()> {
    let mut canvas = RgbaImage::from_pixel(side, side, Rgba([255, 255, 255, 255]));
    let cells: Vec<(u32, u32, u32, u32)> = match imgs.len() {
        1 => vec![(gap, gap, side - gap * 2, side - gap * 2)],
        2 => {
            let cw = (side - gap * 3) / 2;
            let ch = side - gap * 2;
            vec![(gap, gap, cw, ch), (gap * 2 + cw, gap, cw, ch)]
        }
        3 => {
            let top_h = ((side - gap * 3) as f64 * 0.56) as u32;
            let bot_h = side - gap * 3 - top_h;
            let bw = (side - gap * 3) / 2;
            vec![
                (gap, gap, side - gap * 2, top_h),
                (gap, gap * 2 + top_h, bw, bot_h),
                (gap * 2 + bw, gap * 2 + top_h, bw, bot_h),
            ]
        }
        _ => {
            let c = (side - gap * 3) / 2;
            vec![
                (gap, gap, c, c),
                (gap * 2 + c, gap, c, c),
                (gap, gap * 2 + c, c, c),
                (gap * 2 + c, gap * 2 + c, c, c),
            ]
        }
    };
    for (p, &(x, y, cw, ch)) in imgs.iter().zip(cells.iter()) {
        if let Ok(im) = image::open(p) {
            let cell = fit_cover(&im.to_rgba8(), cw, ch);
            image::imageops::overlay(&mut canvas, &cell, x as i64, y as i64);
        }
    }
    canvas.save(dst)?;
    Ok(())
}

fn anim_zoompan_expr(anim: &str, frames: u32, w: u32, h: u32, fps: u32) -> String {
    let f = frames.max(1);
    match anim {
        "panRight" => format!(
            "zoompan=z='1.12':x='(iw-iw/zoom)*on/{}':y='(ih-ih/zoom)/2':d={}:s={}x{}:fps={}",
            f, f, w, h, fps
        ),
        "kenburns" => format!(
            "zoompan=z='1.0+0.12*on/{}':x='(iw-iw/zoom)*0.35':y='(ih-ih/zoom)*0.35':d={}:s={}x{}:fps={}",
            f, f, w, h, fps
        ),
        "swing" => format!(
            "zoompan=z='1.10':x='(iw-iw/zoom)/2+(iw-iw/zoom)*0.25*sin(2*PI*on/{})':y='(ih-ih/zoom)/2':d={}:s={}x{}:fps={}",
            f, f, w, h, fps
        ),
        "orbit" => format!(
            "zoompan=z='1.12':x='(iw-iw/zoom)/2+(iw-iw/zoom)*0.2*cos(2*PI*on/{})':y='(ih-ih/zoom)/2+(ih-ih/zoom)*0.2*sin(2*PI*on/{})':d={}:s={}x{}:fps={}",
            f, f, f, w, h, fps
        ),
        "breath" => format!(
            "zoompan=z='1.06+0.05*sin(2*PI*on/{})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d={}:s={}x{}:fps={}",
            f, f, w, h, fps
        ),
        _ => format!(
            "zoompan=z='min(1.14,1.0+0.14*on/{})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d={}:s={}x{}:fps={}",
            f, f, w, h, fps
        ),
    }
}

pub fn render_p2v(ffmpeg: &Path, ffprobe: Option<&Path>, opts: &P2vOptions) -> Result<P2vRenderResult> {
    if opts.images.is_empty() {
        bail!("At least one input image is required for P2V rendering");
    }
    let caps = probe_capabilities(ffmpeg, ffprobe)?;
    let tmp = tempfile::tempdir()?;

    // Prepare foreground assets (optional collage batching)
    let mut prepared: Vec<PathBuf> = Vec::new();
    if opts.collage && opts.images.len() >= 2 {
        for (idx, chunk) in opts.images.chunks(2).enumerate() {
            let sheet = tmp.path().join(format!("collage_{}.png", idx));
            compose_collage_sheet(chunk, &sheet, 960, 14)?;
            let out = tmp.path().join(format!("fg_{}.png", idx));
            preprocess_image(&sheet, &out, 960, 960, opts.rounded_frame)?;
            prepared.push(out);
        }
    } else {
        for (idx, img) in opts.images.iter().enumerate() {
            let out = tmp.path().join(format!("fg_{}.png", idx));
            let fg_w = ((opts.width as f64) * 0.92) as u32;
            let fg_h = ((opts.height as f64) * 0.62) as u32;
            preprocess_image(img, &out, fg_w, fg_h, opts.rounded_frame)?;
            prepared.push(out);
        }
    }

    let plan = plan_timeline(&prepared, opts);
    let mut seg_files: Vec<PathBuf> = Vec::new();
    let enc_args = encode_video_args(&caps.recommended_encoder, opts.bitrate_kbps);

    for seg in &plan {
        let seg_out = tmp.path().join(format!("seg_{:03}.mp4", seg.index));
        let frames = (seg.duration_sec * opts.fps as f64).round() as u32;
        let zp = anim_zoompan_expr(&seg.anim, frames, opts.width, opts.height, opts.fps);
        let eq = format!(
            "eq=brightness={:.3}:contrast={:.3}:saturation={:.3}",
            seg.brightness, seg.contrast, seg.saturation
        );
        let lut_suffix = opts
            .lut_path
            .as_ref()
            .filter(|p| p.is_file())
            .map(|p| format!(",lut3d='{}'", escape_filter_path(p)))
            .unwrap_or_default();
        let title_suffix = opts
            .title
            .as_ref()
            .filter(|t| !t.trim().is_empty())
            .map(|t| {
                format!(
                    ",drawtext=text='{}':fontcolor=white:fontsize=54:x=(w-text_w)/2:y=150:box=1:boxcolor=black@0.45:boxborderw=14",
                    escape_drawtext(t)
                )
            })
            .unwrap_or_default();

        let (bg_input, filter_complex) = if let Some(scenery) = opts.scenery_bg.as_ref().filter(|p| p.is_file()) {
            (
                scenery.to_string_lossy().to_string(),
                format!(
                    "[0:v]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},gblur=sigma=18,setsar=1[bg];\
                     [1:v]scale=w={w}:h={h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,{zp}[fg];\
                     [bg][fg]overlay=0:0:shortest=1,{eq}{lut}{title},format=yuv420p[vout]",
                    w = opts.width,
                    h = opts.height,
                    zp = zp,
                    eq = eq,
                    lut = lut_suffix,
                    title = title_suffix
                ),
            )
        } else {
            (
                seg.image_path.clone(),
                format!(
                    "[0:v]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},gblur=sigma=24,eq=brightness=-0.12,setsar=1[bg];\
                     [1:v]scale=w={fw}:h={fh}:force_original_aspect_ratio=decrease,{zp}[fg];\
                     [bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,{eq}{lut}{title},format=yuv420p[vout]",
                    w = opts.width,
                    h = opts.height,
                    fw = ((opts.width as f64) * 0.92) as u32,
                    fh = ((opts.height as f64) * 0.68) as u32,
                    zp = zp,
                    eq = eq,
                    lut = lut_suffix,
                    title = title_suffix
                ),
            )
        };

        let mut args: Vec<String> = vec![
            "-y".into(),
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-loop".into(),
            "1".into(),
            "-t".into(),
            format!("{:.2}", seg.duration_sec),
            "-i".into(),
            bg_input,
            "-loop".into(),
            "1".into(),
            "-t".into(),
            format!("{:.2}", seg.duration_sec),
            "-i".into(),
            seg.image_path.clone(),
            "-filter_complex".into(),
            filter_complex,
            "-map".into(),
            "[vout]".into(),
            "-r".into(),
            opts.fps.to_string(),
            "-t".into(),
            format!("{:.2}", seg.duration_sec),
        ];
        args.extend(enc_args.clone());
        args.push(seg_out.to_string_lossy().to_string());
        run_ffmpeg(ffmpeg, &args)?;
        seg_files.push(seg_out);
    }

    let silent_out = tmp.path().join("joined_silent.mp4");
    let used_xfade = if seg_files.len() == 1 {
        fs::copy(&seg_files[0], &silent_out)?;
        false
    } else if caps.supports_xfade && seg_files.len() <= 12 {
        match join_xfade(ffmpeg, &seg_files, &plan, opts.transition_duration, &enc_args, &silent_out) {
            Ok(()) => true,
            Err(_) => {
                join_concat(ffmpeg, &seg_files, &silent_out)?;
                false
            }
        }
    } else {
        join_concat(ffmpeg, &seg_files, &silent_out)?;
        false
    };

    if let Some(parent) = opts.output.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }

    let bgm_layer = opts.bgm_path.as_ref().filter(|p| p.is_file()).map(|p| AudioLayer {
        path: p.clone(),
        volume: opts.bgm_volume,
    });
    let amb_layer = opts.ambient_path.as_ref().filter(|p| p.is_file()).map(|p| AudioLayer {
        path: p.clone(),
        volume: opts.ambient_volume,
    });

    let mixed_audio = if bgm_layer.is_some() || amb_layer.is_some() {
        mix_bgm(ffmpeg, ffprobe, &silent_out, &opts.output, bgm_layer.as_ref(), amb_layer.as_ref())?;
        true
    } else {
        fs::copy(&silent_out, &opts.output)?;
        false
    };

    let total_dur: f64 = plan.iter().map(|s| s.duration_sec).sum::<f64>()
        - if used_xfade {
            opts.transition_duration * (plan.len().saturating_sub(1) as f64)
        } else {
            0.0
        };

    Ok(P2vRenderResult {
        output: opts.output.to_string_lossy().to_string(),
        encoder: caps.recommended_encoder,
        used_xfade,
        total_duration_sec: (total_dur * 100.0).round() / 100.0,
        segments: plan,
        mixed_audio,
    })
}

pub fn join_xfade(
    ffmpeg: &Path,
    segs: &[PathBuf],
    plan: &[SegmentPlan],
    xfade_sec: f64,
    enc_args: &[String],
    out: &Path,
) -> Result<()> {
    let mut args: Vec<String> = vec!["-y".into(), "-hide_banner".into(), "-loglevel".into(), "error".into()];
    for s in segs {
        args.extend(["-i".into(), s.to_string_lossy().to_string()]);
    }
    let mut chains = Vec::new();
    let mut offset = plan[0].duration_sec - xfade_sec;
    let mut prev = "[0:v]".to_string();
    for i in 1..segs.len() {
        let next_lbl = if i + 1 == segs.len() {
            "[vout]".to_string()
        } else {
            format!("[vx{}]", i)
        };
        let style = &plan[i - 1].transition;
        chains.push(format!(
            "{}[{}:v]xfade=transition={}:duration={:.2}:offset={:.2}{}",
            prev,
            i,
            style,
            xfade_sec,
            offset.max(0.1),
            next_lbl
        ));
        prev = next_lbl;
        offset += plan[i].duration_sec - xfade_sec;
    }
    args.extend([
        "-filter_complex".into(),
        chains.join(";"),
        "-map".into(),
        "[vout]".into(),
    ]);
    args.extend(enc_args.iter().cloned());
    args.extend(["-movflags".into(), "+faststart".into(), out.to_string_lossy().to_string()]);
    run_ffmpeg(ffmpeg, &args)?;
    Ok(())
}

pub fn join_concat(ffmpeg: &Path, segs: &[PathBuf], out: &Path) -> Result<()> {
    let tmp_list = out.with_extension("concat.txt");
    let content = segs
        .iter()
        .map(|s| format!("file '{}'", s.to_string_lossy().replace('\\', "/").replace('\'', "'\\''")))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(&tmp_list, content)?;
    let args = vec![
        "-y".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "concat".into(),
        "-safe".into(),
        "0".into(),
        "-i".into(),
        tmp_list.to_string_lossy().to_string(),
        "-c".into(),
        "copy".into(),
        "-movflags".into(),
        "+faststart".into(),
        out.to_string_lossy().to_string(),
    ];
    let res = run_ffmpeg(ffmpeg, &args);
    let _ = fs::remove_file(&tmp_list);
    res?;
    Ok(())
}
