# 生成本地自签名代码签名证书（仅用于本机测试，P0-16）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\selfsign.ps1
#
# 注意：自签名证书不会被 Windows SmartScreen 信任，只适合本机验证签名链路。
# 正式分发请购买 OV/EV 证书，并用 scripts\sign-exe.ps1 签名。

param(
  [string]$OutDir = "",
  [string]$Password = "wexora-local"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutDir)) { $OutDir = Join-Path $root "dist" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$secure = ConvertTo-SecureString -String $Password -Force -AsPlainText
$cert = New-SelfSignedCertificate `
  -Type CodeSigningCert `
  -Subject "CN=Wexora Local Code Signing" `
  -KeyUsage DigitalSignature `
  -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.3") `
  -CertStoreLocation "Cert:\CurrentUser\My" `
  -NotAfter (Get-Date).AddYears(2)

$pfx = Join-Path $OutDir "wexora-selfsigned.pfx"
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $secure | Out-Null

Write-Host "证书已生成：$pfx"
Write-Host "Thumbprint：$($cert.Thumbprint)"
Write-Host "签名："
Write-Host "  powershell -ExecutionPolicy Bypass -File scripts\sign-exe.ps1 -CertPath $pfx -CertPassword $Password"
Write-Host "注意：自签名证书不会被 SmartScreen 信任，仅用于本机测试。"
