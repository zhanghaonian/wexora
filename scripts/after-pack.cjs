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

/**
 * 剥掉 exe 里已有的签名（证书表）。
 *
 * 启动器是本地 rustc 产物，可能被上一次打包签过名。electron-builder 之后会用
 * rcedit 改它的版本资源，文件布局一变，旧的证书表偏移就指到文件中间去了 ——
 * signtool 报 0x800700C1（ERROR_BAD_EXE_FORMAT），整个打包失败。
 * 先剥干净，让 electron-builder 重新签。
 */
function stripSignature(file) {
  if (!fs.existsSync(file)) return
  const buf = fs.readFileSync(file)
  if (buf.length < 0x40 || buf.toString('latin1', 0, 2) !== 'MZ') return
  const pe = buf.readUInt32LE(0x3c)
  if (pe + 24 + 2 > buf.length) return
  const opt = pe + 24
  const magic = buf.readUInt16LE(opt)
  if (magic !== 0x10b && magic !== 0x20b) return
  const dd = opt + (magic === 0x20b ? 112 : 96)
  if (dd + 5 * 8 > buf.length) return
  const entry = dd + 4 * 8
  const offset = buf.readUInt32LE(entry)
  const size = buf.readUInt32LE(entry + 4)
  // 证书表的 rva 字段实际是文件偏移，且必须落在文件末尾
  if (offset === 0 || size === 0 || offset >= buf.length) return
  const out = Buffer.from(buf.subarray(0, offset))
  out.writeUInt32LE(0, entry)
  out.writeUInt32LE(0, entry + 4)
  fs.writeFileSync(file, out)
  console.log('[wexora] 已剥离旧签名：' + file)
}

module.exports = async function afterPack(context) {
  const outDir = context.appOutDir
  // P5-8：随包沙箱二进制必须存在且哈希一致，否则运行时会静默回落 none。
  try {
    const { pathToFileURL } = require('url')
    const mod = await import(pathToFileURL(path.resolve(__dirname, 'collect-sandbox-binaries.mjs')).href)
    const bundleDir = path.join(outDir, 'resources', 'sandbox')
    if (fs.existsSync(bundleDir)) {
      const report = mod.verifySandboxBundle(bundleDir, {
        platform: context.platform ? context.platform.name : process.platform,
        arch: context.arch ? context.arch : process.arch,
      })
      for (const problem of report.problems) console.warn('[wexora] 沙箱分发校验：' + problem)
      if (report.ok) console.log('[wexora] 沙箱分发校验通过（' + report.checked + ' 个二进制）')
      for (const row of fs.existsSync(bundleDir) ? fs.readdirSync(bundleDir, { withFileTypes: true }) : []) {
        if (!row.isDirectory()) continue
        for (const file of fs.readdirSync(path.join(bundleDir, row.name))) {
          try {
            fs.chmodSync(path.join(bundleDir, row.name, file), 0o755)
          } catch {
            /* Windows / 只读介质忽略 */
          }
        }
      }
    }
  } catch (error) {
    console.warn('[wexora] 沙箱分发校验跳过：' + (error && error.message ? error.message : String(error)))
  }

  if (context.platform && context.platform.name !== 'win32') return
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
  // 后端是 ESM，Node 只沿 resources/server 向上找 node_modules；根 node_modules
  // 不会进包。collect-server-deps 没跑时打包照样成功，但用户双击后后端直接
  // ERR_MODULE_NOT_FOUND，所以这里必须在打包期拦住。
  const serverDep = path.join(outDir, 'resources', 'server', 'node_modules', '@deepseek-ai', 'cordis', 'package.json')
  if (!fs.existsSync(serverDep)) {
    throw new Error(
      '[wexora] 打包后缺少 resources/server/node_modules/@deepseek-ai/cordis：' +
      '先运行 npm run collect-server-deps（build-exe.ps1 / npm run pack / dist 已自动执行）。',
    )
  }
  fs.renameSync(coreExe, renamed)
  stripSignature(launcher)
  fs.copyFileSync(launcher, coreExe)
  console.log('[wexora] 已安装沙箱兼容启动器：' + coreExe)

  // 签名 + 剥离 Mark-of-the-Web。两个 exe 都要签：用户双击的是 Wexora.exe
  // （启动器），SmartScreen 也会检查它拉起的 Wexora-core.exe。
  signAndStrip([coreExe, renamed])
}
