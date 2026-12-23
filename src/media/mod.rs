pub mod audio;
pub mod mosaic;
pub mod p2v;
pub mod probe;
pub mod textclean;

use anyhow::{bail, Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FfmpegCapabilities {
    pub ffmpeg_path: String,
    pub ffprobe_path: Option<String>,
    pub version_line: String,
    pub supports_xfade: bool,
    pub supports_nvenc: bool,
    pub recommended_encoder: String,
}

pub fn run_ffmpeg(ffmpeg: &Path, args: &[String]) -> Result<String> {
    let out = Command::new(ffmpeg)
        .args(args)
        .output()
        .with_context(|| format!("Failed to spawn ffmpeg: {}", ffmpeg.display()))?;
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        let tail: String = stderr
            .lines()
            .rev()
            .take(15)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        bail!("ffmpeg exited with {:?}:\n{}", out.status.code(), tail);
    }
    Ok(stderr)
}

pub fn probe_capabilities(ffmpeg: &Path, ffprobe: Option<&Path>) -> Result<FfmpegCapabilities> {
    let ver_out = Command::new(ffmpeg).arg("-version").output()?;
    let version_line = String::from_utf8_lossy(&ver_out.stdout)
        .lines()
        .next()
        .unwrap_or("unknown")
        .to_string();

    let flt_out = Command::new(ffmpeg).args(["-hide_banner", "-filters"]).output()?;
    let flt_str = String::from_utf8_lossy(&flt_out.stdout);
    let supports_xfade = flt_str.contains(" xfade ");

    // True NVENC probe: 1-frame null encode (matches p2vsdk_bin/utils.pyc:_ffmpeg_supports_nvenc)
    let nvenc_ok = Command::new(ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=256x256:d=0.1",
            "-frames:v",
            "1",
            "-c:v",
            "h264_nvenc",
            "-f",
            "null",
            "-",
        ])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    Ok(FfmpegCapabilities {
        ffmpeg_path: ffmpeg.to_string_lossy().to_string(),
        ffprobe_path: ffprobe.map(|p| p.to_string_lossy().to_string()),
        version_line,
        supports_xfade,
        supports_nvenc: nvenc_ok,
        recommended_encoder: if nvenc_ok {
            "h264_nvenc".to_string()
        } else {
            "libx264".to_string()
        },
    })
}

pub fn probe_duration_sec(ffmpeg: &Path, ffprobe: Option<&Path>, media: &Path) -> Option<f64> {
    if let Some(fp) = ffprobe {
        if let Ok(out) = Command::new(fp)
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                &media.to_string_lossy(),
            ])
            .output()
        {
            if out.status.success() {
                if let Ok(d) = String::from_utf8_lossy(&out.stdout).trim().parse::<f64>() {
                    if d.is_finite() && d > 0.0 {
                        return Some(d);
                    }
                }
            }
        }
    }
    // Fallback: parse `Duration: HH:MM:SS.xx` from `ffmpeg -i` stderr
    let out = Command::new(ffmpeg)
        .args(["-hide_banner", "-i", &media.to_string_lossy()])
        .output()
        .ok()?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    let re = Regex::new(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)").ok()?;
    let cap = re.captures(&stderr)?;
    let h: f64 = cap[1].parse().ok()?;
    let m: f64 = cap[2].parse().ok()?;
    let s: f64 = cap[3].parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

pub fn escape_filter_path(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    s.replace(':', "\\:").replace('\'', "'\\''")
}

pub fn escape_drawtext(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace(':', "\\:")
        .replace('\'', "'\\''")
        .replace('%', "\\%")
}

pub fn encode_video_args(encoder: &str, bitrate_kbps: u32) -> Vec<String> {
    let br = format!("{}k", bitrate_kbps);
    let max_br = format!("{}k", (bitrate_kbps as f64 * 1.4) as u32);
    let buf = format!("{}k", bitrate_kbps * 2);
    if encoder == "h264_nvenc" {
        vec![
            "-c:v".into(), "h264_nvenc".into(),
            "-preset".into(), "p4".into(),
            "-rc".into(), "vbr".into(),
            "-b:v".into(), br,
            "-maxrate".into(), max_br,
            "-bufsize".into(), buf,
            "-pix_fmt".into(), "yuv420p".into(),
        ]
    } else {
        vec![
            "-c:v".into(), "libx264".into(),
            "-preset".into(), "veryfast".into(),
            "-threads".into(), "4".into(),
            "-b:v".into(), br,
            "-maxrate".into(), max_br,
            "-bufsize".into(), buf,
            "-pix_fmt".into(), "yuv420p".into(),
        ]
    }
}
