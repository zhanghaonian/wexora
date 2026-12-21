# 给打包产物签名（P0-16）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\sign-exe.ps1 `
#     -CertPath .\wexora.pfx -CertPassword $env:CSC_KEY_PASSWORD
#
# 或者用环境变量（electron-builder 同款）：
#   $env:CSC_LINK = ".\wexora.pfx"
#   $env:CSC_KEY_PASSWORD = "..."
#   powershell -ExecutionPolicy Bypass -File scripts\sign-exe.ps1
#
# 签名对象：dist\win-unpacked\Wexora.exe（Rust 启动器）与
# dist\win-unpacked\Wexora-core.exe（Electron 主程序）。两者都签，
# 避免 SmartScreen 只认其中一个。

param(
  [string]$CertPath = "",
  [string]$CertPassword = "",
  [string]$Path = "",
  [string]$TimestampUri = "http://timestamp.digicert.com"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$unpacked = Join-Path $root "dist\win-unpacked"

if ([string]::IsNullOrWhiteSpace($CertPath)) { $CertPath = $env:CSC_LINK }
if ([string]::IsNullOrWhiteSpace($CertPassword)) { $CertPassword = $env:CSC_KEY_PASSWORD }

if ([string]::IsNullOrWhiteSpace($CertPath)) {
  Write-Error "缺少证书：传 -CertPath 或设置 CSC_LINK。未签名时 Windows SmartScreen 会拦截。"
  exit 2
}
if (-not (Test-Path $CertPath)) {
  Write-Error "证书不存在：$CertPath"
  exit 2
}

$signtool = $null
$cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
if ($null -ne $cmd) {
  $signtool = $cmd.Source
} else {
  $candidates = @(
    "C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe",
    "C:\Program Files (x86)\Windows Kits\10\bin\*\x86\signtool.exe"
  )
  foreach ($pattern in $candidates) {
    $found = Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
    if ($null -ne $found) { $signtool = $found.FullName; break }
  }
}
if ([string]::IsNullOrWhiteSpace($signtool)) {
  Write-Error "找不到 signtool.exe。请安装 Windows SDK，或改用 Set-AuthenticodeSignature。"
  exit 2
}

$targets = @()
if ([string]::IsNullOrWhiteSpace($Path)) {
  $targets += Join-Path $unpacked "Wexora.exe"
  $targets += Join-Path $unpacked "Wexora-core.exe"
} else {
  $targets += $Path
}

foreach ($target in $targets) {
  if (-not (Test-Path $target)) {
    Write-Warning "跳过不存在的文件：$target"
    continue
  }
  Write-Host "签名：$target"
  & $signtool sign /fd SHA256 /f $CertPath /p $CertPassword /tr $TimestampUri /td SHA256 $target
  if ($LASTEXITCODE -ne 0) {
    Write-Error "签名失败（$LASTEXITCODE）：$target"
    exit $LASTEXITCODE
  }
}

Write-Host "完成。可用 scripts\verify-signature.ps1 检查。"
