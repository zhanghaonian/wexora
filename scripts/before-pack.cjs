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