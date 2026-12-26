/**
 * 工具审批链端到端：会话工具循环撞到「需审批」工具 → 发 approval/requested 帧
 * → 走 /api/respond 回执 → 放行并执行工具。
 *
 * 需要假端点：MOCK_TOOL=write_file node server/scripts/mock-llm.mjs 9999
 * 用法：node server/scripts/verify-approval.mjs [baseUrl]
 */
import WebSocket from 'ws'

const base = process.argv[2] ?? 'http://127.0.0.1:8000'
const wsBase = base.replace(/^http/, 'ws')
let seq = 0

async function call(method, payload) {
  seq += 1
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
  })
  return (await response.json()).result
}

const frames = []
const socket = new WebSocket(`${wsBase}/api/events.mux`)
await new Promise((resolve, reject) => {
  socket.on('open', resolve)
  socket.on('error', reject)
})
socket.on('message', (data) => {
  const full = JSON.parse(String(data))
  // 帧外壳是 ServerRequest：rpcId 在信封上，payload 才是 MuxFrame。
  frames.push({ rpcId: full.rpcId, payload: full.payload })
})

// 登记一个指向假端点的提供方。
const described = await call('settings.describe', {})
const ns = described.value.namespaces.find((row) => row.ns === 'llm-pi-ai')
await call('settings.mutate', {
  ns: 'llm-pi-ai',
  ops: [
    { op: 'set', path: ['providers', 'mock', 'baseURL'], value: process.env.WEXORA_MOCK_LLM_URL ?? 'http://127.0.0.1:9999' },
    { op: 'set', path: ['providers', 'mock', 'api'], value: 'openai-completions' },
    { op: 'set', path: ['providers', 'mock', 'apiKeyEnv'], value: 'MOCK_API_KEY' },
  ],
  expectedRevision: ns.revision,
})
await call('credentials.set', { ref: 'MOCK_API_KEY', value: 'mock-key' })

const created = await call('session.create', {})
const sessionId = created.value.sessionId
await call('session.selectModel', { sessionId, provider: 'mock', model: 'mock-chat' })
console.log('session:', sessionId)

const prompt = await call('session.prompt', {
  sessionId,
  mode: 'queue',
  content: [{ type: 'text', text: '写个文件' }],
})
console.log('prompt:', JSON.stringify(prompt.value))

// 等 approval/requested 帧（工具闸门在会话进程里发起）。
const deadline = Date.now() + 20_000
let requested
while (Date.now() < deadline) {
  requested = frames.find((frame) => frame.payload?.type === 'approval/requested')
  if (requested !== undefined) break
  await new Promise((resolve) => setTimeout(resolve, 200))
}
console.log('requested 帧:', JSON.stringify(requested.payload))
if (requested === undefined) throw new Error('没有收到 approval/requested 帧')

const respond = await fetch(`${base}/api/respond`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    type: 'client-response',
    rpcId: requested.rpcId,
    result: { ok: true, value: { sessionId, approvalId: requested.payload.approvalId, outcome: 'allowed-once' } },
  }),
})
console.log('respond:', JSON.stringify(await respond.json()))

await new Promise((resolve) => setTimeout(resolve, 2500))
const resolved = frames.find((frame) => frame.payload?.type === 'approval/resolved')
const toolResult = frames.find((frame) => frame.payload?.type === 'session/event' && frame.payload.event?.type === 'tool/result')
console.log('resolved 帧:', JSON.stringify(resolved))
console.log('tool/result:', JSON.stringify({
  name: toolResult?.event?.data?.name,
  isError: toolResult?.payload?.event?.data?.message?.content?.[0]?.isError,
  text: toolResult?.payload?.event?.data?.message?.content?.[0]?.content?.[0]?.text,
}))

const history = await call('session.history', { sessionId })
const types = history.value.events.map((row) => row.event.type)
console.log('事件序列:', JSON.stringify(types))
const audited = types.includes('approval/asked') && types.includes('approval/decided')

socket.close()
if (resolved === undefined) throw new Error('没有收到 approval/resolved 帧')
if (toolResult === undefined) throw new Error('审批通过后工具没有执行')
if (!audited) throw new Error('会话日志缺 approval/asked 或 approval/decided')
console.log('\nPASS 工具审批链：闸门拦下 → requested 帧 → /api/respond → 放行执行 → resolved + 审计')
process.exit(0)
