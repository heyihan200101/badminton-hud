# Builds the editor as a program:
#   powershell -ExecutionPolicy Bypass -File desktop\build.ps1        for Windows on ARM (Snapdragon X, with NPU) -> desktop\out\Badminton HUD.zip
#   powershell -ExecutionPolicy Bypass -File desktop\build.ps1 -X64   for x64 PCs (graphics card or CPU)          -> desktop\out\Badminton HUD x64.zip
# Needs: node_modules (npm install) and the YOLOX models (download-models.bat). The compiler is part of Windows.
# The parts below are downloaded once into desktop\parts and checked.
param([switch]$X64, [switch]$NoZip)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$here = $PSScriptRoot
$repo = Split-Path $here
$parts = Join-Path $here "parts"
$out = Join-Path $here "out"
$app = Join-Path $out $(if ($X64) { "Badminton HUD x64" } else { "Badminton HUD" })
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$need = @(
  @{ dir = "ort"; url = "https://files.pythonhosted.org/packages/11/2f/ef00b45b911e7f2115273a24ed1b43e73c8c6c9ec17f9bfa13f8492581f8/onnxruntime-1.30.0-cp313-cp313-win_arm64.whl"; sha = "C389B6887FC95E0FCB80E89B156BC2CB18E662C29DF55E9326FE64140E7D7B4F" },
  @{ dir = "qnn"; url = "https://files.pythonhosted.org/packages/28/e6/e4b4be576d321cb1729246a1ad7edafa664f7fa23bd4acbae59b9e7fc682/onnxruntime_qnn-2.9.0-cp313-cp313-win_arm64.whl"; sha = "EBE4AFCF9C803DD3F2D4C14C3E4A6AE8894144E5D8AFA20AE94290E6B8CC142B" },
  @{ dir = "webview2"; url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4443.33/microsoft.web.webview2.1.0.4443.33.nupkg"; sha = "A570CB0767DB31C525040C4F889AA32CEDBD71FF92D5FC2E0E98B85F9530D44B" }
)
foreach ($n in $need) {
  if ($X64 -and $n.dir -eq "qnn") { continue }
  $dir = Join-Path $parts $n.dir
  if (Test-Path $dir) { continue }
  New-Item -ItemType Directory -Force $parts | Out-Null
  $file = Join-Path $parts ($n.dir + ".zip")
  if (-not (Test-Path $file)) { "downloading $($n.url)"; Invoke-WebRequest -UseBasicParsing $n.url -OutFile $file }
  if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $n.sha) { throw "$file is not the expected file" }
  [IO.Compression.ZipFile]::ExtractToDirectory($file, $dir)
}

# the page
Push-Location $repo
try {
  node node_modules\typescript\bin\tsc -b
  if ($LASTEXITCODE) { throw "type errors" }
  if (Test-Path $app) { Remove-Item $app -Recurse -Force }
  node node_modules\vite\bin\vite.js build --outDir (Join-Path $app "app") --emptyOutDir --logLevel warn
  if ($LASTEXITCODE) { throw "vite build failed" }
}
finally { Pop-Location }
foreach ($m in "yolox_m", "yolox_x", "tracknet") { if (-not (Test-Path "$app\app\models\$m.onnx")) { throw "public\models\$m.onnx is missing" } }
# only one of the WebAssembly runtimes is used, from the folder ort
Get-ChildItem "$app\app\ort" -File | Where-Object Name -notmatch "^ort-wasm-simd-threaded\.asyncify\." | Remove-Item
Get-ChildItem "$app\app\assets" -Filter "ort-wasm*.wasm" | Remove-Item
New-Item -ItemType Directory "$app\licenses" | Out-Null

