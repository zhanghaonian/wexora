<#
.SYNOPSIS
    构建 Wexora 的 Windows 可执行文件。

.DESCRIPTION
    流程（每一步失败即停，并给出可操作的提示）：
      0. 前置检查：node / npm 在 PATH 里可用
      1. npm run build        —— vite 构建 React 到 web/，tsc 编译壳到 shell/dist/
                               （-SkipWeb 跳过，沿用已有产物）
      2. 确认 shell/dist/main.js、shell/dist/preload.js 存在（-SkipShell 跳过）
      3. node scripts/make-icon.mjs —— 从 src/assets/logo.png 生成 shell/assets/app.ico
      4. 校验 web/index.html 与 shell/assets/app.ico
      5. npx electron-builder --win [--dir]

    产物：
      - 默认（NSIS）：dist\Wexora Setup <version>.exe（安装包）+ dist\win-unpacked\Wexora.exe
      - -Dir（仅解包，不装 NSIS）：dist\win-unpacked\Wexora.exe

    打包只读资源：web\ 与 shell\dist\ 进 asar；shell\assets\ 作为 extraResources
    放到 resources\assets（窗口 / 托盘图标运行时读取）。可写数据不放包里。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1
    powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Dir
    powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -SkipWeb -Dir
#>
param(
    # 只跳过 vite 前端构建；后端（server/dist）与壳（shell/dist）仍会重新编译。
    # 改壳后必须走这条路，否则打出来的是旧 main.js。
    [switch]$SkipWeb,
    # 跳过 shell\dist\main.js / preload.js 存在性校验
    [switch]$SkipShell,
    # 跳过全部构建（server / web / shell 都不编译），只用现成产物
    [switch]$SkipBuild,
    # 只解包（electron-builder --dir），不构建 NSIS 安装包
    [switch]$Dir,
    # 构建后推送到 GitHub Releases（需要 GH_TOKEN / GITHUB_TOKEN）
    [switch]$Publish,
    # 跳过发布门禁（release:gate --strict + sca）。默认**不跳过**：本地出包同样受门禁约束。
    # 只在明确知道自己在做什么时用（例如纯 UI 调试包），CI / 发版路径从不传这个开关。
    [switch]$SkipReleaseGate
)

$ErrorActionPreference = "Stop"
# U-2：发布包（-Publish / dist:publish）强制要求两个主 exe 签名有效，不允许 best-effort 放行。
if ($Publish) { $env:WEXORA_REQUIRE_SIGNED = "1" }
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# 原生程序（npm / node / npx）经常把普通提示写到 stderr（npm 的 deprecated
# 警告、node 的实验特性提示…）。PowerShell 5.1 在调用方重定向了输出时
# （CI 里常见的 `build-exe.ps1 > build.log 2>&1`）会把 stderr 包装成
# NativeCommandError，再被 $ErrorActionPreference = "Stop" 升级为终止错误 ——
# 明明成功却中断构建。因此原生程序一律在 "Continue" 下执行，成败只看退出码。
function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Command,
        [Parameter(Mandatory = $true)][string]$FailMessage
    )
    $ErrorActionPreference = "Continue"
    # 把 stderr 并进 stdout 一起转发：直接 `& $Command` 时，PowerShell 会把子进程的
    # stderr 行包装成 ErrorRecord 并染成红色，看着像失败，其实只是普通输出。
    & $Command 2>&1 | ForEach-Object {
        if ($_ -is [System.Management.Automation.ErrorRecord]) {
            Write-Host $_.ToString()
        } else {
            Write-Host $_
        }
    }
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        throw "$FailMessage（退出码 $code）"
    }
}

function Format-Size {
    param([long]$Bytes)
    if ($Bytes -ge 1MB) { return "{0:N1} MB" -f ($Bytes / 1MB) }
    return "{0:N1} KB" -f ($Bytes / 1KB)
}

