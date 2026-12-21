/**
 * 设置 / 凭据变更的失效通知（客户端镜像就靠它保持新鲜）。
 *
 * 客户端的 settings 镜像是远程浏览器模式（`persistence:'memory'`）：
 * `ensure()` 不重读，只靠写回执（`acceptView`）+ `settings/document-updated`
 * 失效帧。模型页写的是 `connection.api.settings.mutate`（不过 settingsScope），
 * 少了这一帧，设置页 / 模型页会停在旧文档上 —— 添加完提供方不立刻出现。
 *
 * 用法：node server/scripts/verify-invalidation.mjs [baseUrl]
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
const socket = new WebSocket(`${wsBase}/api/events.host`)
await new Promise((resolve, reject) => {
  socket.on('open', resolve)
  socket.on('error', reject)
})
socket.on('message', (data) => frames.push(JSON.parse(String(data)).payload))

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = frames.find(predicate)
    if (found !== undefined) return found
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return undefined
}

const remoteEvent = (name) => (frame) =>
  frame?.type === 'host/remote-event' && frame.event === name

let failures = 0
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : '  — ' + detail}`)
  if (!ok) failures += 1
}

// 设置写入 → settings/document-updated
const described = await call('settings.describe', {})
const ns = described.value.namespaces.find((row) => row.ns === 'agent-default-model')
await call('settings.mutate', {
  ns: 'agent-default-model',
  ops: [{ op: 'set', path: ['model'], value: 'deepseek-chat' }],
  expectedRevision: ns.revision,
})
const settingsFrame = await waitFor(remoteEvent('settings/document-updated'))
check('settings.mutate → host/remote-event settings/document-updated', settingsFrame !== undefined, JSON.stringify(frames.slice(-3)))

// 凭据写入 → credentials/reference-updated
await call('credentials.set', { ref: 'INVALIDATION_CHECK_KEY', value: 'x' })
const credFrame = await waitFor(remoteEvent('credentials/reference-updated'))
check('credentials.set → host/remote-event credentials/reference-updated', credFrame !== undefined, JSON.stringify(frames.slice(-3)))
await call('credentials.unset', { ref: 'INVALIDATION_CHECK_KEY' })

socket.close()
console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} 失效通知 ${failures === 0 ? '2/2' : `失败 ${failures}`}`)
process.exitCode = failures === 0 ? 0 : 1
