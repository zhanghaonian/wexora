// electron-builder `afterSign` 钩子（P0-16）。
//
// 默认只打印签名状态；设置 WEXORA_REQUIRE_SIGNED=1 时，任一 exe 签名无效
// 就直接失败，避免把未签名产物打进发布包。
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

function listExes(dir) {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listExes(full))
    else if (entry.isFile() && /\.exe$/i.test(entry.name)) out.push(full)
  }
  return out
}

function signatureStatus(file) {
  const script = `Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}' | Select-Object -ExpandProperty Status`
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
  } catch (error) {
    return `ERROR: ${String(error)}`
  }
}

module.exports = function afterSign(context) {
  // 只检查本次产物目录（appOutDir）。用 context.outDir 会把 dist 下上次构建的
  // 安装包一起扫进来，签名状态误报；WEXORA_REQUIRE_SIGNED=1 时会误拦发布。
  const outDir = context?.appOutDir ?? context?.outDir ?? path.join(process.cwd(), 'dist')
  const exes = listExes(outDir)
  if (exes.length === 0) {
    console.log('[afterSign] 没有 exe 需要检查。')
    return
  }
  const requireSigned = process.env.WEXORA_REQUIRE_SIGNED === '1'
  let failed = 0
  for (const file of exes) {
    const status = signatureStatus(file)
    console.log(`[afterSign] ${path.relative(outDir, file)}: ${status}`)
    if (status !== 'Valid') failed += 1
  }
  if (requireSigned && failed > 0) {
    throw new Error(`[afterSign] ${failed} 个 exe 签名无效；设置 WEXORA_REQUIRE_SIGNED=1 时禁止发布。`)
  }
  if (failed > 0) {
    console.warn(`[afterSign] ${failed} 个 exe 未签名/签名无效；正式分发前请运行 scripts\\sign-dist.ps1。`)
  }
}
