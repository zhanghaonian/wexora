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
const budgetFlag = args.includes('--budget')
const exeArg = getArg('--exe', undefined)

const problems = []

if (!fs.existsSync(dir)) {
  if (args.includes('--allow-missing')) {
    console.log(`[verify-dist] SKIP：发布目录不存在（${dir}，未打包的源码检出）；打包后不带 --allow-missing 运行会做完整自检。`)
    process.exit(0)
  }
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
  // 冒烟启动创建的数据目录（WEXORA_SERVER_DATA=dist/data）。
  'data',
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
  if (!healthy) {
    problems.push('冒烟启动失败：20s 内 /api/health 没有返回 200')
  } else {
    // P5-9：验收标准是「干净机器安装后可完成『新建会话 + 一次工具调用』」。
    // 之前只探 /api/health，等于只验证了进程能起。这里补上真实链路：
    //   session.create → terminal.run（走工具注册中心的 run_command）。
    // 后端要求 bearer token（写在 <dataDir>/server-token）。
    let token = ''
    try {
      token = fs.readFileSync(path.join(dir, 'data', 'server-token'), 'utf8').trim()
    } catch {
      /* 没有 token 文件：后端可能没启用鉴权 */
    }
    const call = (method, payload) =>
      new Promise((resolve, reject) => {
        const body = JSON.stringify({ type: 'client-request', rpcId: `smoke-${method}`, method, payload })
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: `/api/${method}`,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              ...(token.length > 0 ? { authorization: `Bearer ${token}` } : {}),
            },
            timeout: 15_000,
          },
          (res) => {
            const chunks = []
            res.on('data', (chunk) => chunks.push(chunk))
            res.on('end', () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
              } catch (error) {
                reject(error)
              }
            })
          },
        )
        req.on('error', reject)
        req.setTimeout(15_000, () => {
          req.destroy(new Error('timeout'))
        })
        req.write(body)
        req.end()
      })
    try {
      const created = await call('session.create', { title: 'smoke' })
      const sessionId = created?.result?.value?.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        problems.push(`冒烟：session.create 未返回 sessionId（${JSON.stringify(created).slice(0, 200)}）`)
      } else {
        // 默认 workspace-write 下 run_command 需要人工审批；冒烟直接切完全权限。
        await call('session.accessMode.set', { sessionId, mode: 'danger-full-access' })
        const ran = await call('terminal.run', { sessionId, command: 'echo smoke-ok' })
        const text = JSON.stringify(ran)
        if (!text.includes('smoke-ok')) {
          problems.push(`冒烟：terminal.run 没拿到 smoke-ok（${text.slice(0, 300)}）`)
        }
      }
    } catch (error) {
      problems.push(`冒烟：新建会话 / 工具调用失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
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

if (budgetFlag) {
  const budgetPath = path.resolve(ROOT, getArg('--budget-file', 'bench/dist-budget.json'))
  const budget = JSON.parse(fs.readFileSync(budgetPath, 'utf8'))
  const sizeMb = (target) => {
    let bytes = 0
    const walk = (d) => {
      if (!fs.existsSync(d)) return
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (entry.isFile()) bytes += fs.statSync(p).size
      }
    }
    walk(target)
    return bytes / (1024 * 1024)
  }
  const totalMb = sizeMb(dir)
  const serverMb = sizeMb(path.join(dir, 'resources', 'server', 'node_modules'))
  console.log('产物体积：win-unpacked=' + totalMb.toFixed(1) + 'MB，server/node_modules=' + serverMb.toFixed(1) + 'MB')
  if (totalMb > budget.winUnpackedMaxMb) {
    problems.push('体积预算超限：win-unpacked ' + totalMb.toFixed(1) + 'MB > ' + budget.winUnpackedMaxMb + 'MB')
  }
  if (serverMb > budget.serverNodeModulesMaxMb) {
    problems.push('体积预算超限：server/node_modules ' + serverMb.toFixed(1) + 'MB > ' + budget.serverNodeModulesMaxMb + 'MB')
  }
}

if (smoke) await smokeStart()

if (problems.length > 0) {
  console.error('✗ 发布包自检失败：')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log(`✓ 发布包自检通过：${dir}`)
