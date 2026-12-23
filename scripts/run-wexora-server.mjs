/**
 * 拉起 Wexora 自研后端（server/）并做连通性检查。
 *
 * 用途：给 Wexora 的 Electron 壳 / vite dev server 提供 RPC 后端，
 * 替代 D:\alpha 的 Python 服务。端口默认 8000（与 alpha 一致，二选一）。
 *
 *   node scripts/run-wexora-server.mjs            # 常驻
 *   node scripts/run-wexora-server.mjs --smoke    # 探活后退出
 *
 * 环境变量：
 *   WEXORA_SERVER_PORT   端口（默认 8000）
 *   WEXORA_SERVER_HOST   监听地址（默认 127.0.0.1）
 *   WEXORA_SERVER_DATA   数据目录
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.WEXORA_SERVER_PORT || 8000)
const HOST = process.env.WEXORA_SERVER_HOST || '127.0.0.1'
const SMOKE = process.argv.includes('--smoke')
const DIST = path.join(ROOT, 'server', 'dist', 'index.js')

function ok(url, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      resolve(false)
    })
  })
}

async function main() {
  if (!fs.existsSync(DIST)) {
    console.error(`[server] 找不到编译产物：${DIST}`)
    console.error('[server] 先运行：npx tsc -p server/tsconfig.json')
    process.exit(1)
  }

  const healthUrl = `http://${HOST}:${PORT}/api/health`
  if (await ok(healthUrl, 700)) {
    console.log(`[server] 复用已运行的服务：http://${HOST}:${PORT}`)
    if (SMOKE) process.exit(0)
    // 老逻辑在这里只打日志、不 return，随后照样 spawn 第二个进程抢占同一端口，
    // npm run dev 重复启动时必然 EADDRINUSE。改为保持监督进程存活但不重复拉起。
    setInterval(() => {}, 1 << 30)
    return
  }

  console.log(`[server] 启动后端（${HOST}:${PORT}）…`)
  const proc = spawn(process.execPath, [DIST], {
    cwd: path.join(ROOT, 'server'),
    stdio: 'inherit',
    env: { ...process.env, WEXORA_SERVER_HOST: HOST, WEXORA_SERVER_PORT: String(PORT) },
    windowsHide: false,
  })

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (await ok(healthUrl)) {
      console.log(`[server] 就绪：http://${HOST}:${PORT}`)
      if (SMOKE) {
        proc.kill()
        process.exit(0)
      }
      break
    }
    await new Promise((r) => setTimeout(r, 300))
  }

  if (SMOKE) {
    console.error('[server] 启动超时')
    proc.kill()
    process.exit(1)
  }

  proc.on('exit', (code) => process.exit(code ?? 0))
}

void main()
