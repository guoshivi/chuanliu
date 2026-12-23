# DOUBAO — REA Reverse-Engineering Analysis & CLI-Anything Rust Architecture Specification

> Phase 1 & 2 specification for `cli-anything-doubao`, produced by static & dynamic reverse engineering of:
> 1. `DoubaoEXE` (`C:\Users\Administrator\AppData\Local\DoubaoEXE`, PyInstaller + PySide6 + FFmpeg + ONNX)
> 2. `extension-2.9.19` (`抖包选品辅助` Chrome MV3 Extension)
> 3. `https://www.doubao-ai.cc/dashboard` (Vue3 SPA Dashboard & `/api/v1` Backend Contract)
>
> Analyzed with **REA (`rea-agents@6.9.0`: `inspect-desktop-application`, `inspect-artifact`, `extract-artifact`, `inspect-python-pyc`, `analyze-javascript-application`)** and implemented in **100% Rust** per **CLI-Anything (`HKUDS/CLI-Anything`)**.
>
> **Scope**: All cloud paywall/license gating is removed. The Rust binary provides a self-hosted SQLite backend, embedded Web Dashboard, local Chrome extension compatibility, pure-Rust PP-OCRv4 ONNX text cleaning, FFmpeg P2V/Mosaic rendering, Qianchuan automation rules, and native WebSocket CDP Douyin publishing.

---

## 1. Target Artifact Inventory (REA Evidence)

| Artifact | Runtime / Format | REA Provider | Recovered Subsystems |
|---|---|---|---|
| `DoubaoEXE.exe` (`sha256:68101b3a...`) | PyInstaller PE (`1019` embedded nodes, CPython 3.12) | `rea-artifact-graph`, `rea-python-pyc` | `app/api/client`, `app/core/{mosaic_render,p2vsdk_adapter,douyin_auth,douyin_uploader,cdp,chrome,publish_scheduler,round_robin,quota,product_import,text_clean}` |
| `_internal/vendor/p2vsdk_bin/*.pyc` | CPython 3.12 bytecode | `rea-python-pyc` | `config`, `image` (9 collage layouts + rounded frames), `timeline`, `render` (6 zoompan motions + xfade), `audio` (`loudnorm=I=-14:TP=-1.0:LRA=11`), `utils` (NVENC probe) |
| `_internal/vendor/dyupload_bin/*.pyc` | CPython 3.12 bytecode | `rea-python-pyc` | Zero-Playwright CDP client, Chrome launcher, Douyin Creator Studio upload selectors, `MAX_TAGS=5`, `work_list` verification |
| `_internal/vendor/textclean/` | Python + `ppocrv4_det.onnx` (4.74 MB) | `rea-desktop-application` | DB head ONNX detector (`max_side=960`, `det_thresh=0.3`, `box_thresh=0.5`), 4-neighbor CC, unclip `1.5`, 8-neighbor diffusion inpaint (`pad=6`) |
| `extension-2.9.19` | Chrome MV3 (17 files) | `rea-javascript-static` | Buyin/Compass/Douyin/Kaogujia capture, `video-probe.js` compliance rules, `qianchuan-roi.js` break-even ROI formula, blacklist highlight, cookie export |
| `doubao-ai.cc/dashboard` | Vue3 Vite SPA (38 chunks) | `ego-browser` + static AST extraction | 42 SPA routes & 117 `/api/v1` endpoints: Overview/Orders/Ranking/Account PnL, Product Pool/My Products, 7 Qianchuan Auto-Rules, Blacklists, Notifications |

---

## 2. Replicated Rust Subsystems

1. **Data Layer (`src/db.rs`, `src/models.rs`)** — Embedded SQLite (`rusqlite` bundled WAL mode) covering products, groups, videos, materials, 3 blacklists, Qianchuan accounts/plans/orders, 7 auto-rules + action logs, notifications, publish records, and daily stats.
2. **Media Studio (`src/media/`)**:
   - `textclean.rs` — Pure-Rust `tract-onnx` PP-OCRv4-det inference + 4-neighbor connected components + DB unclip + 8-neighbor diffusion inpainting.
   - `p2v.rs` — Image preprocessing (white alpha flatten, cover crop, rounded frame, collage sheets), 6 Ken Burns zoompan motions, blur/scenery background, LUT/eq, `xfade` with `concat` fallback, NVENC/libx264 auto-probe.
   - `mosaic.rs` — All 8 fullscreen multi-grid layouts (`two_rows`, `two_cols`, `three_rows`, `big_top_three`, `big_top_two`, `top_two_bottom_one`, `left_full_right_two`, `two_by_two`) with independent per-cell motion & `drawtext` overlays.
   - `audio.rs` — BGM + ambient sound mixing (`loudnorm=I=-14:TP=-1.0:LRA=11`, `128k` AAC).
   - `probe.rs` — Qianchuan video compliance validator (`9:16`/`16:9` ±1%, short ≥ 720, long ≤ 2560, `4.2s..299.5s`, `≤ 450MB`, `≥ 700kbps`).
3. **Qianchuan Automation & ROI (`src/qianchuan/`)**:
   - `roi.rs` — `base_roi = 1 / (commission * 0.90 * (1 - return_rate))`, `target_roi = base_roi * multiplier`, official plan naming template variables.
   - `rules.rs` — Deterministic evaluator for all 7 rules (`loss_stop`, `auto_delete`, `budget_add`, `cost_query`, `material_clean`, `plan_rebuild`, `jian_plan`) with dry-run & live apply modes.
   - `importer.rs` — `.xlsx`/`.xls`/`.csv` batch importer via `calamine` & `csv`.
4. **Douyin CDP Publisher & Scheduler (`src/cdp/`)**:
   - `client.rs` — Chrome/Edge discovery, headed/headless launcher, native `tokio-tungstenite` CDP JSON-RPC client.
   - `douyin.rs` — Creator Studio login check & upload workflow (`MAX_TAGS=5`, tag sanitization, dry-run & live CDP modes).
   - `scheduler.rs` — Daily quota calculator & round-robin multi-account publish planner.
5. **Embedded Axum Server + Web UI + Chrome Extension (`src/server.rs`, `web/index.html`, `extension/`)**:
   - Single binary serves both the `/api/v1/*` backend and the interactive Web Dashboard at `http://127.0.0.1:8765/dashboard`.
   - Local MV3 extension pre-configured for `http://127.0.0.1:8765/api/v1`.
6. **CLI-Anything Harness (`src/cli.rs`, `src/repl.rs`, `src/output.rs`)**:
   - Deterministic `--json` envelope `{ "ok", "command", "data" | "error" }` + exit codes `0`/`1`/`2` + interactive REPL.
