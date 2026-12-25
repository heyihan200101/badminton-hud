@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Badminton HUD

where node >nul 2>nul
if errorlevel 1 (
  echo 没有找到 Node.js。请先安装 LTS 版本，安装后重新双击本文件。
  start "" https://nodejs.org
  pause
  exit /b
)

if not exist node_modules\onnxruntime-web (
  echo 正在安装/更新依赖，大约需要 1-2 分钟...
  call npm install
  if errorlevel 1 (
    echo 安装失败，请检查网络后重试。
    pause
    exit /b
  )
)

echo 正在启动，浏览器会自动打开 http://localhost:5173
echo 使用完毕后关闭这个窗口即可停止。
call npm run dev -- --open
pause
