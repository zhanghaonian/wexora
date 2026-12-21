<#
.SYNOPSIS
    撤销 scripts\trust-wexora-cert.ps1 的安装（从本机受信任存储中移除 Wexora 证书）。
#>
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$CertPath = Join-Path $Root "build\wexora-signing.pfx"
$Principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error "需要管理员权限。"
}
$Password = $env:WEXORA_SIGN_PASSWORD
if (-not $Password) { $Password = "wexora" }
$Secure = ConvertTo-SecureString -String $Password -Force -AsPlainText
$Cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($CertPath, $Secure)
$Thumb = $Cert.Thumbprint
foreach ($StoreName in @("Root", "TrustedPublisher")) {
    $Store = New-Object System.Security.Cryptography.X509Certificates.X509Store($StoreName, "LocalMachine")
    $Store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    foreach ($c in @($Store.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint, $Thumb, $false))) {
        $Store.Remove($c)
        Write-Host "[wexora] 已从 LocalMachine\$StoreName 移除"
    }
    $Store.Close()
}
Write-Host "[wexora] 完成。" -ForegroundColor Green