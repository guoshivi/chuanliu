//! Pure-Rust PP-OCRv4-det (DB head) ONNX text detection + 8-neighbor diffusion inpainting.
//! Strictly aligned with `DoubaoEXE/_internal/vendor/textclean/{boxes,detector,inpaint,cleaner}.py`.

use anyhow::{bail, Context, Result};
use image::{imageops::FilterType, DynamicImage, RgbImage};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;
use tract_onnx::prelude::*;

const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const STD: [f32; 3] = [0.229, 0.224, 0.225];
const MIN_PIXELS: usize = 12;
const MIN_SIDE: usize = 4;
const MAX_AREA_RATIO: f64 = 0.5;
const UNCLIP_RATIO: f64 = 1.5;
const MIN_KNOWN_NEIGHBORS: u8 = 2;
const NEIGHBORS: [(i32, i32); 8] = [
    (-1, -1), (-1, 0), (-1, 1),
    (0, -1),           (0, 1),
    (1, -1),  (1, 0),  (1, 1),
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct TextBox {
    pub x0: u32,
    pub y0: u32,
    pub x1: u32,
    pub y1: u32,
    pub w: u32,
    pub h: u32,
}

impl TextBox {
    pub fn new(x0: u32, y0: u32, x1: u32, y1: u32) -> Self {
        Self {
            x0,
            y0,
            x1,
            y1,
            w: x1.saturating_sub(x0) + 1,
            h: y1.saturating_sub(y0) + 1,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanOptions {
    pub max_side: u32,
    pub det_thresh: f32,
    pub box_thresh: f32,
    pub pad: i32,
    pub inplace: bool,
    pub dry_run: bool,
    pub suffix: String,
}

impl Default for CleanOptions {
    fn default() -> Self {
        Self {
            max_side: 960,
            det_thresh: 0.3,
            box_thresh: 0.5,
            pad: 6,
            inplace: false,
            dry_run: false,
            suffix: "_clean".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanResult {
    pub source: String,
    pub output: Option<String>,
    pub boxes: usize,
    pub box_list: Vec<TextBox>,
    pub status: String,
    pub message: String,
    pub duration_ms: u64,
}

type OcrModel = SimplePlan<TypedFact, Box<dyn TypedOp>, Graph<TypedFact, Box<dyn TypedOp>>>;

pub struct TextCleaner {
    model_path: PathBuf,
    options: CleanOptions,
}

impl TextCleaner {
    pub fn new(model_path: PathBuf, options: CleanOptions) -> Result<Self> {
        if !model_path.is_file() {
            bail!(
                "PP-OCRv4-det ONNX model not found at {}. Set --model or TEXTCLEAN_MODEL.",
                model_path.display()
            );
        }
        Ok(Self { model_path, options })
    }

    fn load_model_for_shape(&self, rh: usize, rw: usize) -> Result<OcrModel> {
        let mut proto = tract_onnx::onnx()
            .proto_model_for_path(&self.model_path)
            .with_context(|| format!("Failed to read ONNX proto: {}", self.model_path.display()))?;
        // Paddle2ONNX emits dim_param names containing dots (e.g. "p2o.DynamicDimension.0"),
        // which tract's TDim parser rejects. Sanitize '.' -> '_' in memory before loading.
        if let Some(graph) = proto.graph.as_mut() {
            for vi in graph
                .input
                .iter_mut()
                .chain(graph.output.iter_mut())
                .chain(graph.value_info.iter_mut())
            {
                if let Some(t) = vi.r#type.as_mut() {
                    if let Some(tract_onnx::pb::type_proto::Value::TensorType(tt)) = t.value.as_mut() {
                        if let Some(shape) = tt.shape.as_mut() {
                            for d in shape.dim.iter_mut() {
                                if let Some(tract_onnx::pb::tensor_shape_proto::dimension::Value::DimParam(p)) =
                                    d.value.as_mut()
                                {
                                    *p = p.replace('.', "_");
                                }
                            }
                        }
                    }
                }
            }
        }
        let model = tract_onnx::onnx()
            .model_for_proto_model(&proto)
            .with_context(|| format!("Failed to load ONNX model: {}", self.model_path.display()))?
            .with_input_fact(0, InferenceFact::dt_shape(f32::datum_type(), tvec![1, 3, rh, rw]))?
            .into_optimized()?
            .into_runnable()?;
        Ok(model)
    }

    pub fn detect(&self, img: &DynamicImage) -> Result<Vec<TextBox>> {
        let rgb = img.to_rgb8();
        let (ow, oh) = rgb.dimensions();
        if ow == 0 || oh == 0 {
            return Ok(Vec::new());
        }

        let longest = ow.max(oh) as f64;
        let scale = (self.options.max_side as f64 / longest).min(1.0);
        let mut rw = (round_half_up((ow as f64 * scale) / 32.0) * 32).max(32);
        let mut rh = (round_half_up((oh as f64 * scale) / 32.0) * 32).max(32);
        let limit = self.options.max_side * 4;
        rw = rw.min(limit);
        rh = rh.min(limit);

        let resized = image::imageops::resize(&rgb, rw, rh, FilterType::Triangle);
        let rw_u = rw as usize;
        let rh_u = rh as usize;

        // Build NCHW [1, 3, rh, rw] float32 tensor with ImageNet normalization
        let mut data = vec![0f32; 3 * rh_u * rw_u];
        let plane = rh_u * rw_u;
        for y in 0..rh_u {
            for x in 0..rw_u {
                let p = resized.get_pixel(x as u32, y as u32);
                let idx = y * rw_u + x;
                for c in 0..3 {
                    data[c * plane + idx] = ((p[c] as f32 / 255.0) - MEAN[c]) / STD[c];
                }
            }
        }

        let model = self.load_model_for_shape(rh_u, rw_u)?;
        let input = Tensor::from_shape(&[1, 3, rh_u, rw_u], &data)?;
        let outputs = model.run(tvec!(input.into()))?;
        let out_slice = outputs[0].as_slice::<f32>()?;
        if out_slice.len() < plane {
            bail!("Unexpected ONNX output size: {} < {}", out_slice.len(), plane);
        }
        let prob = &out_slice[..plane];
        let mask: Vec<bool> = prob.iter().map(|&v| v > self.options.det_thresh).collect();
        if !mask.iter().any(|&b| b) {
            return Ok(Vec::new());
        }

        let raw_boxes = connected_boxes(&mask, rw_u, rh_u);
        if raw_boxes.is_empty() {
            return Ok(Vec::new());
        }
        Ok(to_image_boxes(
            &raw_boxes,
            prob,
            rw_u,
            rh_u,
            ow,
            oh,
            self.options.box_thresh,
        ))
    }

    pub fn clean_image(&self, src: &Path, output_dir: Option<&Path>) -> CleanResult {
        let start = Instant::now();
        if !src.is_file() {
            return CleanResult {
                source: src.to_string_lossy().to_string(),
                output: None,
                boxes: 0,
                box_list: vec![],
                status: "failed".into(),
                message: "File does not exist".into(),
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }

        let img = match image::open(src) {
            Ok(i) => i,
            Err(e) => {
                return CleanResult {
                    source: src.to_string_lossy().to_string(),
                    output: None,
                    boxes: 0,
                    box_list: vec![],
                    status: "failed".into(),
                    message: format!("Failed to open image: {}", e),
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
        };

        let boxes = match self.detect(&img) {
            Ok(b) => b,
            Err(e) => {
                return CleanResult {
                    source: src.to_string_lossy().to_string(),
                    output: None,
                    boxes: 0,
                    box_list: vec![],
                    status: "failed".into(),
                    message: format!("Detection failed: {:#}", e),
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
        };

        if self.options.dry_run {
            return CleanResult {
                source: src.to_string_lossy().to_string(),
                output: None,
                boxes: boxes.len(),
                box_list: boxes,
                status: "dry_run".into(),
                message: "dry_run".into(),
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }

        if boxes.is_empty() {
            return CleanResult {
                source: src.to_string_lossy().to_string(),
                output: None,
                boxes: 0,
                box_list: vec![],
                status: "no_text".into(),
                message: "No text detected".into(),
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }

        let dst = if self.options.inplace {
            src.to_path_buf()
        } else {
            let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("image");
            let ext = src.extension().and_then(|s| s.to_str()).unwrap_or("jpg");
            let name = format!("{}{}.{}", stem, self.options.suffix, ext);
            if let Some(dir) = output_dir {
                dir.join(name)
            } else {
                src.with_file_name(name)
            }
        };

        let mut rgb = img.to_rgb8();
        inpaint_boxes(&mut rgb, &boxes, self.options.pad);

        if let Err(e) = save_atomic(&rgb, &dst) {
            return CleanResult {
                source: src.to_string_lossy().to_string(),
                output: None,
                boxes: boxes.len(),
                box_list: boxes,
                status: "failed".into(),
                message: format!("Save failed: {}", e),
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }

        CleanResult {
            source: src.to_string_lossy().to_string(),
            output: Some(dst.to_string_lossy().to_string()),
            boxes: boxes.len(),
            box_list: boxes,
            status: "cleaned".into(),
            message: String::new(),
            duration_ms: start.elapsed().as_millis() as u64,
        }
    }

    pub fn clean_folder(&self, folder: &Path, output_dir: Option<&Path>) -> Result<Vec<CleanResult>> {
        if !folder.is_dir() {
            bail!("Not a directory: {}", folder.display());
        }
        let mut files: Vec<PathBuf> = fs::read_dir(folder)?
            .filter_map(|e| e.ok().map(|x| x.path()))
            .filter(|p| {
                p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .map(|e| matches!(e.to_lowercase().as_str(), "jpg" | "jpeg" | "png" | "bmp" | "webp"))
                        .unwrap_or(false)
            })
            .collect();
        files.sort();
        Ok(files.iter().map(|f| self.clean_image(f, output_dir)).collect())
    }
}

fn round_half_up(v: f64) -> u32 {
    (v + 0.5).floor().max(0.0) as u32
}

/// 4-neighbor connected components on binary mask (aligned with `boxes.py:connected_boxes`).
pub fn connected_boxes(mask: &[bool], w: usize, h: usize) -> Vec<(usize, usize, usize, usize)> {
    let mut visited = vec![false; w * h];
    let total = (w * h) as f64;
    let mut out = Vec::new();
    let mut stack = Vec::new();

    for sy in 0..h {
        for sx in 0..w {
            let start = sy * w + sx;
            if !mask[start] || visited[start] {
                continue;
            }
            visited[start] = true;
            stack.push((sx, sy));
            let (mut x0, mut x1, mut y0, mut y1) = (sx, sx, sy, sy);
            let mut count = 0usize;

            while let Some((cx, cy)) = stack.pop() {
                count += 1;
                if cx < x0 { x0 = cx; }
                if cx > x1 { x1 = cx; }
                if cy < y0 { y0 = cy; }
                if cy > y1 { y1 = cy; }

                if cx + 1 < w {
                    let ni = cy * w + (cx + 1);
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx + 1, cy));
                    }
                }
                if cx > 0 {
                    let ni = cy * w + (cx - 1);
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx - 1, cy));
                    }
                }
                if cy + 1 < h {
                    let ni = (cy + 1) * w + cx;
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx, cy + 1));
                    }
                }
                if cy > 0 {
                    let ni = (cy - 1) * w + cx;
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx, cy - 1));
                    }
                }
            }

            let bw = x1 - x0 + 1;
            let bh = y1 - y0 + 1;
            if count >= MIN_PIXELS
                && bw >= MIN_SIDE
                && bh >= MIN_SIDE
                && ((bw * bh) as f64) < total * MAX_AREA_RATIO
            {
                out.push((x0, y0, x1, y1));
            }
        }
    }
    out
}

pub fn unclip(x0: usize, y0: usize, x1: usize, y1: usize) -> f64 {
    let bw = (x1 - x0 + 1) as f64;
    let bh = (y1 - y0 + 1) as f64;
    ((bw * bh * UNCLIP_RATIO) / (2.0 * (bw + bh))).ceil()
}

pub fn to_image_boxes(
    raw_boxes: &[(usize, usize, usize, usize)],
    prob: &[f32],
    rw: usize,
    rh: usize,
    ow: u32,
    oh: u32,
    box_thresh: f32,
) -> Vec<TextBox> {
    let sx = ow as f64 / rw as f64;
    let sy = oh as f64 / rh as f64;
    let thresh = box_thresh * 0.6;
    let mut boxes = Vec::new();
    for &(bx0, by0, bx1, by1) in raw_boxes {
        let mut sum = 0f64;
        let mut cnt = 0usize;
        for y in by0..=by1 {
            for x in bx0..=bx1 {
                sum += prob[y * rw + x] as f64;
                cnt += 1;
            }
        }
        if cnt > 0 && (sum / cnt as f64) < thresh as f64 {
            continue;
        }
        let offset = unclip(bx0, by0, bx1, by1);
        let x0 = ((bx0 as f64 - offset) * sx).floor().max(0.0) as u32;
        let y0 = ((by0 as f64 - offset) * sy).floor().max(0.0) as u32;
        let x1 = (((bx1 as f64 + offset) * sx).ceil() as u32).min(ow.saturating_sub(1));
        let y1 = (((by1 as f64 + offset) * sy).ceil() as u32).min(oh.saturating_sub(1));
        if x1 >= x0 && y1 >= y0 {
            boxes.push(TextBox::new(x0, y0, x1, y1));
        }
    }
    boxes
}

/// 8-neighbor iterative diffusion inpainting (aligned with `inpaint.py:inpaint_box`).
pub fn inpaint_box(rgb: &mut RgbImage, b: TextBox, pad: i32) {
    let (w, h) = rgb.dimensions();
    let wi = w as i32;
    let hi = h as i32;
    let x0 = (b.x0 as i32 - pad).max(0);
    let y0 = (b.y0 as i32 - pad).max(0);
    let x1 = (b.x1 as i32 + pad).min(wi - 1);
    let y1 = (b.y1 as i32 + pad).min(hi - 1);
    if x1 < x0 || y1 < y0 {
        return;
    }

    let px0 = (x0 - 1).max(0);
    let py0 = (y0 - 1).max(0);
    let px1 = (x1 + 2).min(wi);
    let py1 = (y1 + 2).min(hi);
    let rw = (px1 - px0) as usize;
    let rh = (py1 - py0) as usize;

    let mut region = vec![[0f32; 3]; rw * rh];
    for ry in 0..rh {
        for rx in 0..rw {
            let p = rgb.get_pixel((px0 + rx as i32) as u32, (py0 + ry as i32) as u32);
            region[ry * rw + rx] = [p[0] as f32, p[1] as f32, p[2] as f32];
        }
    }

    let mut mask = vec![false; rw * rh];
    for y in y0..=y1 {
        for x in x0..=x1 {
            mask[(y - py0) as usize * rw + (x - px0) as usize] = true;
        }
    }
    let mut known: Vec<bool> = mask.iter().map(|&m| !m).collect();

    let max_iter = (x1 - x0 + 1).max(y1 - y0 + 1) + 4;
    let mut next_vals: Vec<(usize, [f32; 3])> = Vec::new();
    for _ in 0..max_iter {
        next_vals.clear();
        for ry in 0..rh {
            for rx in 0..rw {
                let idx = ry * rw + rx;
                if !mask[idx] {
                    continue;
                }
                let mut acc = [0f32; 3];
                let mut cnt = 0u8;
                for (dy, dx) in NEIGHBORS {
                    let ny = (ry as i32 + dy).clamp(0, rh as i32 - 1) as usize;
                    let nx = (rx as i32 + dx).clamp(0, rw as i32 - 1) as usize;
                    let nidx = ny * rw + nx;
                    if known[nidx] {
                        let px = region[nidx];
                        acc[0] += px[0];
                        acc[1] += px[1];
                        acc[2] += px[2];
                        cnt += 1;
                    }
                }
                if cnt >= MIN_KNOWN_NEIGHBORS {
                    let f = cnt as f32;
                    next_vals.push((idx, [acc[0] / f, acc[1] / f, acc[2] / f]));
                }
            }
        }
        if next_vals.is_empty() {
            break;
        }
        for &(idx, val) in &next_vals {
            region[idx] = val;
            known[idx] = true;
            mask[idx] = false;
        }
    }

    for ry in 0..rh {
        for rx in 0..rw {
            let v = region[ry * rw + rx];
            let p = image::Rgb([
                v[0].round().clamp(0.0, 255.0) as u8,
                v[1].round().clamp(0.0, 255.0) as u8,
                v[2].round().clamp(0.0, 255.0) as u8,
            ]);
            rgb.put_pixel((px0 + rx as i32) as u32, (py0 + ry as i32) as u32, p);
        }
    }
}

pub fn inpaint_boxes(rgb: &mut RgbImage, boxes: &[TextBox], pad: i32) -> usize {
    for &b in boxes {
        inpaint_box(rgb, b, pad);
    }
    boxes.len()
}

fn save_atomic(rgb: &RgbImage, dst: &Path) -> Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    let ext = dst.extension().and_then(|e| e.to_str()).unwrap_or("jpg");
    let tmp = dst.with_extension(format!("tmp.{}", ext));
    rgb.save(&tmp)?;
    fs::rename(&tmp, dst)?;
    Ok(())
}