# the program
$wv = "$parts\webview2"
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
Copy-Item "$wv\lib\net462\Microsoft.Web.WebView2.Core.dll", "$wv\lib\net462\Microsoft.Web.WebView2.WinForms.dll" $app
foreach ($a in "win-arm64", "win-x64") {
  New-Item -ItemType Directory "$app\runtimes\$a\native" | Out-Null
  Copy-Item "$wv\runtimes\$a\native\WebView2Loader.dll" "$app\runtimes\$a\native\"
}
$sources = "Program", "Server", "Npu", "Window" | ForEach-Object { "$here\$_.cs" }
& $csc /nologo /target:winexe /platform:anycpu /optimize+ "/out:$app\Badminton HUD.exe" "/win32manifest:$here\app.manifest" "/win32icon:$here\app.ico" `
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll `
  "/r:$app\Microsoft.Web.WebView2.Core.dll" "/r:$app\Microsoft.Web.WebView2.WinForms.dll" $sources
if ($LASTEXITCODE) { throw "the program does not compile" }
Copy-Item "$here\app.config" "$app\Badminton HUD.exe.config"

# NPU: ONNX Runtime and what the Snapdragon X (Hexagon V73) needs of Qualcomm's files
if (-not $X64) {
  New-Item -ItemType Directory "$app\app\models\npu", "$app\runtime" | Out-Null
  Copy-Item "$here\models\tracknet.onnx" "$app\app\models\npu\"
  Copy-Item "$parts\ort\onnxruntime\capi\onnxruntime.dll" "$app\runtime\"
  foreach ($f in "onnxruntime_providers_qnn.dll", "QnnHtp.dll", "QnnHtpPrepare.dll", "QnnSystem.dll", "QnnHtpV73Stub.dll", "libQnnHtpV73Skel.so", "libqnnhtpv73.cat") {
    Copy-Item "$parts\qnn\onnxruntime_qnn\$f" "$app\runtime\"
  }
  Copy-Item "$parts\qnn\onnxruntime_qnn\LICENSE" "$app\licenses\onnxruntime-qnn.txt"
  Copy-Item "$parts\qnn\onnxruntime_qnn\ThirdPartyNotices.txt" "$app\licenses\onnxruntime-qnn-third-party.txt"
  Copy-Item "$parts\qnn\onnxruntime_qnn\Qualcomm_LICENSE.pdf" "$app\licenses\"
  Copy-Item "$here\check-npu.bat" "$app\"
}
# the page has ONNX Runtime too
Copy-Item "$parts\ort\onnxruntime\LICENSE" "$app\licenses\onnxruntime.txt"
Copy-Item "$parts\ort\onnxruntime\ThirdPartyNotices.txt" "$app\licenses\onnxruntime-third-party.txt"
Copy-Item "$wv\LICENSE.txt" "$app\licenses\webview2.txt"
Copy-Item "$wv\NOTICE.txt" "$app\licenses\webview2-third-party.txt"
foreach ($m in "tracknet", "yolox") { Copy-Item "$app\app\models\$m-LICENSE.txt" "$app\licenses\$m.txt" }
Get-Content "$repo\node_modules\@mediapipe\tasks-vision\LICENSE", "$repo\node_modules\@mediapipe\tasks-vision\NOTICE" -Encoding UTF8 | Set-Content "$app\licenses\mediapipe.txt" -Encoding UTF8
Copy-Item "$repo\node_modules\react\LICENSE" "$app\licenses\react.txt"
$readme = if ($X64) { "readme-x64.txt" } else { "readme.txt" }
Copy-Item "$here\$readme" (Join-Path $app ([string][char]0x4F7F + [char]0x7528 + [char]0x8BF4 + [char]0x660E + ".txt"))

"{0:N0} MB in {1}" -f ((Get-ChildItem $app -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), $app
if (-not $NoZip) {
  $zip = "$app.zip"
  if (Test-Path $zip) { Remove-Item $zip }
  [IO.Compression.ZipFile]::CreateFromDirectory($app, $zip, [IO.Compression.CompressionLevel]::Fastest, $true)
  "{0:N0} MB {1}" -f ((Get-Item $zip).Length / 1MB), $zip
}