function Get-DirSize {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return [long]0 }
    $sum = (Get-ChildItem $Path -Recurse -File -Force -ErrorAction SilentlyContinue |
        Measure-Object -Property Length -Sum).Sum
    if (-not $sum) { return [long]0 }
    return [long]$sum
}

Write-Host "==> Wexora 打包（$root）" -ForegroundColor Cyan
if ($SkipBuild) { Write-Host "    -SkipBuild：跳过全部构建，沿用现有 web\ 与 shell\dist\" -ForegroundColor Yellow }
elseif ($SkipWeb) { Write-Host "    -SkipWeb：跳过 vite，仍重新编译 server\ 与 shell\" -ForegroundColor Yellow }
if ($SkipShell) { Write-Host "    -SkipShell：跳过 shell\dist 产物校验" -ForegroundColor Yellow }
if ($Dir) { Write-Host "    -Dir：只解包，不构建 NSIS 安装包" -ForegroundColor Yellow }

# ---------------------------------------------------------------- 0. 前置检查
Write-Host "`n==> 前置检查：node / npm" -ForegroundColor Cyan
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "找不到 node。请先安装 Node.js 18+ 并确保它在 PATH 里：https://nodejs.org"
}
$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npmCmd) {
    throw "找不到 npm。它通常和 node 一起安装；请检查 Node.js 安装或 PATH。"
}
Invoke-Native { & node -v } -FailMessage "node 不可用"
Invoke-Native { & npm -v } -FailMessage "npm 不可用"

# electron-builder 是打包期的必需依赖（devDependency）。不主动 npm install：
# 依赖由基座统一管理，这里只在缺失时给出明确提示。
if (-not (Test-Path (Join-Path $root "node_modules\electron-builder"))) {
    throw "node_modules\electron-builder 不存在。请先运行 npm install（依赖由基座统一管理，本脚本不自动安装）。"
}

# ---------------------------------------------------------------- 1. 构建
if ($SkipBuild) {
    Write-Host "`n==> 跳过全部构建（-SkipBuild）" -ForegroundColor DarkGray
}
elseif ($SkipWeb) {
    # 只跳 vite：server / shell 必须重新编译，否则改完壳打出来还是旧代码。
    Write-Host "`n==> 构建后端与壳（-SkipWeb：跳过 vite）" -ForegroundColor Cyan
    Invoke-Native { & npm run build:server } -FailMessage "npm run build:server 失败（server tsc 报错，见上方输出）"
    Invoke-Native { & npm run build:shell } -FailMessage "npm run build:shell 失败（shell tsc 报错，见上方输出）"
}
else {
    Write-Host "`n==> 构建前端（vite -> web\）与壳（tsc -> shell\dist\）" -ForegroundColor Cyan
    Invoke-Native { & npm run build } -FailMessage "npm run build 失败（前端 vite 或壳 tsc 报错，见上方输出）"
}

