/**
 * subagent 域验证：形状 + 端到端 RPC 链路。
 *
 * 分两步：
 *   1. 形状：用真实客户端（`dsh-client-connection` 浏览器 bundle +
 *      `AbstractApiClient.callUnary`）调 subagent.* —— 这一层用 UNARY_VALUE_SCHEMAS
 *      做 schemastery 严格解析，形状不对就抛错。
 *   2. 链路：自建一个只注册 session.* + subagent.* 的后端（复用真实 SessionService
 *      与 SubagentService，executor 用脚本化 mock），跑「建父会话 → 建子会话 →
 *      子会话 prompt」，并订阅 mux / host 下行确认 subagent/result 与
 *      host/session-added(origin:'subagent')。
 *
 * 自装配而不是连 8000：subagent.* 的接线在 methods.ts（本任务不改），自装配让本
 * 脚本独立可跑、且不依赖真实 LLM。需要连已接线后端时传 `--base http://127.0.0.1:8000`。
 *
 *   node server/scripts/verify-subagents.mjs [--keep] [--base <url>]
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVER = path.join(ROOT, 'server')
const TMP = path.join(SERVER, 'scripts', '.verify-subagents-dist')
const DATA = path.join(SERVER, 'scripts', '.verify-subagents-data')
const KEEP = process.argv.includes('--keep')
const BASE_ARG = (() => {
  const index = process.argv.indexOf('--base')
  return index >= 0 ? process.argv[index + 1] : undefined
})()

let pass = 0
let fail = 0
function report(name, ok, detail = '') {
  if (ok) pass += 1
  else fail += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

// ------------------------------------------------------------------ 1. 装配

/** 编译到临时目录（不碰 dist/）。并行文件的既有错误不阻断 emit。 */
function buildToTemp() {
  fs.rmSync(TMP, { recursive: true, force: true })
  const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  spawnSync(process.execPath, [tsc, '-p', path.join(SERVER, 'tsconfig.json'), '--outDir', TMP], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  const entry = path.join(TMP, 'services', 'sessions.js')
  if (!fs.existsSync(entry)) {
    console.error(`[verify-subagents] 编译产物缺失：${entry}`)
    console.error('[verify-subagents] 先修复类型错误（或至少让 services/sessions.js 产出）')
    process.exit(1)
  }
}

async function startSelfHosted() {
  process.env.WEXORA_SERVER_DATA = DATA
  fs.rmSync(DATA, { recursive: true, force: true })
  const importFrom = (rel) => import(pathToFileURL(path.join(TMP, rel)).href)
  const { SessionService } = await importFrom('services/sessions.js')
  const { registerSubagentMethods } = await importFrom('methods/subagents.js')
  const { registerMethods } = await importFrom('rpc/router.js')
  const { createServer } = await importFrom('server.js')

  const executor = {
    async *chatStream() {
      yield { type: 'text-delta', index: 0, text: '来自子智能体的 mock 回复' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sessions = new SessionService(
    executor,
    {
      skillsPrompt: () => '',
      agentPreset: () => undefined,
      tools: { run: async () => ({ content: '' }) },
      toolList: () => [],
    },
    // 默认模型选择器：本脚本用 mock executor，原先漏传导致子会话报「尚未选择模型」。
    () => ({ provider: 'mock', model: 'mock-chat' }),
  )
  registerMethods({
    'session.list': async () => sessions.list(),
    'session.create': async (payload) => sessions.create(payload ?? {}),
    'session.history': async (payload) => sessions.history(String(payload?.sessionId ?? '')),
    'session.prompt': async (payload) => sessions.prompt(String(payload?.sessionId ?? ''), payload ?? {}),
    'session.cancel': async (payload) => sessions.cancel(String(payload?.sessionId ?? '')),
  })
  const subagents = registerSubagentMethods({ sessions })

  const server = createServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    base: `http://127.0.0.1:${port}`,
    dispose: () => {
      subagents.dispose()
      server.close()
    },
  }
}

// ------------------------------------------------------------------ 2. 客户端

function loadClient(base) {
  let captured = null
  globalThis.window = { __ModuleLoader__: { load(record) { captured = record } } }
  const bundlePath = path.join(ROOT, 'node_modules', '@deepseek-ai', 'dsh-client-connection', 'lib', 'client.js')
  new Function(fs.readFileSync(bundlePath, 'utf8'))()
  if (captured === null) throw new Error('未能从 client bundle 捕获模块记录')
  const require = createRequire(import.meta.url)
  const AbstractApiClient = captured.factory(require).AbstractApiClient
  globalThis.location = { origin: base }
  class LocalApiClient extends AbstractApiClient {
    doFetch(url, init) {
      return fetch(String(url), init)
    }
  }
  return new LocalApiClient()
}

// ------------------------------------------------------------------ 3. SSE 下行

function openSse(url) {
  const ac = new AbortController()
  const frames = []
  const pump = (async () => {
    const response = await fetch(url, { signal: ac.signal })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue
          const text = line.slice(5).trim()
          if (text.length === 0) continue
          try {
            frames.push(JSON.parse(text))
          } catch {
            /* 忽略非 JSON 行 */
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  })().catch(() => undefined)
  return { frames, close: () => { ac.abort(); void pump } }
}

function waitFor(frames, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      const hit = frames.find(predicate)
      if (hit !== undefined) return resolve(hit)
      if (Date.now() > deadline) return reject(new Error(`等待事件超时（${timeoutMs}ms）`))
      setTimeout(tick, 25)
    }
    tick()
  })
}

const isChildTurnEnd = (sessionId) => (frame) =>
  frame.method === 'session/event' &&
  frame.payload?.type === 'session/event' &&
  frame.payload?.sessionId === sessionId &&
  frame.payload?.event?.type === 'turn/end'

const isParentResult = (parentSessionId) => (frame) =>
  frame.method === 'session/event' &&
  frame.payload?.type === 'session/event' &&
  frame.payload?.sessionId === parentSessionId &&
  frame.payload?.event?.type === 'subagent/result'

const isSubagentAdded = (childSessionId) => (frame) =>
  frame.method === 'host/session-added' &&
  frame.payload?.type === 'host/session-added' &&
  frame.payload?.sessionId === childSessionId &&
  frame.payload?.origin === 'subagent'

// ------------------------------------------------------------------ 4. 跑

let hosted = null
let mux = null
let host = null
try {
  let base = BASE_ARG
  if (base === undefined) {
    buildToTemp()
    hosted = await startSelfHosted()
    base = hosted.base
  }
  console.log(`[verify-subagents] 后端 ${base}\n`)

  const client = loadClient(base)

  // ---- 形状：四个方法的返回值都要过客户端 schemastery 解析。
  const shapeCases = [
    ['subagent.list', { parentSessionId: '__missing__' }],
    ['subagent.history', { parentSessionId: '__missing__', childSessionId: 'c-1', mode: 'continuable' }],
    ['subagent.prompt', { parentSessionId: '__missing__', childSessionId: 'c-1', mode: 'continuable', content: [{ type: 'text', text: 'x' }] }],
    ['subagent.interrupt', { parentSessionId: '__missing__', childSessionId: 'c-1', mode: 'continuable' }],
  ]
  for (const [method, payload] of shapeCases) {
    try {
      const { result } = await client.callUnary(method, payload)
      // 父会话不存在 → 业务失败也说明返回形状（RpcError）能被解析。
      report(`形状 ${method}`, true, result.ok ? 'ok' : `${result.error.code}: ${result.error.message}`)
    } catch (error) {
      report(`形状 ${method}`, false, error instanceof Error ? error.message : String(error))
    }
  }

  // ---- 链路：建父会话 → 建子会话（prompt 隐式建）→ 子会话 prompt。
  mux = openSse(`${base}/api/events.mux`)
  host = openSse(`${base}/api/events.host`)

  const created = await client.callUnary('session.create', {})
  if (!created.result.ok) throw new Error(`session.create 失败：${JSON.stringify(created.result)}`)
  const parentSessionId = created.result.value.sessionId
  report('链路 session.create（父会话）', typeof parentSessionId === 'string' && parentSessionId.length > 0, parentSessionId)

  const childSessionId = 'child-verify-1'
  const prompted = await client.callUnary('subagent.prompt', {
    parentSessionId,
    childSessionId,
    mode: 'continuable',
    content: [{ type: 'text', text: '你好，子智能体' }],
  })
  report(
    '链路 subagent.prompt（建子会话 + 发问）',
    prompted.result.ok === true && typeof prompted.result.value?.messageId === 'string',
    JSON.stringify(prompted.result),
  )

  const settled = await Promise.all([
    waitFor(mux.frames, isChildTurnEnd(childSessionId)).catch((error) => {
      report('链路 子会话 turn/end', false, error instanceof Error ? error.message : String(error))
      return undefined
    }),
    waitFor(mux.frames, isParentResult(parentSessionId)).catch((error) => {
      report('链路 父会话收到 subagent/result', false, error instanceof Error ? error.message : String(error))
      return undefined
    }),
  ])
  const [turnEnd, parentResult] = settled
  if (turnEnd !== undefined) {
    report('链路 子会话 turn/end', true, `reason=${JSON.stringify(turnEnd.payload.event.data.reason)}`)
  }
  if (parentResult !== undefined) {
    const data = parentResult.payload.event.data
    report(
      '链路 父会话收到 subagent/result',
      data.childSessionId === childSessionId && typeof data.text === 'string' && data.status === 'done',
      `status=${data.status} text=${JSON.stringify(data.text)}`,
    )
  }

  const added = await waitFor(host.frames, isSubagentAdded(childSessionId), 5_000).catch(() => undefined)
  report('链路 host/session-added(origin=subagent, parentSessionId)', added !== undefined && added.payload.parentSessionId === parentSessionId)

  const listed = await client.callUnary('subagent.list', { parentSessionId })
  const entries = listed.result.ok ? listed.result.value.entries : []
  const childEntry = entries.find((entry) => entry.id === childSessionId)
  report(
    '链路 subagent.list（子会话在列、已结束）',
    listed.result.ok === true &&
      listed.result.value.parentAvailable === true &&
      childEntry !== undefined &&
      childEntry.mode === 'continuable' &&
      childEntry.activity === 'inactive',
    JSON.stringify(entries),
  )

  const history = await client.callUnary('subagent.history', { parentSessionId, childSessionId, mode: 'continuable' })
  const types = history.result.ok ? history.result.value.events.map((entry) => entry.event.type) : []
  report(
    '链路 subagent.history（事件窗口）',
    history.result.ok === true && types.includes('turn/start') && types.includes('turn/end') && history.result.value.hasMore === false,
    types.join(','),
  )

  const interrupted = await client.callUnary('subagent.interrupt', { parentSessionId, childSessionId, mode: 'continuable' })
  report('链路 subagent.interrupt', interrupted.result.ok === true && interrupted.result.value.accepted === true, JSON.stringify(interrupted.result))

  // 持久化证据：data/subagents.json 里应有一条父子关系。
  if (hosted !== null) {
    const file = path.join(DATA, 'subagents.json')
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      const row = (parsed.entries ?? []).find((entry) => entry.childSessionId === childSessionId)
      report('持久化 data/subagents.json', row !== undefined && row.parentSessionId === parentSessionId && row.status === 'done', JSON.stringify(row))
    } catch (error) {
      report('持久化 data/subagents.json', false, error instanceof Error ? error.message : String(error))
    }
  }
} catch (error) {
  report('验证执行', false, error instanceof Error ? error.message : String(error))
} finally {
  mux?.close()
  host?.close()
  hosted?.dispose()
  if (!KEEP) {
    fs.rmSync(TMP, { recursive: true, force: true })
    fs.rmSync(DATA, { recursive: true, force: true })
  }
}

console.log(`\n${pass}/${pass + fail} 通过`)
if (fail > 0) process.exitCode = 1
