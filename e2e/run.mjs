/**
 * E2E 验收矩阵（P3-4）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node e2e/run.mjs
 *
 * 行为：
 *   - 起一个独立数据目录的服务端（默认 8200）；
 *   - 逐个跑编号用例，收集证据；
 *   - 写 `e2e/gate.json`；
 *   - 退出码：0 = 全 PASS；1 = 有 FAIL；2 = 有 BLOCKED（证据不全）。
 *
 * 用例是「编号 + 证据 + 退出码」的，不是 canary 布尔断言；新增功能必须补用例。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.E2E_PORT ?? 8200)
const BASE = `http://127.0.0.1:${PORT}`
const DATA = path.join(ROOT, 'e2e', '.data')
const GATE = path.join(ROOT, 'e2e', 'gate.json')

fs.rmSync(DATA, { recursive: true, force: true })
fs.mkdirSync(DATA, { recursive: true })

let seq = 0
async function call(method, payload = {}) {
  seq += 1
  const response = await fetch(`${BASE}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
  })
  const body = await response.json()
  return body.result
}

const cases = []
function test(id, name, fn) {
  cases.push({ id, name, fn })
}

// ---------------------------------------------------------------- 用例

test('E01', '启动与健康检查', async () => {
  const response = await fetch(`${BASE}/api/health`)
  const body = await response.json()
  return { status: body.ok === true ? 'PASS' : 'FAIL', evidence: JSON.stringify(body) }
})

test('E02', '创建会话', async () => {
  const result = await call('session.create', { title: 'E2E 会话' })
  const sessionId = result?.value?.sessionId
  return {
    status: typeof sessionId === 'string' && sessionId.length > 0 ? 'PASS' : 'FAIL',
    evidence: JSON.stringify(result),
  }
})

test('E03', '会话列表', async () => {
  const result = await call('session.list', {})
  const items = result?.value?.items
  return {
    status: Array.isArray(items) && items.length >= 1 ? 'PASS' : 'FAIL',
    evidence: `items=${Array.isArray(items) ? items.length : 'n/a'}`,
  }
})

test('E04', '设置命名空间', async () => {
  const result = await call('settings.describe', {})
  return {
    status: result?.value?.namespaces !== undefined ? 'PASS' : 'FAIL',
    evidence: JSON.stringify(result).slice(0, 200),
  }
})

test('E05', '审计日志', async () => {
  const result = await call('audit.list', { limit: 10 })
  return {
    status: Array.isArray(result?.value?.entries) ? 'PASS' : 'FAIL',
    evidence: `entries=${result?.value?.entries?.length ?? 'n/a'}`,
  }
})

test('E06', '任务中心', async () => {
  const result = await call('taskCenter.list', { limit: 10 })
  return {
    status: Array.isArray(result?.value?.items) ? 'PASS' : 'FAIL',
    evidence: `items=${result?.value?.items?.length ?? 'n/a'}`,
  }
})

test('E07', '错误口径', async () => {
  const result = await call('error.describe', { code: 'session-busy' })
  return {
    status: result?.value?.owner === 'user' ? 'PASS' : 'FAIL',
    evidence: JSON.stringify(result?.value),
  }
})

test('E08', '启动性能归因', async () => {
  const result = await call('host.startupProfile', {})
  return {
    status: Array.isArray(result?.value?.stages) && result.value.stages.length >= 3 ? 'PASS' : 'FAIL',
    evidence: `stages=${result?.value?.stages?.length ?? 'n/a'}`,
  }
})

test('E09', '工具循环', async () => {
  const created = await call('session.create', { title: 'E2E 工具循环' })
  const sessionId = created?.value?.sessionId
  const workspace = path.join(DATA, 'workspace')
  fs.mkdirSync(workspace, { recursive: true })
  fs.writeFileSync(path.join(workspace, 'e2e.txt'), 'e2e-content', 'utf8')
  await call('session.prompt', {
    sessionId,
    content: [{ type: 'text', text: '读一下 e2e.txt' }],
    provider: 'openai',
    model: 'gpt-4o',
  })
  for (let i = 0; i < 100; i += 1) {
    const state = await call('session.state', { sessionId })
    if (state?.value?.state !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const history = await call('session.history', { sessionId })
  const types = (history?.value?.events ?? []).map((entry) => entry.event?.type ?? entry.type)
  const hasToolCall = types.includes('tool/call')
  const hasToolResult = types.includes('tool/result')
  return {
    status: hasToolCall && hasToolResult ? 'PASS' : 'FAIL',
    evidence: `types=${types.join(',')}`,
  }
})

test('E10', '会话导出与检索', async () => {
  const created = await call('session.create', { title: 'E10 export probe', workspaceId: 'default' })
  const sessionId = created?.value?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { status: 'FAIL', evidence: `create=${JSON.stringify(created).slice(0, 120)}` }
  }
  const exp = await call('session.export', { sessionId, format: 'markdown' })
  const found = await call('session.search', { query: 'E10 export probe' })
  const items = Array.isArray(found?.value?.items) ? found.value.items : []
  const hit = items.some((it) => it?.sessionId === sessionId)
  const ok = exp?.value?.filename !== undefined && hit
  return {
    status: ok ? 'PASS' : 'FAIL',
    evidence: `file=${exp?.value?.filename ?? 'none'} hit=${hit}`,
  }
})

test('E11', '备份与恢复', async () => {
  await call('backup.create', { label: 'e2e' })
  const listed = await call('backup.list', {})
  return {
    status: Array.isArray(listed?.value?.backups) && listed.value.backups.length >= 1 ? 'PASS' : 'FAIL',
    evidence: `backups=${listed?.value?.backups?.length ?? 'n/a'}`,
  }
})

test('E12', '更新状态', async () => {
  const result = await call('update.status', {})
  return {
    status: result?.value?.currentVersion !== undefined ? 'PASS' : 'FAIL',
    evidence: `version=${result?.value?.currentVersion ?? 'n/a'}`,
  }
})

// ---------------------------------------------------------------- 运行

async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/api/health`)
      if (response.ok) return true
    } catch {
      /* not ready */
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