# ---------------------------------------------------------------- 2. 壳产物
if (-not $SkipShell) {
    Write-Host "`n==> 校验壳产物" -ForegroundColor Cyan
    foreach ($rel in @("shell\dist\main.js", "shell\dist\preload.js")) {
        $file = Join-Path $root $rel
        if (-not (Test-Path $file)) {
            throw "壳产物缺失：$file。先运行 npm run build:shell，或加 -SkipShell 跳过校验。"
        }
        Write-Host "    $rel  ($(Format-Size (Get-Item $file).Length))" -ForegroundColor DarkGray
    }
    # 自研后端（server/）也进包：壳会把它拉起来当宿主。
    $serverEntry = Join-Path $root "server\dist\index.js"
    if (-not (Test-Path $serverEntry)) {
        throw "后端产物缺失：$serverEntry。先运行 npm run build:server，或加 -SkipShell 跳过校验。"
    }
    Write-Host "    server\dist\index.js  ($(Format-Size (Get-Item $serverEntry).Length))" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------- 2b. 后端依赖与启动器
# 这两步以前只在 npm run pack / dist 里做，build.bat -> build-exe.ps1 完全跳过。
# 结果：extraResources 里声明的 server/node_modules 不存在，afterPack 又硬性要求
# 启动器存在，干净机器上必然打出「双击后后端 ERR_MODULE_NOT_FOUND」的坏包。
# Windows 上 rustup 默认装在 %USERPROFILE%\.cargo\bin，但不一定写进 PATH（本机实测如此）。
if (-not (Get-Command rustc -ErrorAction SilentlyContinue)) {
    $cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
    if (Test-Path (Join-Path $cargoBin "rustc.exe")) {
        $env:Path = "$cargoBin;$env:Path"
    }
}
$launcher = Join-Path $root "shell\launcher\wexora-launcher.exe"
$serverModules = Join-Path $root "server\node_modules\@deepseek-ai\cordis\package.json"
$serverManifest = Join-Path $root "server\node_modules\.wexora-collected.json"
Write-Host "`n==> 准备后端依赖与沙箱兼容启动器" -ForegroundColor Cyan
# E-6：-SkipBuild 也不能沿用陈旧的 server\node_modules——manifest 必须比
# package-lock.json 与 package.json 新，且自检清单存在。
$depsFresh = $false
if ((Test-Path $serverModules) -and (Test-Path $serverManifest)) {
    $mTime = (Get-Item $serverManifest).LastWriteTimeUtc
    $lockTime = (Get-Item (Join-Path $root "package-lock.json")).LastWriteTimeUtc
    $pkgTime = (Get-Item (Join-Path $root "package.json")).LastWriteTimeUtc
    if ($mTime -gt $lockTime -and $mTime -gt $pkgTime) { $depsFresh = $true }
}
if ($SkipBuild -and $depsFresh -and (Test-Path $launcher)) {
    Write-Host "    -SkipBuild：server\node_modules 清单新鲜（manifest 晚于 lockfile/package.json），沿用现有产物" -ForegroundColor DarkGray
}
elseif ($SkipBuild -and (Test-Path $serverModules)) {
    Write-Host "    -SkipBuild：server\node_modules 清单缺失或已过期，重新执行 collect:server（仅依赖重收集）" -ForegroundColor Yellow
    Invoke-Native { & npm run collect:server } -FailMessage "收集后端依赖失败（npm run collect:server）"
}
else {
    Invoke-Native { & npm run collect:server } -FailMessage "收集后端依赖失败（npm run collect:server）"
    Invoke-Native { & npm run build:launcher } -FailMessage "编译启动器失败（npm run build:launcher，检查 rustc 是否在 PATH）"
}
foreach ($required in @($serverModules, $launcher)) {
    if (-not (Test-Path $required)) {
        throw "打包前置产物缺失：$required"
    }
    Write-Host "    $required  ($(Format-Size (Get-Item $required).Length))" -ForegroundColor DarkGray
}

# ---------------------------------------------------------------- 3. 图标
$ico = Join-Path $root "shell\assets\app.ico"
Write-Host "`n==> 生成 Windows 图标（shell\assets\app.ico）" -ForegroundColor Cyan
try {
    Invoke-Native { & node (Join-Path $root "scripts\make-icon.mjs") } -FailMessage "图标生成失败（缺 Pillow 或 png2icons）"
}
catch {
    # 图标是构建期便利性步骤，不是打包硬前提。仓库里已有可用 app.ico 时，
    # 没有 Python/Pillow 的机器也应能完成打包，而不是卡死在这里。
    if ((Test-Path $ico) -and (Get-Item $ico).Length -gt 0) {
        Write-Host "    警告：图标重生成失败，沿用现有 app.ico：$($_.Exception.Message)" -ForegroundColor Yellow
    }
    else {
        throw
    }
}

# ---------------------------------------------------------------- 3b. 安装界面品牌资源
# 生成 NSIS 自定义头图 / 侧栏 / 图标（Pillow 仅构建期需要；资源已纳入 git，
# 无 Pillow 时沿用仓库现成 BMP/ICO，不阻断打包）。
Write-Host "`n==> 生成自定义安装界面资源" -ForegroundColor Cyan
$assetScript = Join-Path $root "scripts\make-installer-assets.py"
try {
    Invoke-Native { & python $assetScript } -FailMessage "安装界面资源生成失败"
}
catch {
    $bmpHeader = Join-Path $root "installer\installerHeader.bmp"
    $bmpSidebar = Join-Path $root "installer\installerSidebar.bmp"
    if ((Test-Path $bmpHeader) -and (Test-Path $bmpSidebar)) {
        Write-Host "    警告：未找到 Pillow，沿用仓库现有安装界面资源：$($_.Exception.Message)" -ForegroundColor Yellow
    }
    else {
        throw
    }
}

# ---------------------------------------------------------------- 4. 产物校验
Write-Host "`n==> 校验打包输入" -ForegroundColor Cyan
$webIndex = Join-Path $root "web\index.html"
if (-not (Test-Path $webIndex)) {
    throw "前端产物缺失：$webIndex。先运行 npm run build:web，或去掉 -SkipWeb。"
}
if (-not (Test-Path $ico) -or (Get-Item $ico).Length -le 0) {
    throw "图标缺失或为空：$ico"
}
Write-Host "    web\index.html  ($(Format-Size (Get-Item $webIndex).Length))" -ForegroundColor DarkGray
Write-Host "    shell\assets\app.ico  ($(Format-Size (Get-Item $ico).Length))" -ForegroundColor DarkGray

# package.json 的 files 只收 shell\dist\/**、web\/**、package.json；漏了任一项
# 都会打出「双击白屏 / 图标不更新」的包，所以这里提前拦一道。
$pkg = Get-Content (Join-Path $root "package.json") -Raw | ConvertFrom-Json
$productName = [string]$pkg.build.productName
if (-not $productName) { $productName = "Wexora" }
$version = [string]$pkg.version
Write-Host "    产品：$productName  $version" -ForegroundColor DarkGray

# electron-builder 会去 asar 里找 package.json 的 main；指向不存在的文件时它只在
# 打包末尾报一句 "Application entry file ... does not exist"，看不出是配置漂移。
# 壳的入口已编译到 shell\dist\main.js（源码态 shell\main.js 是 .gitignore 里的旧产物），
# 所以这里提前把 main 与实际入口对齐检查。
$mainEntry = [string]$pkg.main
if (-not $mainEntry) { $mainEntry = "shell/dist/main.js" }
$mainPath = Join-Path $root ($mainEntry -replace "/", "\")
if (-not (Test-Path $mainPath)) {
    throw ("package.json 的 main 指向不存在的文件：{0}（实际入口应为 shell/dist/main.js）。" +
        "请把 package.json 的 `"main`" 改成 `"shell/dist/main.js`" 后重跑。") -f $mainEntry
}
if ($mainEntry -notlike "*shell/dist/main.js*") {
    Write-Host "    警告：package.json 的 main 是 $mainEntry，而壳编译产物在 shell\dist\main.js。" -ForegroundColor Yellow
    Write-Host "          打包能过检查但运行时可能找不到入口，建议改成 shell/dist/main.js。" -ForegroundColor Yellow
}

# ---------------------------------------------------------------- 4b. 打包环境
# electron-builder 会先清空 dist\win-unpacked 再写入。上一次跑起来的 Wexora.exe
# （或残留的 app-builder.exe）会让这些文件被占用，清空失败：
#   ⨯ remove dist\win-unpacked\d3dcompiler_47.dll: Access is denied
# 表现为「产物其实已更新，脚本报失败」。所以打包前主动收一遍残留进程。
Write-Host "`n==> 清理占用 dist 的残留进程" -ForegroundColor Cyan
$busyProcs = @(Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -in @("Wexora", "Wexora-core", "wexora-sandbox", "app-builder", "makensis") })
if ($busyProcs.Count -eq 0) {
    Write-Host "    无残留进程" -ForegroundColor DarkGray
}
else {
    foreach ($p in $busyProcs) {
        Write-Host "    结束进程 $($p.ProcessName) (PID $($p.Id))" -ForegroundColor Yellow
    }
    $busyProcs | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

# electron-builder 下载的工具链缓存在 %LOCALAPPDATA%\electron-builder\Cache 下，
# 由 app-builder 调 7za 解压。但 winCodeSign / nsis 归档里含指向 macOS 库的符号
# 链接，Windows 默认没有创建符号链接的权限，解压会报：
#   ERROR: Cannot create symbolic link : 客户端没有所需的特权 : ...\darwin\10.12\lib\libssl.dylib
# 这个 -snld 参数是 app-builder 自己加的，挡不住。变通办法：手动预解压到
# electron-builder 会复用的固定名缓存目录（<name>-<version>），之后它发现目录已在
# 就跳过下载/解压。缺的两个 darwin 符号链接 Windows 打包用不到。
# 缓存目录可由 ELECTRON_BUILDER_CACHE 覆盖，脚本跟随该变量。
Write-Host "`n==> 预解压 electron-builder 工具缓存（绕开符号链接权限）" -ForegroundColor Cyan
$cacheRoot = if ($env:ELECTRON_BUILDER_CACHE) { $env:ELECTRON_BUILDER_CACHE } else { Join-Path $env:LOCALAPPDATA "electron-builder\Cache" }
$sevenZip = Join-Path $root "node_modules\7zip-bin\win\x64\7za.exe"
# 键名 -> 版本目录名 -> 归档内用于识别的标记文件
$bins = @(
    @{ Name = "winCodeSign";    Version = "2.6.0";  Marker = "windows-10\x64\signtool.exe" },
    @{ Name = "nsis";           Version = "3.0.4.1"; Marker = "makensis.exe" },
    @{ Name = "nsis-resources"; Version = "3.4.1";  Marker = "plugins" }
)
if (-not (Test-Path $sevenZip)) {
    Write-Host "    跳过：未找到 $sevenZip" -ForegroundColor DarkGray
}
elseif (-not (Test-Path $cacheRoot)) {
    Write-Host "    跳过：缓存目录不存在 $cacheRoot" -ForegroundColor DarkGray
}
else {
    # 归档不一定在 cacheRoot 顶层：winCodeSign 的 .7z 在 <cache>\winCodeSign\ 下，
    # nsis 的在 <cache>\nsis\ 下。7za 对损坏归档会往 stderr 写东西，在 Stop 下会被
    # 提升成终止错误，所以这里临时切到 Continue，只看退出码。
    $archiveList = @{}
    foreach ($archive in @(Get-ChildItem $cacheRoot -Recurse -File -Filter "*.7z" -ErrorAction SilentlyContinue)) {
        $ErrorActionPreference = "Continue"
        $listing = @(& $sevenZip l -ba $archive.FullName 2>&1 | ForEach-Object { $_.ToString() })
        $ErrorActionPreference = "Stop"
        if ($LASTEXITCODE -eq 0 -and $listing.Count -gt 0) {
            $archiveList[$archive.FullName] = $listing
        }
    }
    foreach ($bin in $bins) {
        $dest = Join-Path (Join-Path $cacheRoot $bin.Name) "$($bin.Name)-$($bin.Version)"
        if (Test-Path $dest) {
            Write-Host "    $($bin.Name)-$($bin.Version) 已解压" -ForegroundColor DarkGray
            continue
        }
        $hit = $null
        foreach ($archive in $archiveList.Keys) {
            if ($archiveList[$archive] -match [regex]::Escape($bin.Marker)) { $hit = $archive; break }
        }
        if (-not $hit) {
            Write-Host "    $($bin.Name)-$($bin.Version) 缓存里没有可用归档，交由 electron-builder 自行下载" -ForegroundColor DarkGray
            continue
        }
        $ErrorActionPreference = "Continue"
        & $sevenZip x -bd $hit "-o$dest" 2>&1 | Out-Null
        $ErrorActionPreference = "Stop"
        if (Test-Path (Join-Path $dest ($bin.Marker -replace "\\", "\"))) {
            Write-Host "    已预解压 $(Split-Path $hit -Leaf) -> $($bin.Name)-$($bin.Version)" -ForegroundColor Green
        }
        else {
            Write-Host "    警告：预解压 $hit 后仍找不到 $($bin.Marker)" -ForegroundColor Yellow
        }
    }
}
# ---------------------------------------------------------------- 4b. 代码签名证书
# 生成（或复用）自签名证书，并导出 CSC_LINK / CSC_KEY_PASSWORD，让 electron-builder
# 顺带签上 NSIS 安装包。没有受信任 CA 证书时，自签名只能去掉「未知发布者」；
# SmartScreen 的「无法识别的应用」仍会提示（见 README）。
try {
    $certPath = & (Join-Path $PSScriptRoot "ensure-signing-cert.ps1") 2>&1 |
        ForEach-Object { $_.ToString() } | Select-Object -Last 1
    if (-not $certPath -or -not (Test-Path $certPath)) {
        throw "证书路径无效：$certPath"
    }
    $env:CSC_LINK = $certPath
    if (-not $env:CSC_KEY_PASSWORD) {
        if ($env:WEXORA_SIGN_PASSWORD) { $env:CSC_KEY_PASSWORD = $env:WEXORA_SIGN_PASSWORD } else { $env:CSC_KEY_PASSWORD = "wexora" }
    }
    Write-Host "    代码签名证书：$certPath" -ForegroundColor DarkGray
}
catch {
    $env:CSC_LINK = $null
    Write-Host "    警告：无法准备代码签名证书，本次不打签名：$($_.Exception.Message)" -ForegroundColor Yellow
    if ($env:WEXORA_REQUIRE_SIGNED -eq "1") {
        throw "WEXORA_REQUIRE_SIGNED=1 要求签名，但证书不可用：$($_.Exception.Message)"
    }
}

# ---------------------------------------------------------------- 4c. 清理旧产物
# afterSign 会扫描 dist 下所有 exe；上次构建遗留的安装包 / 测试包没签名时会误报。
# 同时避免 dist 里同时存在多个版本，用户双击到旧安装包。
Write-Host "`n==> 清理上次构建的 exe 产物" -ForegroundColor Cyan
$stale = @(Get-ChildItem (Join-Path $root "dist") -File -ErrorAction SilentlyContinue |
    Where-Object {
        $_.Name -like "Wexora Setup *.exe" -or
        $_.Name -like "Wexora *.exe" -or
        $_.Name -eq "test-portable.exe" -or
        $_.Name -like "*.blockmap"
    })
foreach ($file in $stale) {
    Write-Host "    删除 $($file.Name)" -ForegroundColor DarkGray
    Remove-Item -LiteralPath $file.FullName -Force -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------- 4d. 发布门禁
# E-1：`release:gate --strict` 与 `sca` 以前只存在于 package.json 里，没有任何出包路径
# 会执行它们——SBOM 命中 critical、或最近一次 live eval 未通过，照样出包。
# 现在两道门禁都拦在 electron-builder 之前：证据先采集（采不到就失败），门禁失败即终止。
Write-Host "`n==> 发布门禁（release:gate --strict + sca）" -ForegroundColor Cyan
if ($SkipReleaseGate) {
    Write-Host "    跳过（-SkipReleaseGate）：本次出包未经门禁，请勿用于正式发布。" -ForegroundColor Yellow
}
else {
    Invoke-Native { & npm run build:server } -FailMessage "发布门禁依赖 server\dist\services\sbom.js；npm run build:server 失败。"
    Invoke-Native { & npm run prepare:evidence } -FailMessage "发布证据采集失败（SBOM / advisory 库）。门禁不伪造证据，请按上方提示修好后重试。"
    if ($version -in @("0.1.5", "0.1.6")) {
        # 0.1.5 / 0.1.6 一次性豁免：与 release.yml 保持一致，仅放行缺失 live eval 证据
        # 与 low advisory；high/critical、eval:fail、SBOM 与 SCA 仍然严格。
        Invoke-Native { & node scripts/release-gate.mjs --strict --allow-missing-eval --allow-low-advisories } -FailMessage "发布门禁未通过（live eval 未通过 / 命中 high、critical advisory / 证据缺失）。要跳过请显式加 -SkipReleaseGate，并自行承担风险。"
    }
    else {
        Invoke-Native { & npm run release:gate } -FailMessage "发布门禁未通过（live eval 未通过 / 命中 high、critical advisory / 证据缺失）。要跳过请显式加 -SkipReleaseGate，并自行承担风险。"
    }
    Invoke-Native { & npm run sca } -FailMessage "依赖供应链检查未通过（生产依赖命中 high / critical）。要跳过请显式加 -SkipReleaseGate。"
}

# ---------------------------------------------------------------- 5. electron-builder
$builderArgs = @("electron-builder", "--win")
if ($Publish -and $version -in @("0.1.5", "0.1.6")) { $env:WEXORA_ALLOW_SELF_SIGNED = "1" }
if ($Dir) { $builderArgs += "--dir" }
if ($Publish) {
    if ([string]::IsNullOrWhiteSpace($env:GH_TOKEN) -and [string]::IsNullOrWhiteSpace($env:GITHUB_TOKEN)) {
        throw "GH_TOKEN / GITHUB_TOKEN 未设置；请在 GitHub → Settings → Developer settings → Personal access tokens 创建带 repo 权限的 token 后重试。"
    }
    $builderArgs += "--publish"
    $builderArgs += "always"
}
Write-Host "`n==> npx $($builderArgs -join ' ')" -ForegroundColor Cyan
Invoke-Native { & npx @builderArgs } -FailMessage "electron-builder 失败。常见原因：下载 Electron 二进制失败（网络）；dist\win-unpacked 被占用（先关闭正在运行的 Wexora）；缺 winCodeSign / WebView2。详见 README「常见问题」。"

# ---------------------------------------------------------------- 6. 产物报告
Write-Host "`n==> 产物" -ForegroundColor Cyan
$unpacked = Join-Path $root "dist\win-unpacked"
$exe = Join-Path $unpacked "$productName.exe"
if (Test-Path $exe) {
    Write-Host "    解包目录：$unpacked  ($(Format-Size (Get-DirSize $unpacked)))" -ForegroundColor Green
    Write-Host "    可执行文件：$exe  ($(Format-Size (Get-Item $exe).Length))" -ForegroundColor Green
}
else {
    Write-Host "    警告：未找到 $exe" -ForegroundColor Yellow
}

$installers = @(Get-ChildItem (Join-Path $root "dist") -File -Filter "*.exe" -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -ne $exe })
foreach ($installer in $installers) {
    Write-Host "    安装包：$($installer.FullName)  ($(Format-Size $installer.Length))" -ForegroundColor Green
}

if (-not (Test-Path $exe) -and $installers.Count -eq 0) {
    throw "electron-builder 退出码为 0，但 dist\ 下找不到任何产物。请查看上方日志。"
}

# ---------------------------------------------------------------- 7. 发布包自检（P5-9）
# 白名单 / 禁止项 / 密钥扫描 / 版本一致。失败即阻断，避免把带密钥的包发出去。
Write-Host "`n==> 发布包自检" -ForegroundColor Cyan
$verifyDist = Join-Path $root "scripts\verify-dist.mjs"
if (Test-Path $verifyDist) {
    Invoke-Native { & node $verifyDist --dir $unpacked } -FailMessage "发布包自检失败。请查看上方输出（白名单 / 禁止项 / 密钥扫描 / 版本一致）。"
}
else {
    Write-Host "    跳过：找不到 scripts\verify-dist.mjs" -ForegroundColor Yellow
}

Write-Host "`n完成。" -ForegroundColor Green
Write-Host "    开发验证：npx electron ." -ForegroundColor DarkGray
Write-Host "    打包版验证：双击上面的 exe" -ForegroundColor DarkGray