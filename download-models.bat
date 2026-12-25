@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Badminton HUD - download models
echo 下载 YOLOX 人物检测模型：yolox_m（准确，约 100 MB）和 yolox_x（极端准确，约 400 MB）
node scripts\download-models.mjs %*
pause
