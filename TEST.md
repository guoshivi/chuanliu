# TEST — Automated Verification Report for `cli-anything-doubao` (Rust)

## Environment
- **OS**: Windows x64
- **Toolchain**: `rustc 1.100.1` / `cargo 1.100.1`
- **FFmpeg**: Auto-detected (`DoubaoEXE/_internal/bin/ffmpeg.exe`)
- **OCR Model**: Auto-detected (`ppocrv4_det.onnx`, 4.74 MB) via pure-Rust `tract-onnx` with in-memory Paddle2ONNX `dim_param` sanitization

## Integration & E2E Test Suite (`cargo test`)

| # | Test Case | Subsystem | Result |
|---|---|---|---|
| 1 | `test_roi_formula_and_plan_naming` | Qianchuan Break-Even ROI (`1 / (comm * 0.9 * (1 - ret))`) & Official Plan Naming Template | PASS |
| 2 | `test_video_compliance_probe_rules` | Qianchuan Video Compliance Prober (`9:16`/`16:9` ±1%, short≥720, long≤2560, 4.2-299.5s, ≤450MB, ≥700kbps, ms→s normalization) | PASS |
| 3 | `test_blacklist_and_compliance_engine` | Product Blacklist, Prohibited Word Scanner, High-Risk Influencer Substring Matcher | PASS |
| 4 | `test_db_dashboard_rules_rebuild_and_csv_import` | SQLite WAL DB, Demo Seed, Overview/PnL/Ranking Analytics, `loss_stop` Rule Evaluation, `plan_rebuild`, CSV Import, Push Queue `mark`→`claim` | PASS |
| 5 | `test_textclean_algorithms_and_inpaint` | 4-neighbor Connected Components, DB Unclip (`1.5`), 8-neighbor Diffusion Inpaint, **Live Pure-Rust PP-OCRv4-det ONNX Inference** | PASS |
| 6 | `test_tag_cleaning_and_round_robin_planner` | Douyin Tag Sanitization (`MAX_TAGS=5`), Multi-Account Daily Quota & Round-Robin Publish Allocation | PASS |
| 7 | `test_ffmpeg_p2v_and_mosaic_e2e` | Real FFmpeg Classic P2V Render (`xfade` + zoompan) + Qianchuan Compliance Probe + Multi-Grid Mosaic (`two_rows`) Render | PASS |
| 8 | `test_axum_http_api_e2e` | Live Embedded Axum HTTP Server (`/health`, `/api/v1/demo/seed`, `/api/v1/dashboard/overview`, `/api/v1/products/mine/batch`, `/api/v1/products/ext-category/:pid`, `/api/v1/editor/materials/check`, `/api/v1/roi/calc`, `/api/v1/studio/deps`, `/api/v1/studio/publish/daemon`) | PASS |
| 9 | `test_p2v_all_9_collage_templates_and_qc_openapi_url` | All 9 P2V Collage Templates (`t1`..`t9`) geometry validation + OceanEngine Qianchuan OAuth2 Authorize URL builder | PASS |

**Summary**: `9 passed; 0 failed; 0 ignored; 0 compiler warnings`. Release build verified (`target/release/cli-anything-doubao.exe`), pure-Rust PP-OCRv4 ONNX inference = **175ms**.