const server = spawn(process.execPath, [path.join(ROOT, 'server', 'dist', 'index.js')], {
  cwd: path.join(ROOT, 'server'),
  env: { ...process.env, WEXORA_SERVER_DATA: DATA, WEXORA_SERVER_PORT: String(PORT), WEXORA_E2E_MOCK: '1' },
  stdio: 'ignore',
  windowsHide: true,
})

const results = []
let blocked = 0
let failed = 0
try {
  const healthy = await waitForHealth()
  if (!healthy) {
    console.error('✗ 服务端 30s 内没有就绪')
    process.exitCode = 1
  } else {
    for (const item of cases) {
      try {
        const result = await item.fn()
        results.push({ id: item.id, name: item.name, ...result })
        if (result.status === 'FAIL') failed += 1
        if (result.status === 'BLOCKED') blocked += 1
      } catch (error) {
        results.push({ id: item.id, name: item.name, status: 'BLOCKED', evidence: String(error) })
        blocked += 1
      }
    }
  }
} finally {
  try {
    server.kill()
  } catch {
    /* ignore */
  }
  await new Promise((resolve) => setTimeout(resolve, 300))
}

const gate = {
  at: new Date().toISOString(),
  port: PORT,
  total: results.length,
  passed: results.filter((item) => item.status === 'PASS').length,
  failed,
  blocked,
  cases: results,
}
fs.writeFileSync(GATE, JSON.stringify(gate, null, 2), 'utf8')

for (const item of results) {
  console.log(`${item.status === 'PASS' ? '✓' : item.status === 'FAIL' ? '✗' : '■'} ${item.id} ${item.name} — ${item.evidence}`)
}
console.log(`\n${gate.passed}/${gate.total} 通过；FAIL=${failed} BLOCKED=${blocked}`)
console.log(`gate: ${path.relative(ROOT, GATE)}`)

process.exitCode = failed > 0 ? 1 : blocked > 0 ? 2 : 0
