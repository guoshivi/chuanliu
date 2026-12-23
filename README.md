# cli-anything-doubao (Rust)

> **100% Rust** Agent-Native CLI-Anything harness, self-hosted Web Dashboard & REST API, PP-OCRv4 ONNX image text cleaner, FFmpeg P2V/Mosaic video renderer, Qianchuan automation engine, Douyin Creator CDP publisher, and local MV3 Chrome Extension — reverse-engineered from `DoubaoEXE`, `extension-2.9.19`, and `doubao-ai.cc/dashboard` using **REA (`rea-agents@6.9.0`)** and built following **[CLI-Anything](https://github.com/HKUDS/CLI-Anything)**.

## Architecture

```
cli-anything-doubao (single native Rust binary)
├── CLI + Interactive REPL (--json envelope, exit codes 0/1/2)
├── SQLite Storage Engine (bundled rusqlite, WAL mode, zero external DB)
├── Embedded Axum HTTP Server + Web Dashboard (/dashboard + /api/v1/*)
├── Media Studio
│   ├── PP-OCRv4-det ONNX Text Cleaner (pure-Rust tract-onnx + 8-neighbor diffusion inpaint)
│   ├── Classic P2V Video Renderer (9 collage templates, 6 zoompan motions, xfade/concat, NVENC)
│   ├── Multi-Grid Mosaic Renderer (8 grid layouts, per-cell motion, title/selling-point drawtext)
│   ├── Audio Mixer (BGM + ambient, loudnorm=I=-14:TP=-1.0:LRA=11, 128k AAC)
│   └── Qianchuan Compliance Prober (9:16/16:9 ±1%, short≥720, long≤2560, 4.2-299.5s, ≤450MB, ≥700kbps)
├── Qianchuan Operations & Automation
│   ├── Break-Even ROI Calculator & Official Plan Naming Templates
│   ├── 7 Automation Rules (loss_stop, auto_delete, budget_add, cost_query, material_clean, plan_rebuild, jian_plan)
│   ├── Blacklist & Compliance Engine (products, prohibited words, high-risk influencer substring match)
│   └── Excel (.xlsx/.xls) & CSV Batch Product Importer
├── Douyin Creator CDP Publisher & Multi-Account Scheduler
│   ├── Zero-Playwright Chrome/Edge Launcher + WebSocket CDP Client
│   ├── Creator Studio QR Login, Tag Sanitizer (MAX_TAGS=5), Video Uploader
│   └── Quota-Aware Round-Robin Multi-Account Publish Planner
└── extension/ (MV3 Chrome Extension pre-wired to http://127.0.0.1:8765/api/v1)
```

## Quick Start

```bash
# Build release binary
cargo build --release

# Check detected dependencies (FFmpeg, NVENC, PP-OCRv4 ONNX model, Chrome/Edge)
./target/release/cli-anything-doubao config check-deps --json

# Seed demo analytics data & inspect dashboard overview
./target/release/cli-anything-doubao dashboard seed-demo --json
./target/release/cli-anything-doubao dashboard overview --json

# Calculate Qianchuan break-even ROI & plan name
./target/release/cli-anything-doubao qianchuan roi --commission 25 --return-rate 15 --multiplier 1.0 --json

# Launch local Web Dashboard & Extension API server
./target/release/cli-anything-doubao serve --port 8765
# Open http://127.0.0.1:8765/dashboard

# Interactive REPL mode
./target/release/cli-anything-doubao
```

## Loading the Local Chrome Extension

1. Start the local Rust server: `cli-anything-doubao serve --port 8765`
2. Open `chrome://extensions/` and enable **Developer Mode**
3. Click **Load unpacked** and select the `extension/` directory
4. Open the extension popup -> click **保存并检测连接**

## Documentation

- [DOUBAO.md](./DOUBAO.md) — REA Reverse-Engineering Evidence & Architecture Specification
- [SKILL.md](./SKILL.md) — AI Agent CLI-Anything Skill Reference
- [TEST.md](./TEST.md) — Automated Test Verification Report
- [registry.json](./registry.json) — CLI-Anything Registry Manifest
