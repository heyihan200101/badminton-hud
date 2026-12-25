@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Badminton HUD - CUDA setup

where python >nul 2>nul
if errorlevel 1 (
  echo 没有找到 Python。请安装 Python 3.12（安装时勾选 "Add python.exe to PATH"），然后重新运行本文件。
  start "" https://www.python.org/downloads/
  pause
  exit /b
)

echo 正在创建 Python 环境并安装 onnxruntime-gpu（含 CUDA / cuDNN，约 1-2 GB，需要几分钟）...
python -m venv .venv
call .venv\Scripts\activate
python -m pip install --upgrade pip
pip install -r requirements.txt
if errorlevel 1 (
  echo 安装失败，请检查网络后重试。
  pause
  exit /b
)
echo.
echo 检查显卡：
python -c "import onnxruntime as o; o.preload_dlls(); p=o.get_available_providers(); print(p); print(\"OK: CUDA 可用\" if \"CUDAExecutionProvider\" in p else \"注意: 没有检测到 CUDA，请更新 NVIDIA 显卡驱动\")"
echo.
echo 安装完成。以后双击 track.bat 开始追踪。
pause
