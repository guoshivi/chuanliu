//! Qianchuan Video Material Compliance Prober.
//! Exact thresholds aligned with `extension-2.9.19/src/video-probe.js` and backend relay rules:
//! - Aspect ratio: 9:16 or 16:9 (1% tolerance)
//! - Short side >= 720, Long side <= 2560
//! - Duration: 4.2s ..= 299.5s
//! - File size: <= 450 MB
//! - Bitrate: >= 700 kbps (when size & duration known)

use anyhow::Result;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;

pub const MIN_SHORT: u32 = 720;
pub const MAX_LONG: u32 = 2560;
pub const TARGET_RATIO: f64 = 9.0 / 16.0;
pub const RATIO_TOL: f64 = TARGET_RATIO * 0.01;
pub const MIN_SECONDS: f64 = 4.2;
pub const MAX_SECONDS: f64 = 299.5;
pub const MAX_BYTES: u64 = 450 * 1024 * 1024;
pub const MIN_KBPS: f64 = 700.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComplianceReport {
    pub ok: bool,
    pub state: String, // "ok" | "bad" | "unknown"
    pub width: u32,
    pub height: u32,
    pub duration_sec: f64,
    pub size_bytes: u64,
    pub bitrate_kbps: Option<f64>,
    pub short_reason: String,
    pub reason: String,
}

pub fn normalize_duration_sec(raw: f64) -> f64 {
    if raw > 1000.0 {
        raw / 1000.0
    } else {
        raw
    }
}

pub fn evaluate_compliance(width: u32, height: u32, raw_duration: f64, size_bytes: u64) -> ComplianceReport {
    let duration = normalize_duration_sec(raw_duration);
    let bitrate_kbps = if size_bytes > 0 && duration > 0.0 {
        Some((size_bytes as f64 * 8.0) / duration / 1000.0)
    } else {
        None
    };

    if duration < 0.0 {
        return ComplianceReport {
            ok: false,
            state: "bad".into(),
            width,
            height,
            duration_sec: duration,
            size_bytes,
            bitrate_kbps,
            short_reason: "不可用".into(),
            reason: "作品不可用（图文/已删除）".into(),
        };
    }

    if duration > 0.0 && (duration < MIN_SECONDS || duration > MAX_SECONDS) {
        return ComplianceReport {
            ok: false,
            state: "bad".into(),
            width,
            height,
            duration_sec: duration,
            size_bytes,
            bitrate_kbps,
            short_reason: "时长不合规".into(),
            reason: format!(
                "时长不合规 {:.1}s（千川要求 {:.1}-{:.1}s）",
                duration, MIN_SECONDS, MAX_SECONDS
            ),
        };
    }

    if size_bytes > MAX_BYTES {
        return ComplianceReport {
            ok: false,
            state: "bad".into(),
            width,
            height,
            duration_sec: duration,
            size_bytes,
            bitrate_kbps,
            short_reason: "超450MB".into(),
            reason: format!(
                "超过大小限制 {}MB > {}MB",
                size_bytes / 1_048_576,
                MAX_BYTES / 1_048_576
            ),
        };
    }

    if let Some(kbps) = bitrate_kbps {
        if kbps < MIN_KBPS {
            return ComplianceReport {
                ok: false,
                state: "bad".into(),
                width,
                height,
                duration_sec: duration,
                size_bytes,
                bitrate_kbps,
                short_reason: "码率过低".into(),
                reason: format!("码率过低 {:.0}kbps < {:.0}kbps", kbps, MIN_KBPS),
            };
        }
    }

    if width == 0 || height == 0 {
        return ComplianceReport {
            ok: true,
            state: "unknown".into(),
            width,
            height,
            duration_sec: duration,
            size_bytes,
            bitrate_kbps,
            short_reason: String::new(),
            reason: String::new(),
        };
    }

    let short = width.min(height);
    let long = width.max(height);
    if short < MIN_SHORT || long > MAX_LONG {
        return ComplianceReport {
            ok: false,
            state: "bad".into(),
            width,
            height,
            duration_sec: duration,
            size_bytes,
            bitrate_kbps,
            short_reason: format!("不合规 {}x{}", width, height),
            reason: format!(
                "分辨率为 {}x{}，千川要求 9:16/16:9（短边 ≥{}、长边 ≤{}）",
                width, height, MIN_SHORT, MAX_LONG
            ),
        };
    }

    let ratio = short as f64 / long as f64;
    if (ratio - TARGET_RATIO).abs() > RATIO_TOL {
        return ComplianceReport {
            ok: false,
            state: "bad".into(),
            width,
            height,
            duration_sec: duration,
            size_bytes,
            bitrate_kbps,
            short_reason: format!("比例不合规 {}x{}", width, height),
            reason: format!("分辨率为 {}x{}，千川只收 9:16 / 16:9 比例", width, height),
        };
    }

    ComplianceReport {
        ok: true,
        state: "ok".into(),
        width,
        height,
        duration_sec: duration,
        size_bytes,
        bitrate_kbps,
        short_reason: String::new(),
        reason: String::new(),
    }
}

pub fn probe_file(ffmpeg: &Path, ffprobe: Option<&Path>, file: &Path) -> Result<ComplianceReport> {
    let size_bytes = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    let mut width = 0u32;
    let mut height = 0u32;
    let mut duration = 0f64;

    if let Some(fp) = ffprobe {
        if let Ok(out) = Command::new(fp)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height:format=duration",
                "-of",
                "json",
                &file.to_string_lossy(),
            ])
            .output()
        {
            if out.status.success() {
                if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                    if let Some(s) = val.get("streams").and_then(|v| v.get(0)) {
                        width = s.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                        height = s.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    }
                    duration = val
                        .get("format")
                        .and_then(|f| f.get("duration"))
                        .and_then(|d| d.as_str())
                        .and_then(|s| s.parse::<f64>().ok())
                        .unwrap_or(0.0);
                }
            }
        }
    }

    if width == 0 || duration == 0.0 {
        if let Ok(out) = Command::new(ffmpeg)
            .args(["-hide_banner", "-i", &file.to_string_lossy()])
            .output()
        {
            let stderr = String::from_utf8_lossy(&out.stderr);
            if duration == 0.0 {
                if let Some(cap) = Regex::new(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
                    .ok()
                    .and_then(|r| r.captures(&stderr))
                {
                    let h: f64 = cap[1].parse().unwrap_or(0.0);
                    let m: f64 = cap[2].parse().unwrap_or(0.0);
                    let s: f64 = cap[3].parse().unwrap_or(0.0);
                    duration = h * 3600.0 + m * 60.0 + s;
                }
            }
            if width == 0 {
                if let Some(cap) = Regex::new(r"Video:.*?(\d{3,4})x(\d{3,4})")
                    .ok()
                    .and_then(|r| r.captures(&stderr))
                {
                    width = cap[1].parse().unwrap_or(0);
                    height = cap[2].parse().unwrap_or(0);
                }
            }
        }
    }

    Ok(evaluate_compliance(width, height, duration, size_bytes))
}
