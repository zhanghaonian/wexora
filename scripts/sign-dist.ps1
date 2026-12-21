# 给 dist 下所有可执行产物签名（P0-16）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\sign-dist.ps1 `
#     -CertPath .\wexora.pfx -CertPassword $env:CSC_KEY_PASSWORD
#
# 签名对象：
#   - dist\win-unpacked\Wexora.exe（Rust 启动器）
#   - dist\win-unpacked\Wexora-core.exe（Electron 主程序）
#   - dist\*.exe（NSIS 安装包 / portable）
#
# 正式分发请用 OV/EV 证书；自签名只适合本机验证。

param(
  [string]$CertPath = "",
  [string]$CertPassword = "",
  [string]$DistDir = "",
  [string]$TimestampUri = "http://timestamp.digicert.com"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($DistDir)) { $DistDir = Join-Path $root "dist" }

if ([string]::IsNullOrWhiteSpace($CertPath)) { $CertPath = $env:CSC_LINK }
if ([string]::IsNullOrWhiteSpace($CertPassword)) { $CertPassword = $env:CSC_KEY_PASSWORD }

if ([string]::IsNullOrWhiteSpace($CertPath)) {
  Write-Error "缺少证书：传 -CertPath 或设置 CSC_LINK。"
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
  Write-Error "找不到 signtool.exe。请安装 Windows SDK。"
  exit 2
}

$targets = @()
$unpacked = Join-Path $DistDir "win-unpacked"
foreach ($name in @("Wexora.exe", "Wexora-core.exe")) {
  $path = Join-Path $unpacked $name
  if (Test-Path $path) { $targets += $path }
}
if (Test-Path $DistDir) {
  $targets += Get-ChildItem -Path $DistDir -Filter "*.exe" -File | ForEach-Object { $_.FullName }
}
$targets = $targets | Sort-Object -Unique

if ($targets.Count -eq 0) {
  Write-Error "dist 下没有可签名的 exe：$DistDir"
  exit 2
}

$failed = 0
foreach ($target in $targets) {
  Write-Host "签名：$target"
  & $signtool sign /fd SHA256 /f $CertPath /p $CertPassword /tr $TimestampUri /td SHA256 $target
  if ($LASTEXITCODE -ne 0) {
    Write-Error "签名失败（$LASTEXITCODE）：$target"
    $failed++
  }
}

if ($failed -gt 0) { exit $failed }
Write-Host "完成。可用 scripts\verify-signature.ps1 检查。"
