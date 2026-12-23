---
name: chuanliu
description: 川流不息 (Chuanliu) — 全本地 Rust CLI-Anything 工作台：选品池与导入、纯 Rust PP-OCRv4 去文字、9 版式图转视频/8 布局多宫格拼图、千川保本 ROI 与 7 大自动化规则、巨量千川 OpenAPI、抖音 CDP 自动发布与守护调度。
---

# 川流不息 (`chuanliu`) Skill

`chuanliu` 是完全运行在本地的高性能 Rust 单体程序，支持 `--json` 严格结构化输出、交互式 REPL，以及内置的现代化 Web 工作台（`http://127.0.0.1:8765/dashboard`）。

## 调用方式

```bash
# AI Agent / 脚本调用（推荐 --json）
chuanliu <group> <subcommand> [args] --json

# 交互式 REPL
chuanliu

# 启动本地可视化 Web 工作台与扩展后端
chuanliu serve --port 8765
```

全局参数：`--json` (`-j`)、`--config <path>`、`--data-dir <path>`。

## 命令分组

- `config`: `show | init | set <dot.key> <val> | check-deps`
- `dashboard`: `overview | pnl | ranking | orders | seed-demo`
- `product`: `pool-list | pool-add | mine-list | mine-add | mine-remove | group-list | group-create | import <xlsx|csv> | push-mark | push-claim`
- `blacklist`: `product-list | product-add | word-list | word-add | word-scan <text> | influencer-list | influencer-add | influencer-check <names...>`
- `qianchuan`: `roi --commission <pct> [--return-rate 15] [--multiplier 1.0] [--template ...] | accounts | account-add | plans | rules | rule-set | rule-eval [--live] | plan-rebuild <ad_id> [--roi-drop 10] [--live] | notifications`
- `media`: `textclean <file|dir> [--dry-run] [--inplace] | p2v <dir> -o out.mp4 [--collage] [--collage-template 1..9] [--opening-video ...] [--sticker ...] [--bgm ...] | mosaic <dir> -o out.mp4 [--layout two_by_two] | mix-audio <mp4> -o out.mp4 --bgm <mp3> | probe [file | --width --height --duration --size-bytes]`
- `publish`: `login [--port 9222] | login-status | upload <mp4> [--product-id ...] [--cover ...] [--auto-publish] [--live] | quotas | plan <video_dir> | records`
- `serve`: `--host 127.0.0.1 --port 8765`
