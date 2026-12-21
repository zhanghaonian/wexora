/**
 * electron-builder afterPack 钩子：
 *   1. 把 Electron 主 exe 改名为 Wexora-core.exe；
 *   2. 用 Rust 启动器（shell/launcher/wexora-launcher.exe）占据 Wexora.exe 的位置；
 *   3. 给两个 exe 签名并剥离 Mark-of-the-Web（SmartScreen 相关）。
 *
 * 启动器在进程启动前设置 ELECTRON_DISABLE_SANDBOX=1，规避受限 Windows 环境下
 * Chromium 沙箱初始化失败导致的 0x80000003 静默崩溃。
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

/**
 * 给产物签名 + 剥离 MotW。签名失败不阻断打包（自签名证书只是改善项，不是
 * 构建必需），但会打印警告，避免 CI 在没有证书时直接失败。
 */
function signAndStrip(files) {
  const script = path.resolve(__dirname, 'sign-exe.ps1')
  if (!fs.existsSync(script)) {
    console.warn('[wexora] 跳过签名：找不到 ' + script)
    return
  }
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]
  for (const f of files) args.push(f)
  try {
    const out = execFileSync('powershell', args, { encoding: 'utf8' })
    if (out && out.trim()) console.log(out.trim())
  } catch (err) {
    const detail = ((err.stdout || '') + (err.stderr || '')).trim() || err.message
    console.warn('[wexora] 签名步骤失败（不阻断打包）：' + detail)
  }
}

module.exports = async function afterPack(context) {
  if (context.platform && context.platform.name !== 'win32') return
  const outDir = context.appOutDir
  const exeName = context.packager.appInfo.productFilename || 'Wexora'
  const coreExe = path.join(outDir, exeName + '.exe')
  const renamed = path.join(outDir, 'Wexora-core.exe')
  const launcher = path.resolve(__dirname, '..', 'shell', 'launcher', 'wexora-launcher.exe')

  if (!fs.existsSync(launcher)) {
    throw new Error('[wexora] 缺少启动器：' + launcher + '（先运行 npm run build:launcher）')
  }
  if (!fs.existsSync(coreExe)) {
    throw new Error('[wexora] 找不到 Electron 主程序：' + coreExe)
  }
  // 自研后端必须落在 asar 外（extraResources），壳才能用 ELECTRON_RUN_AS_NODE
  // 把它拉起来。漏了这里，打包能过但双击后后端起不来、前端停在启动页。
  const serverEntry = path.join(outDir, 'resources', 'server', 'dist', 'index.js')
  if (!fs.existsSync(serverEntry)) {
    throw new Error(
      '[wexora] 打包后缺少 resources/server/dist/index.js：' +
      'package.json 的 build.extraResources 未把 server/dist 复制出来。',
    )
  }
  fs.renameSync(coreExe, renamed)
  fs.copyFileSync(launcher, coreExe)
  console.log('[wexora] 已安装沙箱兼容启动器：' + coreExe)

  // 签名 + 剥离 Mark-of-the-Web。两个 exe 都要签：用户双击的是 Wexora.exe
  // （启动器），SmartScreen 也会检查它拉起的 Wexora-core.exe。
  signAndStrip([coreExe, renamed])
}
