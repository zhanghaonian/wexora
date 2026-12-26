#!/usr/bin/env node
/**
 * E-8：后端开发期真热更（`tsc --watch` 编译 + 产物变更防抖重启后端）。
 *
 * 默认行为（`npm run dev:server` / `npm run dev:server:watch` / `npm run dev`）：
 *   1. 启动 `tsc -p server/tsconfig.json --watch --preserveWatchOutput`（增量编译）；
 *   2. 监听 `server/dist` 下的 `.js` 变更（Windows `fs.watch recursive`），防抖合并一轮编译产出后重启后端；
 *   3. 重启时杀掉整个子进程树（Windows taskkill /T /F），避免旧后端占着端口。
 *
 * 可选参数（便于隔离自测，不影响默认行为）：
 *   --dist <dir>       监听目录（默认 server/dist）
 *   --entry <file>     启动入口（默认 <dist>/index.js）
 *   --cwd <dir>        子进程工作目录（默认 server）
 *   --no-tsc           不启动 tsc（调用方自行保证 dist 产物最新）
 *   --tsc-project <p>  tsconfig 路径（默认 server/tsconfig.json）
 *   --debounce <ms>    变更防抖毫秒（默认 400）
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && process.argv[idx + 1] !== undefined ? process.argv[idx + 1] : fallback
}

const distDir = path.resolve(argValue('--dist', path.join(ROOT, 'server', 'dist')))
const entry = path.resolve(argValue('--entry', path.join(distDir, 'index.js')))
const childCwd = path.resolve(argValue('--cwd', path.join(ROOT, 'server')))
const tscProject = path.resolve(argValue('--tsc-project', path.join(ROOT, 'server', 'tsconfig.json')))
const noTsc = process.argv.includes('--no-tsc')
const debounceMs = Math.max(50, Number(argValue('--debounce', '400')) || 400)

let child = null
let tscProc = null
let debounceTimer = null
let shuttingDown = false
let restartChain = Promise.resolve()

function log(message) {
  console.log(`[dev:server] ${message}`)
}

function killTree(proc, sync = false) {
  if (proc === null || proc.pid === undefined || proc.exitCode !== null) return
  if (process.platform === 'win32') {
    if (sync) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
    else spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* 已退出 */
    }
  }
}

function startChild() {
  if (shuttingDown) return null
  if (!fs.existsSync(entry)) {
    log(`等待编译产物：${entry} 尚不存在`)
    return null
  }
  const proc = spawn(process.execPath, [entry], {
    cwd: childCwd,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  proc.stdout.on('data', (chunk) => process.stdout.write(chunk))
  proc.stderr.on('data', (chunk) => process.stderr.write(chunk))
  proc.on('exit', (code) => {
    if (!shuttingDown && child === proc) log(`后端进程退出 code=${code}（等待下次编译变更或手动重启）`)
  })
  child = proc
  log(`启动后端 pid=${proc.pid}`)
  return proc
}

async function restartChild(reason) {
  if (shuttingDown) return
  log(`检测到变更，重启后端：${reason}`)
  const prev = child
  child = null
  if (prev !== null) {
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        const k = spawn('taskkill', ['/pid', String(prev.pid), '/T', '/F'], { stdio: 'ignore' })
        k.on('exit', () => resolve())
        k.on('error', () => resolve())
        setTimeout(resolve, 2000).unref?.()
      })
    } else {
      try {
        prev.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
  }
  startChild()
}

function scheduleRestart(reason) {
  if (debounceTimer !== null) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    restartChain = restartChain.then(() => restartChild(reason)).catch(() => undefined)
  }, debounceMs)
}

// 启动 tsc --watch（除非 --no-tsc）
if (!noTsc) {
  const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  tscProc = spawn(process.execPath, [tscBin, '-p', tscProject, '--watch', '--preserveWatchOutput'], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  log(`tsc --watch 已启动（project=${path.relative(ROOT, tscProject)}）`)
}

// 启动初始后端（若产物已存在）
startChild()

// 监听编译产物 .js 变更
let watcher = null
try {
  fs.mkdirSync(distDir, { recursive: true })
  watcher = fs.watch(distDir, { recursive: true }, (_event, filename) => {
    if (filename === null || filename === undefined) return
    const name = String(filename)
    if (/\.(?:cjs|mjs|js)$/.test(name)) scheduleRestart(name)
  })
} catch (error) {
  log(`监听 dist 失败：${error instanceof Error ? error.message : String(error)}`)
}

function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  if (debounceTimer !== null) clearTimeout(debounceTimer)
  try {
    watcher?.close()
  } catch {
    /* ignore */
  }
  killTree(child, true)
  if (tscProc !== null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(tscProc.pid), '/T', '/F'], { stdio: 'ignore' })
    else tscProc.kill('SIGTERM')
  }
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('exit', () => {
  if (process.platform === 'win32') {
    for (const p of [child, tscProc]) {
      if (p !== null && p.pid !== undefined) {
        try {
          spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' })
        } catch {
          /* ignore */
        }
      }
    }
  }
})
