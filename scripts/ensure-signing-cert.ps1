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
$Cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Wexora" -KeyUsage DigitalSignature -KeyAlgorithm RSA -KeyLength 2048 -NotAfter (Get-Date).AddYears(10) -CertStoreLocation "Cert:\CurrentUser\My"
try {
    # 不依赖 Microsoft.PowerShell.Security 的 Cert: PSDrive / Export-PfxCertificate：
    # GitHub Actions 的 pwsh 有时加载不了该模块，直接走 .NET 导出 PFX。
    $pfxBytes = $Cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $Password)
    [System.IO.File]::WriteAllBytes($CertPath, $pfxBytes)
}
finally {
    try {
        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store(
            [System.Security.Cryptography.X509Certificates.StoreName]::My,
            [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)
        $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        $store.Remove($Cert)
        $store.Close()
    }
    catch {
        # 证书残留在 CurrentUser\My 不影响构建；自签名证书 10 年后自然过期。
    }
}
Write-Output $CertPath
