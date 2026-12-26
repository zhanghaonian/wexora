#!/usr/bin/env node
/**
 * 验证入口 runner（E-4：三套验证体系统一）。
 *
 * 以前 `verify:all` 是 package.json 里一条几百字符的 `&&` 长串，CI 里又另抄一份，
 * 两边都会漂移，磁盘上写好的脚本也可能从来没被跑过（verify-llm-retry /
 * verify-llm-timeout / verify-subagent-lifecycle 就是这么漏掉的）。
 *
 * 现在：唯一事实来源是 server/scripts/manifest.mjs，本 runner 从它生成执行计划，
 * 并在跑之前做双向覆盖校验：
 *   - 磁盘上每个验证入口都必须已登记（漏注册 → exit 2）；
 *   - 清单里每个入口都必须真实存在（登记了已删除的脚本 → exit 2）。
 *
 * 用法：
 *   node scripts/run-verify.mjs                     # 全量、并行（默认并发 4）
 *   node scripts/run-verify.mjs --serial            # 串行（排查端口/资源冲突时用）
 *   node scripts/run-verify.mjs --concurrency 8     # 指定并发（node 脚本那一波）
 *   node scripts/run-verify.mjs --vitest-concurrency 2 # vitest 那一波的并发（默认 1）
 *   node scripts/run-verify.mjs --only llm          # 只跑文件路径含 llm 的条目
 *   node scripts/run-verify.mjs --list              # 只打印执行计划
 *   node scripts/run-verify.mjs --no-coverage-check # 跳过覆盖校验（仅排查用）
 *
 * 退出码：0 = 全绿；1 = 有 active 条目失败/超时；2 = 清单与磁盘不一致（防漏注册）。
 */

import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { entries, discovery, VERIFY_MANIFEST_VERSION } from '../server/scripts/manifest.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const argv = process.argv.slice(2)
const flag = (name) => argv.includes('--' + name)
const opt = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const serial = flag('serial')
const only = opt('only', null)
const layerFilter = opt('layer', null) // E-4 规格：'unit' | 'integration'
const coverageCheck = !flag('no-coverage-check')
const concurrency = serial ? 1 : Number(opt('concurrency', Math.max(2, Math.min(4, os.cpus().length - 1))))
// vitest 用例单独串行（第二波）。理由：server/tests/checkpoint-review.test.ts 这类
// git / 进程密集的集成用例总量 40-60s，在并发 4 下会撞它自己内联的 30s 超时
// （实测偶发红）；单独跑则 7/7 通过、41s。node 脚本照旧并行——它们才是数量多的那侧。
const vitestConcurrency = serial ? 1 : Number(opt('vitest-concurrency', 1))
const reportPath = path.resolve(ROOT, opt('report', 'dist/verify-report.json'))

const DEFAULT_TIMEOUT = { node: 300_000, vitest: 240_000 }

// ---------------------------------------------------------------- 覆盖校验（防漏注册）

/** 把 manifest 里的 pattern 展开成仓库相对路径列表（只用 readdir，不依赖 glob 库）。 */
function expand(pattern) {
  const [dir, filePattern] = splitPattern(pattern)
  const abs = path.join(ROOT, dir)
  if (!fs.existsSync(abs)) return []
  const re = globToRegExp(filePattern)
  return fs
    .readdirSync(abs, { withFileTypes: true })
    .filter((d) => d.isFile() && re.test(d.name))
    .map((d) => (dir === '.' ? d.name : dir + '/' + d.name))
    .sort()
}

function splitPattern(pattern) {
  const i = pattern.lastIndexOf('/')
  return i < 0 ? ['.', pattern] : [pattern.slice(0, i), pattern.slice(i + 1)]
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp('^' + escaped + '$')
}

