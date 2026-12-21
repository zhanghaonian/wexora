/**
 * 拉起 alpha 后端（D:\alpha 的 .venv）并做连通性检查。
 *
 * 用途：开发期给 Wexora 的 Electron 壳 / vite dev server 提供同源后端；
 * 打包后由 Electron 壳自己拉起，不需要这个脚本。
 *
 *   node scripts/run-alpha-backend.mjs            # 常驻
 *   node scripts/run-alpha-backend.mjs --smoke    # 探活后退出
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALPHA_ROOT = process.env.WEXORA_ALPHA_ROOT || path.resolve(ROOT, '..', 'alpha')
const PORT = Number(process.env.WEXORA_ALPHA_PORT || 8000)
const SMOKE = process.argv.includes('--smoke')

const python = path.join(ALPHA_ROOT, '.venv', 'Scripts', 'python.exe')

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
  if (!fs.existsSync(python)) {
    console.error(`[alpha] 找不到解释器：${python}`)
    console.error('[alpha] 设置 WEXORA_ALPHA_ROOT 指向 alpha 目录，或先装好它的 .venv')
    process.exit(1)
  }

  const healthUrl = `http://127.0.0.1:${PORT}/api/health`
  if (await ok(healthUrl, 700)) {
    console.log(`[alpha] 已在运行：http://127.0.0.1:${PORT}`)
    if (SMOKE) process.exit(0)
  }

  console.log(`[alpha] 启动 ${ALPHA_ROOT} 的服务（端口 ${PORT}）…`)
  const proc = spawn(
    python,
    ['-m', 'alpha', 'serve', '--host', '127.0.0.1', '--port', String(PORT)],
    { cwd: ALPHA_ROOT, stdio: 'inherit', windowsHide: false },
  )

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (await ok(healthUrl)) {
      console.log(`[alpha] 就绪：http://127.0.0.1:${PORT}`)
      if (SMOKE) {
        proc.kill()
        process.exit(0)
      }
      break
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  if (SMOKE) {
    console.error('[alpha] 启动超时')
    proc.kill()
    process.exit(1)
  }

  proc.on('exit', (code) => process.exit(code ?? 0))
}

void main()
