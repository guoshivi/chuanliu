@echo off
chcp 65001 >nul
title 川流不息 (Chuanliu) — 本地工作台服务
cd /d "%~dp0"

set "BIN=target\release\chuanliu.exe"
if not exist "%BIN%" (
    echo [川流不息] 未检测到编译产物，正在首次编译 Release 版本，请稍候...
    cargo build --release
    if errorlevel 1 (
        echo [错误] 编译失败，请确认已安装 Rust 工具链 (https://rustup.rs/)
        pause
        exit /b 1
    )
)

echo [川流不息] 正在启动本地工作台服务 http://127.0.0.1:8765/dashboard ...
if exist "C:\Program Files\Citro Labs\ego lite\Application\ego.exe" (
    start "" "C:\Program Files\Citro Labs\ego lite\Application\ego.exe" "http://127.0.0.1:8765/dashboard"
) else (
    start "" "http://127.0.0.1:8765/dashboard"
)
"%BIN%" serve --host 127.0.0.1 --port 8765
pause
