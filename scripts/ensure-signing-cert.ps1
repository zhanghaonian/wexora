<#
.SYNOPSIS
    确保存在代码签名证书 build\wexora-signing.pfx；不存在则生成自签名证书。

.DESCRIPTION
    输出证书路径（stdout）。密码取 $env:WEXORA_SIGN_PASSWORD，默认 "wexora"。
    自签名证书只去掉「未知发布者」；SmartScreen 的「无法识别的应用」仍需受信任
    的 OV/EV 证书才能真正消除（见 README）。
#>
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$BuildDir = Join-Path $Root "build"
$CertPath = Join-Path $BuildDir "wexora-signing.pfx"
$Password = $env:WEXORA_SIGN_PASSWORD
if (-not $Password) { $Password = "wexora" }

if (Test-Path -LiteralPath $CertPath) {
    Write-Output $CertPath
    exit 0
}
if (-not (Test-Path -LiteralPath $BuildDir)) { New-Item -ItemType Directory -Path $BuildDir -Force | Out-Null }
Write-Host "[wexora] 生成自签名代码签名证书：$CertPath"
try {
    $Secure = ConvertTo-SecureString -String $Password -Force -AsPlainText
}
catch {
    # GitHub Actions 的 pwsh 有时加载不了 Microsoft.PowerShell.Security 模块，
    # 直接用 .NET 构造 SecureString，避免自签名证书步骤阻断打包。
    $Secure = New-Object System.Security.SecureString
    foreach ($ch in $Password.ToCharArray()) { [void]$Secure.AppendChar($ch) }
    $Secure.MakeReadOnly()
}
$Cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Wexora" -KeyUsage DigitalSignature -KeyAlgorithm RSA -KeyLength 2048 -NotAfter (Get-Date).AddYears(10) -CertStoreLocation "Cert:\CurrentUser\My"
Export-PfxCertificate -Cert $Cert.PSPath -FilePath $CertPath -Password $Secure | Out-Null
Remove-Item -LiteralPath $Cert.PSPath -ErrorAction SilentlyContinue
Write-Output $CertPath
