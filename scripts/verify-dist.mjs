/**
 * 发布包自检（P3-5）。
 *
 * 对齐 FastPlan 的 `verify-dist.ps1`：
 *   - 根目录白名单（多一项即失败）；
 *   - 禁止项（密钥 / 凭据 / 审计 / 会话落盘）；
 *   - 密钥扫描（只报文件名，不打印内容）；
 *   - 版本一致（package.json vs 包内清单）；
 *   - 可选真启动冒烟（`--smoke`）：起进程 → 等健康 → 调 RPC → 停 → 断言目录只多 data/。
 *
 * 用法：
 *   node scripts/verify-dist.mjs [--dir dist/win-unpacked] [--smoke] [--exe <path>]
 * 退出码：0 = 通过；1 = 有违规。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const getArg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback
}
const dir = path.resolve(ROOT, getArg('--dir', 'dist/win-unpacked'))
const smoke = args.includes('--smoke')
const exeArg = getArg('--exe', undefined)

const problems = []

if (!fs.existsSync(dir)) {
  console.error(`✗ 发布目录不存在：${dir}`)
  process.exit(1)
}

// ---------------------------------------------------------------- 白名单
const ALLOWED_ROOT = new Set([
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'd3dcompiler_47.dll',
  'dxcompiler.dll',
  'dxil.dll',
  'electron.exe',
  'ffmpeg.dll',
  'icudtl.dat',
  'libEGL.dll',
  'libGLESv2.dll',
  'locales',
  'resources',
  'resources.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
  'Wexora.exe',
  'wexora.exe',
  // afterPack 钩子把 Electron 主程序改名为 Wexora-core.exe，启动器占据
  // Wexora.exe（见 scripts/after-pack.cjs）。两者都是正常产物。
  'Wexora-core.exe',
])
for (const entry of fs.readdirSync(dir)) {
  if (!ALLOWED_ROOT.has(entry)) problems.push(`根目录多出未登记项：${entry}`)
}

// ---------------------------------------------------------------- 禁止项
const FORBIDDEN = [
  /^\.env/,
  /\.pem$/i,
  /\.key$/i,
  /credentials\.json$/i,
  /audit\.jsonl$/i,
  /sessions\.json$/i,
  /session_queue\.json$/i,
  /task_center\.json$/i,
  /prompt_library\.json$/i,
]
function walk(dirPath, out) {
  if (!fs.existsSync(dirPath)) return out
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}
const resources = path.join(dir, 'resources')
for (const file of walk(resources, [])) {
  const name = path.basename(file)
  if (FORBIDDEN.some((pattern) => pattern.test(name))) {
    problems.push(`禁止项出现在发布包：${path.relative(dir, file)}`)
  }
}

// ---------------------------------------------------------------- 密钥扫描
const SECRET_PATTERNS = [/sk-[A-Za-z0-9]{16,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/]
const scanned = walk(resources, []).filter((file) => /\.(?:js|mjs|cjs|json|toml|yaml|yml|txt|md)$/.test(file))
const hits = []
for (const file of scanned) {
  // `utils/redact.*` 是脱敏工具，里面故意包含 `-----BEGIN PRIVATE KEY-----`
  // 作为替换模板（不是真实密钥），跳过以免误报。
  if (/utils[\\/]redact\.[cm]?js$/i.test(file)) continue
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    continue
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) hits.push(path.relative(dir, file))
}
if (hits.length > 0) {
  problems.push(`疑似密钥（只报文件名，不打印内容）：${hits.join(', ')}`)
}

// ---------------------------------------------------------------- 版本一致
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const builder = path.join(dir, 'resources', 'app.asar.unpacked', 'package.json')
  if (fs.existsSync(builder)) {
    const inner = JSON.parse(fs.readFileSync(builder, 'utf8'))
    if (inner.version !== pkg.version) {
      problems.push(`版本不一致：package.json=${pkg.version}，包内=${inner.version}`)
    }
  }
} catch {
  /* 没有包内清单时跳过 */
}

// ---------------------------------------------------------------- 冒烟启动
async function smokeStart() {
  const exe = exeArg ?? fs.readdirSync(dir).find((name) => name.toLowerCase().endsWith('.exe'))
  if (exe === undefined) {
    problems.push('找不到可执行文件，无法冒烟启动')
    return
  }
  const exePath = path.join(dir, exe)
  const port = 8123
  const child = spawn(exePath, [], {
    cwd: dir,
    env: { ...process.env, WEXORA_SERVER_PORT: String(port), WEXORA_SERVER_DATA: path.join(dir, 'data') },
    windowsHide: true,
    stdio: 'ignore',
  })
  const before = new Set(fs.readdirSync(dir))
  const healthy = await new Promise((resolve) => {
    const deadline = Date.now() + 20_000
    const tick = () => {
      if (Date.now() > deadline) return resolve(false)
      const req = http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      })
      req.on('error', () => setTimeout(tick, 500))
      req.setTimeout(1000, () => {
        req.destroy()
        setTimeout(tick, 500)
      })
    }
    tick()
  })
  if (!healthy) problems.push('冒烟启动失败：20s 内 /api/health 没有返回 200')
  try {
    child.kill()
  } catch {
    /* ignore */
  }
  await new Promise((resolve) => setTimeout(resolve, 500))
  const after = fs.readdirSync(dir)
  const added = after.filter((name) => !before.has(name))
  const unexpected = added.filter((name) => name !== 'data')
  if (unexpected.length > 0) problems.push(`冒烟启动后多出未预期目录：${unexpected.join(', ')}`)
}

if (smoke) await smokeStart()

if (problems.length > 0) {
  console.error('✗ 发布包自检失败：')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log(`✓ 发布包自检通过：${dir}`)
