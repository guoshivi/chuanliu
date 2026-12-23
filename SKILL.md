---
name: cli-anything-doubao
description: Agent-native Rust CLI-Anything harness, self-hosted Web Dashboard/API server, pure-Rust PP-OCRv4 ONNX text cleaner, FFmpeg P2V/Mosaic video renderer, Qianchuan ROI & 7-rule automation engine, and Douyin Creator CDP publisher — replicating DoubaoEXE, extension-2.9.19, and doubao-ai.cc/dashboard with zero license gating.
---

# cli-anything-doubao Skill

`cli-anything-doubao` is a native Rust `--json`-capable CLI-Anything harness + interactive REPL + embedded Web Dashboard (`axum` + SQLite), reverse-engineered from `DoubaoEXE`, `extension-2.9.19`, and `doubao-ai.cc/dashboard` using REA.

## Invocation

```bash
# Structured JSON invocation (recommended for AI agents)
cli-anything-doubao <group> <subcommand> [args] --json

# Interactive REPL mode
cli-anything-doubao

# Launch local Web Dashboard & Extension API server (http://127.0.0.1:8765)
cli-anything-doubao serve --port 8765
```

Global flags:
- `--json` (`-j`): Emit strict JSON `{ "ok": true|false, "command": "...", "data"|"error": ... }`
- `--config <path>`: Custom `config.json` path
- `--data-dir <path>`: Custom SQLite data directory

## Command Reference

- `config`: `show | init | set <dot.key> <val> | check-deps`
- `dashboard`: `overview | pnl | ranking | orders | seed-demo`
- `product`: `pool-list | pool-add | mine-list | mine-add | mine-remove | group-list | group-create | import <xlsx|csv> | push-mark | push-claim`
- `blacklist`: `product-list | product-add | word-list | word-add | word-scan <text> | influencer-list | influencer-add | influencer-check <names...>`
- `qianchuan`: `roi --commission <pct> [--return-rate 15] [--multiplier 1.0] [--template ...] | accounts | account-add | plans | rules | rule-set | rule-eval [--live] | plan-rebuild <ad_id> [--roi-drop 10] [--live] | notifications`
- `media`: `textclean <file|dir> [--dry-run] [--inplace] | p2v <dir> -o out.mp4 [--collage] [--bgm ...] | mosaic <dir> -o out.mp4 [--layout two_by_two] | mix-audio <mp4> -o out.mp4 --bgm <mp3> | probe [file | --width --height --duration --size-bytes]`
- `publish`: `login [--port 9222] | login-status | upload <mp4> [--live] | quotas | plan <video_dir> | records`
- `serve`: `--host 127.0.0.1 --port 8765`
