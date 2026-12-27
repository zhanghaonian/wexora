<#
.SYNOPSIS
    确保存在代码签名证书 build\wexora-signing.pfx；不存在则生成自签名证书。

.DESCRIPTION
    输出证书路径（stdout）。密码取 $env:WEXORA_SIGN_PASSWORD，默认 "wexora"。
    使用 .NET CertificateRequest 生成，不依赖 Microsoft.PowerShell.Security /
    PKI 模块或 Cert: PSDrive —— GitHub Actions 的 pwsh 有时加载不了这些模块。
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

$rsa = $null
try {
    $rsa = [System.Security.Cryptography.RSA]::Create(2048)
    $subject = New-Object System.Security.Cryptography.X509Certificates.X500DistinguishedName("CN=Wexora")
    $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
        $subject,
        $rsa,
        [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    # 代码签名 EKU：1.3.6.1.5.5.7.3.3
    $oids = New-Object System.Security.Cryptography.OidCollection
    [void]$oids.Add((New-Object System.Security.Cryptography.Oid("1.3.6.1.5.5.7.3.3")))
    $eku = New-Object System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension($oids, $false)
    [void]$request.CertificateExtensions.Add($eku)
    $basic = New-Object System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension($false, $false, 0, $true)
    [void]$request.CertificateExtensions.Add($basic)
    $cert = $request.CreateSelfSigned(
        [DateTimeOffset]::Now.AddDays(-1),
        [DateTimeOffset]::Now.AddYears(10))
    $pfxBytes = $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $Password)
    [System.IO.File]::WriteAllBytes($CertPath, $pfxBytes)
}
finally {
    if ($rsa -ne $null) { $rsa.Dispose() }
}

Write-Output $CertPath