function coverageProblems() {
  const problems = []
  const registered = new Set(entries.map((e) => e.file))

  // 1) 漏注册：磁盘上有、清单里没有
  const onDisk = new Set()
  for (const d of discovery) {
    for (const file of expand(d.pattern)) onDisk.add(file)
  }
  for (const file of [...onDisk].sort()) {
    if (!registered.has(file)) problems.push(`漏注册：${file} 存在于磁盘，但没有写进 server/scripts/manifest.mjs 的 entries`)
  }

  // 2) 幽灵登记：清单里有、磁盘上没有
  for (const e of entries) {
    if (!fs.existsSync(path.join(ROOT, e.file))) problems.push(`幽灵登记：${e.file} 在 manifest 里，但磁盘上没有这个文件`)
  }

  // 3) 重复登记
  const seen = new Map()
  for (const e of entries) {
    if (seen.has(e.file)) problems.push(`重复登记：${e.file} 在 manifest 里出现了两次`)
    seen.set(e.file, true)
  }

  // 4) 隔离项必须有理由
  for (const e of entries) {
    if (e.state === 'quarantined' && !String(e.reason ?? '').trim()) {
      problems.push(`无理由隔离：${e.file} 标了 state: 'quarantined' 但没写 reason`)
    }
  }

  return problems
}

// ---------------------------------------------------------------- 执行计划

function vitestBin() {
  const candidates = [
    path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
    path.join(ROOT, 'node_modules', 'vitest', 'dist', 'cli.js'),
  ]
  for (const c of candidates) if (fs.existsSync(c)) return c
  return null
}

const layerOf = (e) => e.layer ?? (e.kind === 'vitest' ? 'unit' : 'integration')

