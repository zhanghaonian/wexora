// electron-builder `afterSign` 钩子（P0-16 / U-2）。
//
// U-2：afterPack 用 Rust launcher 顶替了 Wexora.exe（electron-builder 在 afterPack
// 之前给原主程序签的名，重命名不影响证书表，但复制进来的新 launcher 还没签名）。
// 所以签名与验签都放在这里：
//   1. 配置了 CSC_LINK（或本地 build/wexora-signing.pfx）且 WEXORA_SKIP_SIGNING !== '1' 时，
//      对 Wexora.exe 与 Wexora-core.exe 主动调用 signtool 签名（离线可用，不强依赖
//      在线时间戳服务器）；
//   2. 逐个检查 exe 的签名状态；设置 WEXORA_REQUIRE_SIGNED=1（发布路径默认开启）
//      时，任一目标 exe 非 Valid 直接抛错阻断出包。
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

function findFileRecursive(dir, name) {
  if (!dir || !fs.existsSync(dir)) return undefined
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const hit = findFileRecursive(full, name)
      if (hit) return hit
    } else if (entry.name.toLowerCase() === name.toLowerCase()) {
      return full
    }
  }
  return undefined
}

function resolveSigntool() {
  const pathEnv = process.env.PATH || ''
  for (const dir of pathEnv.split(path.delimiter)) {
    const candidate = path.join(dir, 'signtool.exe')
    if (fs.existsSync(candidate)) return candidate
  }
  // 本机已安装的 Windows 10 SDK（离线场景不必下载 electron-builder 的 winCodeSign 包）。
  const kitsBin = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin'
  if (fs.existsSync(kitsBin)) {
    const versions = fs.readdirSync(kitsBin).filter((v) => /^\d+\.\d+/.test(v)).sort().reverse()
    for (const ver of versions) {
      const candidate = path.join(kitsBin, ver, 'x64', 'signtool.exe')
      if (fs.existsSync(candidate)) return candidate
    }
  }
  const cacheDir = path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'), 'electron-builder', 'Cache', 'winCodeSign')
  return findFileRecursive(cacheDir, 'signtool.exe')
}

function signExes(files) {
  if (process.platform !== 'win32') return
  if (process.env.WEXORA_SKIP_SIGNING === '1') return
  const certPath = process.env.CSC_LINK && fs.existsSync(process.env.CSC_LINK)
    ? process.env.CSC_LINK
    : path.resolve(__dirname, '..', 'build', 'wexora-signing.pfx')
  if (!fs.existsSync(certPath)) return
  const password = process.env.CSC_KEY_PASSWORD || process.env.WEXORA_SIGN_PASSWORD || 'wexora'
  const targets = files.filter((f) => fs.existsSync(f))
  if (targets.length === 0) return
  const signtool = resolveSigntool()
  if (!signtool) {
    if (process.env.WEXORA_REQUIRE_SIGNED === '1') throw new Error('[afterSign] 找不到 signtool.exe，无法完成签名')
    console.warn('[afterSign] 找不到 signtool.exe，跳过补签')
    return
  }
  for (const target of targets) {
    execFileSync(signtool, ['sign', '/fd', 'SHA256', '/f', certPath, '/p', password, target], {
      stdio: 'inherit',
      windowsHide: true,
    })
  }
}

function signatureInfo(file) {
  // 注意：ConvertTo-Json 会把枚举 Status 序列化成整数（如 NotSigned→2），必须显式 .ToString()。
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; [pscustomobject]@{ Status = $s.Status.ToString(); HasCert = ($null -ne $s.SignerCertificate); Subject = $s.SignerCertificate.Subject } | ConvertTo-Json -Compress`
  try {
    const raw = execFileSync('powershell', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
    return JSON.parse(raw)
  } catch (error) {
    return { Status: `ERROR: ${String(error)}`, HasCert: false }
  }
}

module.exports = async function afterSign(context) {
  const outDir = context?.appOutDir ?? context?.outDir ?? path.join(process.cwd(), 'dist')
  const rootNames = ['Wexora.exe', 'Wexora-core.exe']
  // 只签本次产物根目录下的两个主程序（afterPack 已完成 launcher 替换）。
  const mainExes = rootNames.map((name) => path.join(outDir, name)).filter((f) => fs.existsSync(f))
  if (mainExes.length === 0) {
    console.log('[afterSign] 没有 exe 需要检查。')
    return
  }

  signExes(mainExes)

  const requireSigned = process.env.WEXORA_REQUIRE_SIGNED === '1'
  // 0.1.5 使用自签名证书：CI 不会把证书导入受信任根，Status 通常是
  // NotTrusted / UnknownError，但文件确实已被 signtool 签名。允许这种
  // 「有签名但不受信任」的状态，仍然拒绝 NotSigned / 无证书。
  const allowSelfSigned = process.env.WEXORA_ALLOW_SELF_SIGNED === '1'
  // PowerShell 的 Get-AuthenticodeSignature 在部分 CI 镜像上会因
  // Microsoft.PowerShell.Security 加载失败而直接报错；此时用 signtool
  // 独立验签（仍然要求签名真实存在），避免把「无法读取签名」当成未签名。
  const signtoolVerify = (file) => {
    const signtool = resolveSigntool()
    if (!signtool) return false
    const match = (out) => /successfully verified/i.test(out) ||
      /certificate chain processed[\s\S]*not trusted by the trust provider/i.test(out)
    try {
      const out = execFileSync(signtool, ['verify', '/v', file], { encoding: 'utf8', windowsHide: true })
      return match(out)
    } catch (error) {
      // 自签名证书会返回「链不受信任」的非零退出码，但签名本身是有效的；
      // 只在 0.1.5 的 allowSelfSigned 路径接受这种输出。
      const out = `${error?.stdout ?? ''}${error?.stderr ?? ''}`
      return match(out)
    }
  }
  const acceptable = (info, file) => {
    if (info.Status === 'Valid') return true
    if (!allowSelfSigned) return false
    if (info.HasCert === true && (info.Status === 'NotTrusted' || info.Status === 'UnknownError')) return true
    return String(info.Status).startsWith('ERROR') && signtoolVerify(file)
  }
  let failed = 0
  for (const file of mainExes) {
    const info = signatureInfo(file)
    console.log(`[afterSign] ${path.relative(outDir, file)}: ${info.Status}`)
    if (requireSigned) {
      if (!acceptable(info, file)) failed += 1
    } else if (info.Status === 'NotSigned' || String(info.Status).startsWith('ERROR')) {
      failed += 1
    }
  }
  if (requireSigned && failed > 0) {
    throw new Error(`[afterSign] ${failed} 个主程序签名无效（Status 非 Valid）；自签名环境请先运行 scripts\\trust-wexora-cert.ps1 把证书导入受信任根。`)
  }
  if (!requireSigned && failed > 0) {
    console.warn(`[afterSign] ${failed} 个主程序未签名（WEXORA_REQUIRE_SIGNED=1 时此处会阻断）。`)
  }
}
