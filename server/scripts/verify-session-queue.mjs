/**
 * C-6 验证：`session_queue` 的 `starting` 项跨重启不再永久卡死。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-session-queue.mjs
 *
 * 覆盖：
 *   A. 单元级（SessionQueue）：`load()` 把 `starting` 归一为 `pending`，
 *      且不影响 `pending` / `done` 项；`remove` 的 `allowStarting` 兜底。
 *   B. 集成级（重启）：磁盘上留一条 `starting` 项 + 一个会话 → 构造
 *      SessionService（= 重启）→ 断言该项被重新投递、执行**恰好一次**，
 *      并补发了 `session/queue-requeued` 事件；再重启一次断言不重复执行。
 *   C. 启动派发：磁盘上只有 `pending` 项 → 构造后立刻被领取并执行一次。
 *   D. 误判防护：正常 `running:true` 会话里的 `starting` 项不会被当成
 *      「在途回合」而跳过恢复。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')

/** Windows 上 `import('D:\\...')` 会报 ERR_UNSUPPORTED_ESM_URL_SCHEME，必须用 file:// URL。 */
const distUrl = (relative) => pathToFileURL(path.join(SERVER_ROOT, 'dist', relative)).href

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 每次用例一个独立数据目录，避免用例间互相污染。 */
function freshDataDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wexora-session-queue-${tag}-`))
  process.env.WEXORA_SERVER_DATA = dir
  return dir
}

function now() {
  return Date.now()
}

/** 写一个会话记录（旧格式：sessions.json 直接带 events，触发迁移路径）。 */
function writeSession(dir, { sessionId, running = false, withModel = true }) {
  const record = {
    sessionId,
    title: `恢复测试 ${sessionId}`,
    titleAuto: true,
    workspaceId: 'default',
    cwd: dir,
    messages: [],
    events: [],
    seq: 0,
    updatedAt: now(),
    createdAt: now(),
    running,
    blank: false,
    ...(withModel ? { model: { provider: 'openai', model: 'gpt-4.1' } } : {}),
  }
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ sessions: [record] }), 'utf8')
}

function writeQueue(dir, items) {
  fs.writeFileSync(path.join(dir, 'session_queue.json'), JSON.stringify({ items }), 'utf8')
}

function queueItem({ id, sessionId, status, requestId = id, content = '排队消息' }) {
  return {
    id,
    sessionId,
    requestId,
    content,
    status,
    createdAt: now(),
    updatedAt: now(),
  }
}

/** 计数 executor：每次 chatStream 记一笔，并正常收尾。 */
function countingExecutor(counter) {
  return {
    async *chatStream() {
      counter.calls += 1
      yield { type: 'text-delta', index: 0, text: 'mock 回复' }
      yield { type: 'usage', usage: { output_tokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

/** 等会话回到 idle（回合跑完）。 */
async function waitIdle(sessions, sessionId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = sessions.list().items.find((item) => item.sessionId === sessionId)
    if (record === undefined || record.running !== true) return
    await sleep(50)
  }
  throw new Error('等待回合结束超时')
}

/** 轮询直到条件成立（队列项的收尾发生在回合 finally 里，可能稍晚于 running=false）。 */
async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(25)
  }
  return false
}

// ------------------------------------------------------------------ A. 单元级
const dirA = freshDataDir('unit')
writeQueue(dirA, [
  queueItem({ id: 'q-start', sessionId: 's-a', status: 'starting', requestId: 'r-start' }),
  queueItem({ id: 'q-pend', sessionId: 's-a', status: 'pending', requestId: 'r-pend' }),
  queueItem({ id: 'q-done', sessionId: 's-a', status: 'done', requestId: 'r-done' }),
])

const { SessionQueue } = await import(distUrl('services/sessionQueue.js'))
const queueA = new SessionQueue(path.join(dirA, 'session_queue.json'))
const persistedA0 = JSON.parse(fs.readFileSync(path.join(dirA, 'session_queue.json'), 'utf8'))
const byId = (id) => queueA.list('s-a').items.find((item) => item.id === id)
const requeuedA = queueA.takeRequeued()

check('A1 starting 归一为 pending', byId('q-start')?.status === 'pending', JSON.stringify(byId('q-start')))
check('A2 pending 项不受影响', byId('q-pend')?.status === 'pending', JSON.stringify(byId('q-pend')))
check('A3 done 项不受影响（load 不丢 done 项）', persistedA0.items.some((item) => item.id === 'q-done' && item.status === 'done'), JSON.stringify(persistedA0.items.map((item) => [item.id, item.status])))
check('A4 requeued 只报 starting 项', requeuedA.length === 1 && requeuedA[0]?.id === 'q-start', JSON.stringify(requeuedA.map((item) => item.id)))
check('A5 takeRequeued 读一次即清空', queueA.takeRequeued().length === 0)
check('A6 pendingSessionIds 含该会话', queueA.pendingSessionIds().includes('s-a'), JSON.stringify(queueA.pendingSessionIds()))

// 归一化必须落盘（否则下次重启又回到 starting）。
const persistedA = persistedA0
check(
  'A7 归一化已落盘',
  persistedA.items.find((item) => item.id === 'q-start')?.status === 'pending',
  JSON.stringify(persistedA.items.map((item) => [item.id, item.status])),
)

// remove 的 allowStarting 兜底：starting 且无在途回合时允许撤回。
const dirA2 = freshDataDir('unit-remove')
writeQueue(dirA2, [queueItem({ id: 'q-stuck', sessionId: 's-b', status: 'starting', requestId: 'r-stuck' })])
const queueA2 = new SessionQueue(path.join(dirA2, 'session_queue.json'))
queueA2.takeRequeued()
// 手动把它改回 starting，模拟「在途回合里的项」。
const stuck = queueA2.list('s-b').items.find((item) => item.id === 'q-stuck')
stuck.status = 'starting'
check('A8 starting 且 allowStarting=false 不可撤回', queueA2.remove('s-b', 'q-stuck', { allowStarting: false }) === false)
check('A9 拒绝后项仍在', queueA2.list('s-b').items.some((item) => item.id === 'q-stuck'))
check('A10 starting 且 allowStarting=true 可撤回', queueA2.remove('s-b', 'q-stuck', { allowStarting: true }) === true)
check('A11 撤回后队列清空', queueA2.list('s-b').items.length === 0, JSON.stringify(queueA2.list('s-b')))

// ------------------------------------------------------------------ 动态导入 SessionService
const { SessionService } = await import(distUrl('services/sessions.js'))

// ------------------------------------------------------------------ B. 重启恢复
const dirB = freshDataDir('restart')
writeSession(dirB, { sessionId: 's-restart', running: true })
writeQueue(dirB, [queueItem({ id: 'q-restart', sessionId: 's-restart', status: 'starting', requestId: 'r-restart' })])

const counterB1 = { calls: 0 }
const serviceB1 = new SessionService(countingExecutor(counterB1), {
  skillsPrompt: () => '',
  agentPreset: () => undefined,
  tools: { run: async () => ({ content: '' }) },
  toolList: () => [],
})
await waitIdle(serviceB1, 's-restart')
const settledB = await waitFor(() => {
  const item = serviceB1.queueView('s-restart').items.find((row) => row.id === 'q-restart')
  return item === undefined || item.status === 'done'
})
const itemB = serviceB1.queueView('s-restart').items.find((row) => row.id === 'q-restart')
const historyB = serviceB1.history('s-restart')
const eventsB = (historyB.events ?? []).map((entry) => entry.event?.type ?? entry.type)
const recordB = serviceB1.list().items.find((row) => row.sessionId === 's-restart')

check('B1 重启后 starting 被重新投递并执行', settledB && counterB1.calls === 1, `calls=${counterB1.calls} settled=${settledB}`)
check('B2 执行后项收束为 done（不再卡 starting）', itemB === undefined || itemB.status === 'done', JSON.stringify(itemB))
check('B3 补发 session/queue-requeued 事件', eventsB.includes('session/queue-requeued'), JSON.stringify(eventsB))
check('B4 会话 running 同时被修复', recordB?.running === false, JSON.stringify(recordB))

// 再重启一次：同一项已经 done，绝不能重复执行。
const counterB2 = { calls: 0 }
const serviceB2 = new SessionService(countingExecutor(counterB2), {
  skillsPrompt: () => '',
  agentPreset: () => undefined,
  tools: { run: async () => ({ content: '' }) },
  toolList: () => [],
})
await sleep(200)
check('B5 二次重启不重复执行', counterB2.calls === 0, `calls=${counterB2.calls}`)
check('B6 二次重启后队列无残留项', serviceB2.queueView('s-restart').items.length === 0, JSON.stringify(serviceB2.queueView('s-restart').items))

// ------------------------------------------------------------------ C. pending 启动派发
const dirC = freshDataDir('pending')
writeSession(dirC, { sessionId: 's-pending' })
writeQueue(dirC, [queueItem({ id: 'q-pending', sessionId: 's-pending', status: 'pending', requestId: 'r-pending' })])

const counterC = { calls: 0 }
const serviceC = new SessionService(countingExecutor(counterC), {
  skillsPrompt: () => '',
  agentPreset: () => undefined,
  tools: { run: async () => ({ content: '' }) },
  toolList: () => [],
})
await waitIdle(serviceC, 's-pending')
const settledC = await waitFor(() => {
  const item = serviceC.queueView('s-pending').items.find((row) => row.id === 'q-pending')
  return item === undefined || item.status === 'done'
})
check('C1 pending 项在构造后被领取并执行一次', settledC && counterC.calls === 1, `calls=${counterC.calls} settled=${settledC}`)

// ------------------------------------------------------------------ D. 不误判正常在途项
// 语义：`starting` 的定义就是「已 claim、回合未结束」，进程没了即不可能收束，
// 因此重启后一律归一为 pending 重新投递；正常在途项由回合 finally 收束，不会
// 被 load() 看到（load 只在构造时跑一次）。
const dirD = freshDataDir('inflight')
writeSession(dirD, { sessionId: 's-inflight', running: true })
writeQueue(dirD, [queueItem({ id: 'q-inflight', sessionId: 's-inflight', status: 'starting', requestId: 'r-inflight' })])

const counterD = { calls: 0 }
const serviceD = new SessionService(countingExecutor(counterD), {
  skillsPrompt: () => '',
  agentPreset: () => undefined,
  tools: { run: async () => ({ content: '' }) },
  toolList: () => [],
})
await waitIdle(serviceD, 's-inflight')
const settledD = await waitFor(() => {
  const item = serviceD.queueView('s-inflight').items.find((row) => row.id === 'q-inflight')
  return item === undefined || item.status === 'done'
})
// 恢复后的项必须真正落地，不能只是内存里翻了一下：磁盘上不再有 starting 残留。
const persistedD = JSON.parse(fs.readFileSync(path.join(dirD, 'session_queue.json'), 'utf8'))
const rowD = persistedD.items.find((item) => item.id === 'q-inflight')
check('D1 在途 starting 项被恢复执行（不误判为在途而跳过）', settledD && counterD.calls === 1, `calls=${counterD.calls} settled=${settledD}`)
check('D2 磁盘上不再残留 starting', rowD === undefined || rowD.status !== 'starting', JSON.stringify(rowD))

// ------------------------------------------------------------------ 汇总
let failed = 0
for (const { name, ok, detail } of results) {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || detail === '' ? '' : `  ${detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)