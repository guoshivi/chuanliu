use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteConfig {
    #[serde(default = "default_remote_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub expires_at_ms: i64,
}

fn default_remote_base_url() -> String {
    "https://www.doubao-ai.cc/api/v1".to_string()
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self {
            base_url: default_remote_base_url(),
            username: String::new(),
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at_ms: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComposeConfig {
    #[serde(default = "default_width")]
    pub width: u32,
    #[serde(default = "default_height")]
    pub height: u32,
    #[serde(default = "default_fps")]
    pub fps: u32,
    #[serde(default = "default_bitrate_kbps")]
    pub bitrate_kbps: u32,
    #[serde(default = "default_bgm_volume")]
    pub bgm_volume: f32,
    #[serde(default = "default_ambient_volume")]
    pub ambient_volume: f32,
    #[serde(default = "default_lut_strength")]
    pub lut_strength: f32,
    #[serde(default = "default_vignette")]
    pub vignette: f32,
    #[serde(default = "default_textclean_pad")]
    pub textclean_pad: i32,
    #[serde(default = "default_textclean_max_side")]
    pub textclean_max_side: u32,
    #[serde(default = "default_textclean_det_thresh")]
    pub textclean_det_thresh: f32,
    #[serde(default = "default_textclean_box_thresh")]
    pub textclean_box_thresh: f32,
}

fn default_width() -> u32 { 1080 }
fn default_height() -> u32 { 1920 }
fn default_fps() -> u32 { 30 }
fn default_bitrate_kbps() -> u32 { 5000 }
fn default_bgm_volume() -> f32 { 0.35 }
fn default_ambient_volume() -> f32 { 0.15 }
fn default_lut_strength() -> f32 { 0.4 }
fn default_vignette() -> f32 { 0.12 }
fn default_textclean_pad() -> i32 { 6 }
fn default_textclean_max_side() -> u32 { 960 }
fn default_textclean_det_thresh() -> f32 { 0.3 }
fn default_textclean_box_thresh() -> f32 { 0.5 }

impl Default for ComposeConfig {
    fn default() -> Self {
        Self {
            width: default_width(),
            height: default_height(),
            fps: default_fps(),
            bitrate_kbps: default_bitrate_kbps(),
            bgm_volume: default_bgm_volume(),
            ambient_volume: default_ambient_volume(),
            lut_strength: default_lut_strength(),
            vignette: default_vignette(),
            textclean_pad: default_textclean_pad(),
            textclean_max_side: default_textclean_max_side(),
            textclean_det_thresh: default_textclean_det_thresh(),
            textclean_box_thresh: default_textclean_box_thresh(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
}

fn default_host() -> String { "127.0.0.1".to_string() }
fn default_port() -> u16 { 8765 }

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: default_host(),
            port: default_port(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    #[serde(default = "default_data_dir_str")]
    pub data_dir: String,
    #[serde(default = "default_material_dir_str")]
    pub material_dir: String,
    #[serde(default = "default_output_dir_str")]
    pub output_dir: String,
    #[serde(default)]
    pub ffmpeg_path: String,
    #[serde(default)]
    pub ffprobe_path: String,
    #[serde(default)]
    pub ocr_model_path: String,
    #[serde(default)]
    pub chrome_path: String,
    #[serde(default = "default_cdp_port")]
    pub cdp_port: u16,
    #[serde(default = "default_platform_fee")]
    pub platform_fee_rate: f64,
    #[serde(default = "default_return_rate")]
    pub default_return_rate_pct: f64,
    #[serde(default = "default_roi_multiplier")]
    pub default_roi_multiplier: f64,
    #[serde(default = "default_daily_budget")]
    pub default_daily_budget: f64,
    #[serde(default)]
    pub server: ServerConfig,
    #[serde(default)]
    pub compose: ComposeConfig,
    #[serde(default)]
    pub remote: RemoteConfig,
}

fn default_data_dir_str() -> String {
    default_base_dir().join("data").to_string_lossy().to_string()
}

fn default_material_dir_str() -> String {
    default_base_dir().join("materials").to_string_lossy().to_string()
}

fn default_output_dir_str() -> String {
    default_base_dir().join("output").to_string_lossy().to_string()
}

fn default_cdp_port() -> u16 { 9222 }
fn default_platform_fee() -> f64 { 0.10 }
fn default_return_rate() -> f64 { 15.0 }
fn default_roi_multiplier() -> f64 { 1.0 }
fn default_daily_budget() -> f64 { 300.0 }

pub fn default_base_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("CHUANLIU_HOME").or_else(|_| std::env::var("DOUBAO_HOME")) {
        if !env_dir.trim().is_empty() {
            return PathBuf::from(env_dir);
        }
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("chuanliu")
}

pub fn default_config_path() -> PathBuf {
    default_base_dir().join("config.json")
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            data_dir: default_data_dir_str(),
            material_dir: default_material_dir_str(),
            output_dir: default_output_dir_str(),
            ffmpeg_path: String::new(),
            ffprobe_path: String::new(),
            ocr_model_path: String::new(),
            chrome_path: String::new(),
            cdp_port: default_cdp_port(),
            platform_fee_rate: default_platform_fee(),
            default_return_rate_pct: default_return_rate(),
            default_roi_multiplier: default_roi_multiplier(),
            default_daily_budget: default_daily_budget(),
            server: ServerConfig::default(),
            compose: ComposeConfig::default(),
            remote: RemoteConfig::default(),
        }
    }
}

impl AppConfig {
    pub fn load(path: Option<&Path>) -> Result<(Self, PathBuf)> {
        let cfg_path = path
            .map(PathBuf::from)
            .unwrap_or_else(default_config_path);
        if cfg_path.exists() {
            let raw = fs::read_to_string(&cfg_path)
                .with_context(|| format!("Failed to read config: {}", cfg_path.display()))?;
            let cfg: AppConfig = serde_json::from_str(&raw)
                .with_context(|| format!("Failed to parse config JSON: {}", cfg_path.display()))?;
            Ok((cfg, cfg_path))
        } else {
            Ok((AppConfig::default(), cfg_path))
        }
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(self)?;
        fs::write(path, json)?;
        Ok(())
    }

    pub fn db_path(&self, override_data_dir: Option<&Path>) -> PathBuf {
        let dir = override_data_dir
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(&self.data_dir));
        dir.join("chuanliu.db")
    }

    pub fn ensure_dirs(&self, override_data_dir: Option<&Path>) -> Result<()> {
        let data_dir = override_data_dir
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(&self.data_dir));
        fs::create_dir_all(&data_dir)?;
        fs::create_dir_all(&self.output_dir)?;
        let mat = PathBuf::from(&self.material_dir);
        for sub in ["scenery", "music", "ambient", "lut", "stickers", "models", "scenes"] {
            fs::create_dir_all(mat.join(sub))?;
        }
        Ok(())
    }

    pub fn resolve_ffmpeg(&self) -> Option<PathBuf> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if !self.ffmpeg_path.trim().is_empty() {
            candidates.push(PathBuf::from(&self.ffmpeg_path));
        }
        if let Ok(env_ff) = std::env::var("DOUBAO_FFMPEG").or_else(|_| std::env::var("P2V_FFMPEG")) {
            if !env_ff.trim().is_empty() {
                candidates.push(PathBuf::from(env_ff));
            }
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("bin").join("ffmpeg.exe"));
                candidates.push(dir.join("ffmpeg.exe"));
                candidates.push(dir.join("bin").join("ffmpeg"));
            }
        }
        // Fallback: DoubaoEXE bundled ffmpeg on Windows
        if let Some(local) = dirs::data_local_dir() {
            candidates.push(local.join("DoubaoEXE").join("_internal").join("bin").join("ffmpeg.exe"));
        }
        for c in candidates {
            if c.is_file() {
                return Some(c);
            }
        }
        find_in_path(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" })
    }

    pub fn resolve_ffprobe(&self) -> Option<PathBuf> {
        if !self.ffprobe_path.trim().is_empty() {
            let p = PathBuf::from(&self.ffprobe_path);
            if p.is_file() {
                return Some(p);
            }
        }
        if let Some(ff) = self.resolve_ffmpeg() {
            if let Some(dir) = ff.parent() {
                let sibling = dir.join(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
                if sibling.is_file() {
                    return Some(sibling);
                }
            }
        }
        find_in_path(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" })
    }

    pub fn resolve_ocr_model(&self) -> Option<PathBuf> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if !self.ocr_model_path.trim().is_empty() {
            candidates.push(PathBuf::from(&self.ocr_model_path));
        }
        if let Ok(env_m) = std::env::var("TEXTCLEAN_MODEL") {
            if !env_m.trim().is_empty() {
                candidates.push(PathBuf::from(env_m));
            }
        }
        candidates.push(PathBuf::from(&self.data_dir).join("models").join("ppocrv4_det.onnx"));
        candidates.push(PathBuf::from("models").join("ppocrv4_det.onnx"));
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("models").join("ppocrv4_det.onnx"));
            }
        }
        if let Some(local) = dirs::data_local_dir() {
            candidates.push(
                local
                    .join("DoubaoEXE")
                    .join("_internal")
                    .join("vendor")
                    .join("textclean")
                    .join("models")
                    .join("ppocrv4_det.onnx"),
            );
        }
        candidates.into_iter().find(|p| p.is_file())
    }

    pub fn set_dot_key(&mut self, key: &str, raw_value: &str) -> Result<Value> {
        let mut val = serde_json::to_value(&*self)?;
        let parsed: Value = serde_json::from_str(raw_value)
            .unwrap_or_else(|_| Value::String(raw_value.to_string()));
        let parts: Vec<&str> = key.split('.').collect();
        let mut cursor = &mut val;
        for (i, part) in parts.iter().enumerate() {
            if i + 1 == parts.len() {
                if let Value::Object(map) = cursor {
                    map.insert((*part).to_string(), parsed.clone());
                } else {
                    anyhow::bail!("Cannot set '{}' on non-object", key);
                }
            } else {
                if let Value::Object(map) = cursor {
                    cursor = map
                        .entry((*part).to_string())
                        .or_insert_with(|| Value::Object(serde_json::Map::new()));
                } else {
                    anyhow::bail!("Intermediate path '{}' is not an object", part);
                }
            }
        }
        *self = serde_json::from_value(val)?;
        Ok(parsed)
    }
}

fn find_in_path(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let full = dir.join(bin);
        if full.is_file() {
            return Some(full);
        }
    }
    None
}
