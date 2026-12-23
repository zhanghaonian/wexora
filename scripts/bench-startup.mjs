/**
 * 启动性能基线（P5-7）。
 *
 * 用法：
 *   node scripts/bench-startup.mjs [--baseline 3000] [--runs 3]
 *
 * 起 N 次后端进程，测「进程启动 → 第一次 RPC 响应」的墙钟时间，取中位数。
 * 超过基线（默认 3000ms，可用 WEXORA_STARTUP_BASELINE_MS 覆盖）就退出码 1。
 *
 * 为什么测「第一次 RPC」而不是「listen」：listen 之后还有插件装配、市场预热
 * 等后台工作，用户真正能用的是第一次 RPC 返回。
 *
 * CI 里跑这个脚本，启动回归会直接阻断合并。
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const getArg = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback
}

const RUNS = Number(getArg('--runs', 3))
const BASELINE_MS = Number(
  process.env.WEXORA_STARTUP_BASELINE_MS ?? getArg('--baseline', 3000),
)

/** 找一个空闲端口。 */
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

/** 轮询直到 RPC 可用，返回耗时。 */
function waitForRpc(port, timeoutMs = 60_000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const probe = () => {
      const body = JSON.stringify({
        type: 'client-request',
        rpcId: 'bench',
        method: 'host.describe',
        payload: {},
      })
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
    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`等待 RPC 超时（${timeoutMs}ms）`))
        return
      }
      setTimeout(probe, 100)
    }
    probe()
  })
}

/** 跑一次：起进程 → 等 RPC → 杀进程。 */
async function runOnce() {
  const port = await freePort()
  const dataDir = path.join(ROOT, 'server', 'scripts', '.bench-startup-data')
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'dist', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      WEXORA_SERVER_PORT: String(port),
      WEXORA_SERVER_DATA: dataDir,
      // 市场预热会拖慢启动，基线测的是「能用」的时间，关掉它。
      WEXORA_SKIP_MARKET_WARMUP: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString()
  })
  try {
    const ms = await waitForRpc(port)
    return ms
  } finally {
    child.kill()
    await new Promise((resolve) => child.once('exit', resolve))
  }
}

const samples = []
for (let index = 0; index < RUNS; index += 1) {
  const ms = await runOnce()
  samples.push(ms)
  console.log(`  第 ${index + 1} 次：${ms}ms`)
}

samples.sort((a, b) => a - b)
const median = samples[Math.floor(samples.length / 2)]
console.log(`\n中位数：${median}ms（基线 ${BASELINE_MS}ms）`)

if (median > BASELINE_MS) {
  console.error(`✗ 启动超过基线：${median}ms > ${BASELINE_MS}ms`)
  process.exit(1)
}
console.log('✓ 启动性能在基线内')