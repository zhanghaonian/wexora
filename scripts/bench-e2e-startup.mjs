#!/usr/bin/env node
/**
 * 端到端启动测量（E-7）：从桌面壳进程启动测到渲染进程 first-paint。
 *
 * 读取壳输出中的 `[wexora-startup] {"stage":...,"atMs":...}` 结构化行（由
 * shell/src/main.ts 输出，渲染进程 first-paint 经 executeJavaScript 标记）。
 * 用法：
 *   node scripts/bench-e2e-startup.mjs --check-budget        # 按 bench/dist-budget.json 门禁
 *   node scripts/bench-e2e-startup.mjs --update-baseline     # 写入 bench/e2e-startup-baseline.json
 * 环境变量：
 *   WEXORA_E2E_EXE      指定可执行文件（默认 dist/win-unpacked/Wexora.exe，不存在则用 electron .）
 *   WEXORA_E2E_TIMEOUT_MS 超时毫秒（默认 60000）
 */
import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
// 注意：dist/win-unpacked/Wexora.exe 是 Rust 启动器（把 stdout/stderr 重定向到 null），
// 真正的 Electron 主程序被 afterPack 改名为 Wexora-core.exe。测量必须直接跑 core，
// 并在环境里设 ELECTRON_DISABLE_SANDBOX=1（等价于启动器做的事）。
const coreExe = path.join(ROOT, 'dist', 'win-unpacked', 'Wexora-core.exe')
const defaultExe = fs.existsSync(coreExe) ? coreExe : path.join(ROOT, 'dist', 'win-unpacked', 'Wexora.exe')
const usePackaged = fs.existsSync(defaultExe) || process.env.WEXORA_E2E_PACKAGED === '1'
const localElectronExe =
  process.platform === 'win32'
    ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
    : path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
const fallbackElectron = fs.existsSync(localElectronExe)
  ? localElectronExe
  : path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron')
const exePath = process.env.WEXORA_E2E_EXE || (usePackaged ? defaultExe : fallbackElectron)
const timeoutMs = Number(process.env.WEXORA_E2E_TIMEOUT_MS ?? 60_000)
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-e2e-bench-'))

const spawnArgs = usePackaged ? ['--no-sandbox'] : ['.', '--no-sandbox']
const childEnv = {
  ...process.env,
  WEXORA_SERVER_DATA: dataDir,
  ELECTRON_DISABLE_SANDBOX: '1',
  WEXORA_SKIP_MARKET_WARMUP: '1',
  WEXORA_DISABLE_AUTOUPDATE: '1',
}
// 宿主开发工具若用 Electron 充当 node（ELECTRON_RUN_AS_NODE=1），子进程继承后会变成纯 Node 不开窗。
delete childEnv.ELECTRON_RUN_AS_NODE
delete childEnv.ELECTRON_NO_ATTACH_CONSOLE
const child = spawn(exePath, spawnArgs, {
  cwd: ROOT,
  env: childEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
  shell: process.platform === 'win32' && exePath.endsWith('.cmd'),
})

const stages = new Map([['process:spawn', 0]])
let buffer = ''
let settled = false
let resolveDone
let rejectDone
const done = new Promise((resolve, reject) => {
  resolveDone = resolve
  rejectDone = reject
})

const timer = setTimeout(() => {
  if (!settled) {
    settled = true
    rejectDone(new Error(`端到端启动超时（${timeoutMs}ms），已收到阶段：${[...stages.keys()].join(', ')}`))
  }
}, timeoutMs)

function onLine(line) {
  const idx = line.indexOf('[wexora-startup] ')
  if (idx < 0) return
  try {
    const obj = JSON.parse(line.slice(idx + '[wexora-startup] '.length))
    if (obj && typeof obj.stage === 'string' && typeof obj.atMs === 'number') {
      stages.set(obj.stage, obj.atMs)
      if (obj.stage === 'renderer:first-paint' && !settled) {
        settled = true
        clearTimeout(timer)
        resolveDone(obj.atMs)
      } else if (obj.stage === 'window:ready-to-show' && !settled) {
        // 兜底：页面已在启动页等场景没有可导航 URL 时 did-finish-load 可能早于监听，
        // ready-to-show 后宽限 5s 仍无 first-paint 则按窗口就绪结算，绝不空等到 60s。
        setTimeout(() => {
          if (!settled) {
            const fallbackAtMs = stages.get('window:ready-to-show') ?? obj.atMs
            stages.set('renderer:first-paint', fallbackAtMs)
            stages.set('renderer:first-paint:fallback-ready-to-show', fallbackAtMs)
            settled = true
            clearTimeout(timer)
            resolveDone(fallbackAtMs)
          }
        }, 5000).unref()
      }
    }
  } catch {
    /* 非 JSON 行忽略 */
  }
}

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  const lines = buffer.split(/\r?\n/)
  buffer = lines.pop() ?? ''
  for (const line of lines) onLine(line)
})
child.stderr.on('data', (chunk) => {
  const text = chunk.toString('utf8')
  for (const line of text.split(/\r?\n/)) onLine(line)
})
child.once('exit', (code) => {
  if (!settled) {
    settled = true
    clearTimeout(timer)
    rejectDone(new Error(`桌面进程提前退出（code=${code}），已收到阶段：${[...stages.keys()].join(', ')}`))
  }
})

function killTree() {
  try {
    if (process.platform === 'win32') execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' })
    else child.kill('SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

try {
  const firstPaintMs = await done
  killTree()
  fs.rmSync(dataDir, { recursive: true, force: true })
  const summary = {
    firstPaintMs,
    stages: Object.fromEntries(stages),
    target: usePackaged ? path.relative(ROOT, exePath) : 'electron .',
    at: new Date().toISOString(),
  }
  console.log(JSON.stringify(summary, null, 2))

  if (args.includes('--update-baseline')) {
    const target = path.join(ROOT, 'bench', 'e2e-startup-baseline.json')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, JSON.stringify({ ...summary, tolerance: 1.25 }, null, 2) + '\n', 'utf8')
  } else if (args.includes('--check-budget')) {
    const budget = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench', 'dist-budget.json'), 'utf8'))
    const maxMs = Number(process.env.WEXORA_E2E_FIRST_PAINT_MAX_MS ?? budget.e2eFirstPaintMaxMs ?? 15_000)
    if (firstPaintMs > maxMs) {
      console.error(`✗ 端到端首屏 ${firstPaintMs}ms 超过预算 ${maxMs}ms`)
      process.exit(1)
    }
    console.log(`✓ 端到端首屏 ${firstPaintMs}ms 在预算 ${maxMs}ms 内`)
  }
} catch (error) {
  console.error('✗ 端到端启动测量失败：' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
} finally {
  killTree()
  fs.rmSync(dataDir, { recursive: true, force: true })
}
