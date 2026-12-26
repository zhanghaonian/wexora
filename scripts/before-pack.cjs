/**
 * electron-builder beforePack 钩子（P5-4 跨平台）。
 *
 * `build.extraResources` 里固定引用了 `shell/launcher/wexora-sandbox.exe`。
 * 这个辅助进程是 Windows-only（Job Object），macOS / Linux 上不存在；
 * electron-builder 遇到缺失的 extraResources 会直接失败。
 *
 * 这里在非 Windows 平台写一个占位文件，让打包能继续。运行时
 * `findSandboxHelper()` 在非 win32 直接返回 undefined，不会真的去 spawn 它。
 */
const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')

module.exports = async function beforePack(context) {
  // 壳在 asar 外 resources/node_modules 需要的最小依赖闭包（electron-updater 等）：
  // 每次打包前确保 staging 目录新鲜存在（files 已用 !node_modules/** 排除根生产依赖自动进 asar）。
  {
    const { execFileSync } = require('child_process')
    execFileSync(process.execPath, [path.resolve(__dirname, 'collect-shell-deps.mjs')], { stdio: 'inherit' })
  }
  // E-6：所有 electron-builder 入口（pack:dir / pack:linux / pack:mac / dist / CI --dir）
  // 都在这里统一校验并补齐 server/node_modules——单一调用点，不再靠 package.json
  // 三条脚本各自拼 collect:server（漏一条就出缺依赖坏包）。
  // 已有收集结果在 lockfile 与 package.json 之后生成则视为新鲜，直接复用（秒级判断）。
  try {
    const manifestFile = path.resolve(__dirname, '..', 'server', 'node_modules', '.wexora-collected.json')
    const lockFile = path.resolve(__dirname, '..', 'package-lock.json')
    const pkgFile = path.resolve(__dirname, '..', 'package.json')
    const mtime = (f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : Infinity)
    const manifestMtime = mtime(manifestFile)
    const fresh =
      Number.isFinite(manifestMtime) &&
      manifestMtime > mtime(lockFile) &&
      manifestMtime > mtime(pkgFile) &&
      fs.existsSync(path.resolve(__dirname, '..', 'server', 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))
    if (!fresh) {
      const { execFileSync } = require('child_process')
      execFileSync(process.execPath, [path.resolve(__dirname, 'collect-server-deps.mjs')], { stdio: 'inherit' })
    }
  } catch (error) {
    // 依赖收集自检失败（解析错版本 / 超体积预算）属于打包期硬错误，必须阻断出包。
    throw new Error('[wexora] collect-server-deps 自检失败：' + (error && error.message ? error.message : String(error)))
  }

  // P5-8：把平台沙箱二进制（bwrap / sandbox-exec）复制到 dist/sandbox/<platform>-<arch>/
  // 并生成 SHA256 manifest，随 extraResources 一起进包。找不到时 optional 模式只告警，
  // 不阻断打包；运行时会回落到 PATH 或显式 none。
  try {
    const mod = await import(pathToFileURL(path.resolve(__dirname, 'collect-sandbox-binaries.mjs')).href)
    const collected = await mod.collectSandboxBinaries({ optional: true })
    for (const entry of collected.entries) console.log('[wexora] 已随包分发沙箱二进制：' + entry.relativePath)
    for (const name of collected.missing) console.warn('[wexora] 沙箱二进制缺失（运行时会回落）：' + name)
  } catch (error) {
    console.warn('[wexora] 沙箱二进制收集失败（不阻断打包）：' + (error && error.message ? error.message : String(error)))
  }

  if (context.platform && context.platform.name === 'win32') return
  const target = path.resolve(__dirname, '..', 'shell', 'launcher', 'wexora-sandbox.exe')
  if (fs.existsSync(target)) return
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'placeholder: Windows-only sandbox helper\n')
  console.warn('[wexora] 非 Windows 平台：写入沙箱辅助进程占位文件 ' + target)
}