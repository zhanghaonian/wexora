/**
 * 启动性能基线门禁（P5-7 / E-7）。
 *
 * 用法：
 *   node scripts/bench-startup.mjs [--runs 5] [--update-baseline]
 *   node scripts/bench-startup.mjs --baseline 2000      # 显式固定毫秒阈值（兼容旧用法）
 *
 * 判定规则：
 *   - 默认读 bench/startup-baseline.json（入库实测基线），冷 p50 与热 p50 分别判定
 *     `median <= baseline * 1.25`（25% 留给 CI runner 噪声）；
 *   - `WEXORA_STARTUP_BASELINE_MS` 或 `--baseline <ms>` 显式给出时按该固定值判定；
 *   - 冷启动每次清空数据目录，热启动复用同一数据目录；数据目录放在系统临时目录，
 *     不在仓库里残留 `.bench-startup-data`。
 */
import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const getArg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback
}

// 默认 11 次（4 冷 + 7 热）：冷/热 p50 分别取 4/7 个中位数，抵抗本机或 CI runner 上的偶发 CPU 尖峰。
const RUNS = Math.max(2, Number(getArg('--runs', 11)))
const COLD_RUNS = Math.max(1, Math.min(RUNS - 1, Number(getArg('--cold', Math.max(1, Math.floor(RUNS * 0.36))))))
const BASELINE_FILE = path.resolve(ROOT, getArg('--baseline-file', 'bench/startup-baseline.json'))
const UPDATE_BASELINE = args.includes('--update-baseline')
const explicitMs = Number(process.env.WEXORA_STARTUP_BASELINE_MS ?? (args.includes('--baseline') ? getArg('--baseline', NaN) : NaN))

function median(list) {
  if (list.length === 0) return 0
  const sorted = [...list].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function waitForRpc(port, timeoutMs = 60_000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`等待 RPC 超时（${timeoutMs}ms）`))
        return
      }
      setTimeout(probe, 50)
    }
    const probe = () => {
      const body = JSON.stringify({ type: 'client-request', rpcId: 'bench', method: 'host.describe', payload: {} })
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/host.describe',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          timeout: 1_000,
        },
        (response) => {
          response.resume()
          response.on('end', () => resolve(Date.now() - started))
        },
      )
      request.on('timeout', () => {
        request.destroy()
        retry()
      })
      request.on('error', () => retry())
      request.write(body)
      request.end()
    }
    probe()
  })
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-bench-startup-'))

async function runOnce(cold) {
  const port = await freePort()
  if (cold) fs.rmSync(dataDir, { recursive: true, force: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'dist', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      WEXORA_SERVER_PORT: String(port),
      WEXORA_SERVER_DATA: dataDir,
      // 现在 index.ts 真正消费该开关（E-7 修掉死开关）；关闭它避免后台拉市场目录占用 CPU。
      WEXORA_SKIP_MARKET_WARMUP: '1',
      WEXORA_TOOL_SANDBOX: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString()
  })
  try {
    return await waitForRpc(port)
  } catch (error) {
    error.message += '\n' + stderr.slice(-1500)
    throw error
  } finally {
    child.kill('SIGKILL')
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once('exit', resolve)
      setTimeout(resolve, 3000)
    })
  }
}

try {
  const coldSamples = []
  const hotSamples = []
  // 冷热交错采样：冷位置均匀撒在整个时间窗口（如 12 次 / 4 冷落在 0,3,6,9），
  // 避免「前 N 次全冷、后 M 次全热」在外部 CPU 负载漂移时冷批与热批吃到不同负载区间。
  const coldSet = new Set(Array.from({ length: COLD_RUNS }, (_, k) => Math.floor((k * RUNS) / COLD_RUNS)))
  for (let index = 0; index < RUNS; index += 1) {
    const cold = coldSet.has(index)
    const ms = await runOnce(cold)
    ;(cold ? coldSamples : hotSamples).push(ms)
    console.log(`  第 ${index + 1}/${RUNS} 次（${cold ? '冷启动' : '热启动'}）：${ms}ms`)
  }
  fs.rmSync(dataDir, { recursive: true, force: true })

  const coldP50 = median(coldSamples)
  const hotP50 = median(hotSamples)
  const overallP50 = median([...coldSamples, ...hotSamples])

  if (UPDATE_BASELINE) {
    let commit = ''
    try { commit = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim() } catch {}
    const payload = {
      coldP50Ms: coldP50,
      hotP50Ms: hotP50,
      p50Ms: overallP50,
      tolerance: 1.25,
      coldRuns: coldSamples.length,
      hotRuns: hotSamples.length,
      runs: RUNS,
      at: new Date().toISOString(),
      commit,
    }
    fs.mkdirSync(path.dirname(BASELINE_FILE), { recursive: true })
    fs.writeFileSync(BASELINE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    console.log(`已写入基线 ${path.relative(ROOT, BASELINE_FILE)}：冷 p50=${coldP50}ms / 热 p50=${hotP50}ms`)
    process.exit(0)
  }

  const tolerance = (() => {
    try { return Number(JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')).tolerance ?? 1.25) } catch { return 1.25 }
  })()
  const baseline = fs.existsSync(BASELINE_FILE)
    ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'))
    : null
  const failures = []
  if (Number.isFinite(explicitMs) && explicitMs > 0) {
    if (overallP50 > explicitMs) failures.push(`总体中位数 ${overallP50}ms > 显式基线 ${explicitMs}ms`)
    console.log(`\n中位数 ${overallP50}ms（冷 ${coldP50} / 热 ${hotP50}，显式基线 ${explicitMs}ms）`)
  } else if (baseline !== null) {
    const coldLimit = Math.round((baseline.coldP50Ms ?? baseline.p50Ms) * tolerance)
    const hotLimit = Math.round((baseline.hotP50Ms ?? baseline.p50Ms) * tolerance)
    console.log(`\n冷 p50=${coldP50}ms（上限 ${coldLimit}ms）；热 p50=${hotP50}ms（上限 ${hotLimit}ms），余量 ${tolerance}x`)
    if (coldP50 > coldLimit) failures.push(`冷启动 p50 ${coldP50}ms > 基线×${tolerance}（${coldLimit}ms）`)
    if (hotP50 > hotLimit) failures.push(`热启动 p50 ${hotP50}ms > 基线×${tolerance}（${hotLimit}ms）`)
  } else {
    failures.push(`缺少入库基线 ${path.relative(ROOT, BASELINE_FILE)}（先运行 --update-baseline 或传 --baseline）`)
  }

  if (failures.length > 0) {
    console.error('✗ 启动性能门禁未通过：' + failures.join('；'))
    process.exit(1)
  }
  console.log('✓ 启动性能在实测基线容差内')
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true })
}
