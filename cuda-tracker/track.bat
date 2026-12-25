@echo off
chcp 65001 >nul
setlocal
set "VID=%~f1"
set "PRJ=%~f2"
set "Q=%~3"
cd /d "%~dp0"
title Badminton HUD - CUDA player tracking
if not exist .venv\Scripts\activate.bat (
  echo 请先双击 setup.bat 完成安装。
  pause
  exit /b
)
if "%VID%"=="" (
  set /p "VID=把【视频文件】拖进这个窗口，然后按回车: "
)
if "%PRJ%"=="" (
  set /p "PRJ=把网页里 Save project 保存的【项目 .json】拖进来，然后按回车: "
)
set "VID=%VID:"=%"
set "PRJ=%PRJ:"=%"
if "%Q%"=="" (
  echo.
  echo 选择精度:  1 = 快速 fast   2 = 准确 accurate   3 = 极端准确 extreme
  set /p "QN=输入 1 / 2 / 3 然后回车 [默认 2]: "
)
if "%Q%"=="" (
  set "Q=accurate"
  if "%QN%"=="1" set "Q=fast"
  if "%QN%"=="3" set "Q=extreme"
)
call .venv\Scripts\activate
python track_players.py "%VID%" "%PRJ%" --quality %Q%
echo.
echo 完成后，在网页里打开同一个视频，点 Load project 选择 *_tracked.json 文件。
pause