function plan() {
  const bin = vitestBin()
  return entries
    .filter((e) => (only ? e.file.includes(only) : true))
    .filter((e) => (layerFilter ? layerOf(e) === layerFilter : true))
    .map((e) => {
      const state = e.state ?? 'active'
      const timeoutMs = e.timeoutMs ?? DEFAULT_TIMEOUT[e.kind] ?? DEFAULT_TIMEOUT.node
      const args = e.args ?? []
      let cmd
      let cmdArgs
      if (e.kind === 'vitest') {
        if (!bin) throw new Error('找不到 vitest 可执行文件（node_modules/vitest/vitest.mjs）；先 npm ci')
        cmd = process.execPath
        cmdArgs = [bin, 'run', e.file, ...args]
      } else {
        cmd = process.execPath
        cmdArgs = [e.file, ...args]
      }
      return { entry: e, file: e.file, kind: e.kind, layer: layerOf(e), state, timeoutMs, cmd, cmdArgs }
    })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

function killTree(child) {
  if (!child || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else child.kill('SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

/** 为 needsServer 条目拉起一个隔离数据目录、独立临时端口的共享后端实例。 */
async function startSharedServer(includeMockLlm = false) {
  const entryFile = path.join(ROOT, 'server', 'dist', 'index.js')
  if (!fs.existsSync(entryFile)) {
    throw new Error('缺少 server/dist/index.js；先运行 npm run build:server 再跑 verify:all')
  }
  const port = await freePort()
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-verify-srv-'))
  const dataDir = path.join(tmpRoot, 'data')
  const workDir = path.join(tmpRoot, 'work')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  const env = {
    ...process.env,
    WEXORA_SERVER_HOST: '127.0.0.1',
    WEXORA_SERVER_PORT: String(port),
    WEXORA_SERVER_DATA: dataDir,
    WEXORA_SKIP_MARKET_WARMUP: '1',
    WEXORA_DISABLE_AUTOUPDATE: '1',
  }
  delete env.ELECTRON_RUN_AS_NODE
  const logs = []
  const child = spawn(process.execPath, [entryFile], {
    cwd: workDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const keep = (c) => {
    logs.push(String(c))
    if (logs.length > 60) logs.shift()
  }
  child.stdout.on('data', keep)
  child.stderr.on('data', keep)
  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 60_000
  for (;;) {
    if (child.exitCode !== null) {
      killTree(child)
      fs.rmSync(tmpRoot, { recursive: true, force: true })
      throw new Error(`共享后端提前退出 code=${child.exitCode}：\n${logs.join('')}`)
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(3000) })
      if (res.ok) break
    } catch {
      /* 尚未就绪 */
    }
    if (Date.now() > deadline) {
      killTree(child)
      fs.rmSync(tmpRoot, { recursive: true, force: true })
      throw new Error('共享后端 60s 内未就绪')
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  let mockChild
  let mockBaseUrl
  if (includeMockLlm) {
    const mockPort = await freePort()
    mockBaseUrl = `http://127.0.0.1:${mockPort}`
    const mockEnv = { ...env, MOCK_TOOL: 'write_file' }
    mockChild = spawn(process.execPath, [path.join(ROOT, 'server', 'scripts', 'mock-llm.mjs'), String(mockPort)], {
      cwd: workDir,
      env: mockEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    mockChild.stdout.resume()
    mockChild.stderr.resume()
    const mockDeadline = Date.now() + 20_000
    for (;;) {
      try {
        const res = await fetch(`${mockBaseUrl}/models`, { signal: AbortSignal.timeout(2000) })
        if (res.ok) break
      } catch {
        /* 尚未就绪 */
      }
      if (Date.now() > mockDeadline) {
        killTree(mockChild)
        killTree(child)
        throw new Error('mock LLM 20s 内未就绪')
      }
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  return {
    baseUrl,
    mockBaseUrl,
    async close() {
      killTree(mockChild)
      killTree(child)
      await new Promise((r) => setTimeout(r, 300))
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
    },
  }
}

// ---------------------------------------------------------------- 跑

function runOne(item) {
  return new Promise((resolve) => {
    const started = Date.now()
    const env = { ...process.env, ...(item.extraEnv || {}), FORCE_COLOR: '0', CI: process.env.CI ?? '1' }
    delete env.ELECTRON_RUN_AS_NODE
    const extraArgs = item.entry.needsServer ? (item.serverArgs ?? []) : []
    const child = spawn(item.cmd, [...item.cmdArgs, ...extraArgs], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const out = []
    let timedOut = false
    const keep = (chunk) => {
      const text = String(chunk)
      out.push(text)
      // 只留尾部，避免一个吵脚本把内存吃满
      const total = out.reduce((n, s) => n + s.length, 0)
      if (total > 64_000) out.splice(0, out.length - 8)
    }

    child.stdout.on('data', keep)
    child.stderr.on('data', keep)

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, item.timeoutMs)

    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ...item, status: 'error', code: null, durationMs: Date.now() - started, tail: [String(err && err.message)] })
    })

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const text = out.join('')
      const tail = text.trim().split(/\r?\n/).slice(-25)
      let status
      if (timedOut) status = 'timeout'
      else if (signal) status = 'signal'
      else if (code === 0) status = 'pass'
      else status = 'fail'
      resolve({ ...item, status, code, signal, durationMs: Date.now() - started, tail })
    })
  })
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const problems = coverageCheck ? coverageProblems() : []
  if (problems.length > 0) {
    console.error(`[verify] 清单与磁盘不一致（manifest 版本 ${VERIFY_MANIFEST_VERSION}），共 ${problems.length} 处：`)
    for (const p of problems) console.error('  ✗ ' + p)
    console.error('[verify] 修好再跑：漏注册的补进 server/scripts/manifest.mjs，幽灵登记/重复登记的从清单里删掉。')
    process.exit(2)
  }

  const items = plan()
  const active = items.filter((i) => i.state !== 'quarantined')
  const quarantined = items.filter((i) => i.state === 'quarantined')

  console.log(`[verify] manifest v${VERIFY_MANIFEST_VERSION}：${items.length} 个入口（active ${active.length} / 隔离 ${quarantined.length}），并发 ${concurrency}`)
  if (only) console.log(`[verify] 过滤：--only ${only}`)

  if (flag('list')) {
    for (const i of items) console.log(`  ${i.state === 'quarantined' ? 'Q' : 'A'} ${i.kind.padEnd(6)} ${i.file}`)
    return
  }

  const started = Date.now()
  const results = new Array(items.length)
  let done = 0

  // needsServer 的 active 条目先串行跑在一个共享后端实例上（共享实例上有可变 settings/会话状态，
  // 串行避免互相污染）；它们不进入后面的并行 node 波。
  const slots = items.map((item, idx) => ({ item, idx }))
  const serverActive = slots.filter((s) => s.item.state !== 'quarantined' && s.item.entry.needsServer)
  if (serverActive.length > 0) {
    console.log(`[verify] needsServer：为 ${serverActive.length} 个条目启动隔离共享后端（串行执行）`)
    const needMock = serverActive.some((s) => s.item.entry.needsMockLlm)
    const shared = await startSharedServer(needMock)
    try {
      for (const slot of serverActive) {
        const extraEnv = { WEXORA_SERVER_URL: shared.baseUrl }
        if (shared.mockBaseUrl) extraEnv.WEXORA_MOCK_LLM_URL = shared.mockBaseUrl
        const item = { ...slot.item, serverArgs: [shared.baseUrl], extraEnv }
        const r = await runOne(item)
        results[slot.idx] = r
        done++
        const mark = r.status === 'pass' ? '✓' : r.status === 'timeout' ? '⏱' : '✗'
        console.log(`  ${mark} [${done}/${items.length}] ${item.file}${r.status === 'pass' ? '' : ` exit=${r.code ?? r.status}`}  (${r.durationMs}ms, shared-server)`)
      }
    } finally {
      await shared.close()
    }
  }

  // 其余两波执行。node 脚本（数量多、彼此独立）并行；vitest 用例串行。
  const waves = [
    { name: 'node', list: slots.filter((s) => s.item.kind !== 'vitest' && !(s.item.state !== 'quarantined' && s.item.entry.needsServer) && !(s.item.state !== 'quarantined' && s.item.entry.exclusive)), limit: concurrency },
    // exclusive：与全局单例状态（如全机 wexora-sandbox.exe 进程计数）冲突的脚本，排在并行 node 波之后单独串行跑。
    { name: 'exclusive', list: slots.filter((s) => s.item.kind !== 'vitest' && s.item.state !== 'quarantined' && s.item.entry.exclusive && !s.item.entry.needsServer), limit: 1 },
    { name: 'vitest', list: slots.filter((s) => s.item.kind === 'vitest'), limit: vitestConcurrency },
  ]

  for (const wave of waves) {
    if (wave.list.length === 0) continue
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const i = cursor++
        if (i >= wave.list.length) return
        const { item, idx } = wave.list[i]
        const r = await runOne(item)
        results[idx] = r
        done++
        const mark = r.status === 'pass' ? '✓' : r.status === 'timeout' ? '⏱' : '✗'
        const note = r.status === 'pass' ? '' : ` exit=${r.code ?? r.status}`
        console.log(`  ${mark} [${done}/${items.length}] ${item.file}${note}  (${r.durationMs}ms)`)
      }
    }
    console.log(`[verify] ${wave.name} 波：${wave.list.length} 个入口，并发 ${wave.limit}`)
    await Promise.all(Array.from({ length: Math.min(wave.limit, wave.list.length) }, worker))
  }

  const ok = results.filter((r) => r.status === 'pass')
  const failed = results.filter((r) => r.status !== 'pass')
  const failedActive = failed.filter((r) => r.state !== 'quarantined')
  const failedQuarantined = failed.filter((r) => r.state === 'quarantined')

  const durationMs = Date.now() - started
  const report = {
    manifestVersion: VERIFY_MANIFEST_VERSION,
    generatedAt: new Date().toISOString(),
    concurrency,
    vitestConcurrency,
    only,
    totals: {
      entries: items.length,
      active: active.length,
      quarantined: quarantined.length,
      passed: ok.length,
      failed: failed.length,
      failedActive: failedActive.length,
      failedQuarantined: failedQuarantined.length,
    },
    durationMs,
    results: results.map((r) => ({
      file: r.file,
      kind: r.kind,
      state: r.state,
      status: r.status,
      code: r.code ?? null,
      signal: r.signal ?? null,
      durationMs: r.durationMs,
      command: [r.cmd, ...r.cmdArgs].join(' '),
      tail: r.tail,
    })),
  }

  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')

  console.log('')
  console.log(`[verify] 通过 ${ok.length}/${items.length}，失败 ${failed.length}（其中 active ${failedActive.length}、已隔离 ${failedQuarantined.length}），耗时 ${(durationMs / 1000).toFixed(1)}s`)
  if (quarantined.length > 0) {
    console.log('[verify] 已登记但已知红（不计入退出码，详见 manifest 里的 reason）：')
    for (const r of failedQuarantined) console.log(`  Q ${r.file}  ${r.status} exit=${r.code ?? r.signal}`)
  }
  if (failedActive.length > 0) {
    console.log('[verify] active 条目失败：')
    for (const r of failedActive) {
      console.log(`  ✗ ${r.file}  ${r.status} exit=${r.code ?? r.signal}`)
      for (const line of r.tail.slice(-6)) console.log('      ' + line)
    }
  }
  console.log(`[verify] 报告：${path.relative(ROOT, reportPath)}`)

  process.exit(failedActive.length > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('[verify] runner 自身出错：' + (err && err.stack ? err.stack : String(err)))
  process.exit(2)
})