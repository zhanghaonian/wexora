<#
.SYNOPSIS
    把 Wexora 代码签名证书安装为「受信任的发布者」，消除 Windows SmartScreen 的
    「Windows 已保护你的电脑 / 无法识别的应用」蓝色拦截窗口。

.DESCRIPTION
    需要管理员权限：右键「以管理员身份运行」，或在管理员 PowerShell 中执行
        powershell -ExecutionPolicy Bypass -File scripts\trust-wexora-cert.ps1

    只做两件事（都只针对本机）：
      1. 把 build\wexora-signing.pfx 的公开证书加入 LocalMachine\Root
      2. 加入 LocalMachine\TrustedPublisher

    这样 Windows 会认为 Wexora.exe / Wexora-core.exe / 安装包 的签名来自受信任的
    发布者，SmartScreen 不再拦截，双击即可运行。

    安全性说明（请先阅读）：
      * 该证书是自签名的，只适合本机开发 / 自用；
      * 加入 Root 后，任何用同一张证书签名的程序都会被视为受信任；
      * 只影响本机。分发给别人的电脑时，对方也要执行本脚本；
        若要求「开箱即信」，唯一正规方案是购买受信任 CA 的 OV/EV 代码签名证书。

    撤销：scripts\untrust-wexora-cert.ps1
#>
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$CertPath = Join-Path $Root "build\wexora-signing.pfx"
if (-not (Test-Path -LiteralPath $CertPath)) {
    Write-Error "找不到证书 $CertPath，请先运行 scripts\ensure-signing-cert.ps1"
}
$Principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error "需要管理员权限。请右键「以管理员身份运行」后再执行。"
}
$Password = $env:WEXORA_SIGN_PASSWORD
if (-not $Password) { $Password = "wexora" }
$Secure = ConvertTo-SecureString -String $Password -Force -AsPlainText
$Cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($CertPath, $Secure)
$CerPath = Join-Path $env:TEMP "wexora-signing.cer"
[System.IO.File]::WriteAllBytes($CerPath, $Cert.Export("Cert"))
foreach ($StoreName in @("Root", "TrustedPublisher")) {
    $Store = New-Object System.Security.Cryptography.X509Certificates.X509Store($StoreName, "LocalMachine")
    $Store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    $Store.Add((New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($CerPath)))
    $Store.Close()
    Write-Host "[wexora] 已加入 LocalMachine\$StoreName"
}
Remove-Item -LiteralPath $CerPath -Force -ErrorAction SilentlyContinue
Write-Host "[wexora] 完成。现在双击 Wexora.exe 不应再出现蓝色拦截窗口。" -ForegroundColor Green