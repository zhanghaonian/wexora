# 检查打包产物的 Authenticode 签名（P0-16）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\verify-signature.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\verify-signature.ps1 -Path dist\win-unpacked\Wexora.exe

param(
  [string]$Path = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$unpacked = Join-Path $root "dist\win-unpacked"

$targets = @()
if ([string]::IsNullOrWhiteSpace($Path)) {
  $targets += Join-Path $unpacked "Wexora.exe"
  $targets += Join-Path $unpacked "Wexora-core.exe"
} else {
  $targets += $Path
}

$failed = 0
foreach ($target in $targets) {
  if (-not (Test-Path $target)) {
    Write-Warning "不存在：$target"
    $failed++
    continue
  }
  $sig = Get-AuthenticodeSignature $target
  $status = $sig.Status
  $subject = $sig.SignerCertificate.Subject
  Write-Host ("{0}`n  Status: {1}`n  Signer: {2}" -f $target, $status, $subject)
  if ($status -ne "Valid") { $failed++ }
}

if ($failed -gt 0) {
  Write-Error "有 $failed 个文件未通过签名校验。"
  exit 1
}
Write-Host "全部通过。"
