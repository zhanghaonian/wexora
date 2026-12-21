/**
 * WebSocket 下行验证：连上 mux / host，发一次 prompt，确认能收到帧。
 * 用法：node server/scripts/test-ws.mjs [baseUrl]
 */
import WebSocket from 'ws'

const httpBase = process.argv[2] ?? 'http://127.0.0.1:8000'
const wsBase = httpBase.replace(/^http/, 'ws')
let seq = 0

async function call(method, payload) {
  seq += 1
  const response = await fetch(`${httpBase}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
  })
  return (await response.json()).result
}

function open(path, label, bag) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${wsBase}${path}`)
    socket.on('open', () => {
      console.log(`${label}: open`)
      resolve(socket)
    })
    socket.on('message', (data) => {
      bag.push(JSON.parse(String(data)))
    })
    socket.on('error', (error) => reject(error))
    socket.on('close', (code, reason) => console.log(`${label}: close ${code} ${reason}`))
  })
}

const mux = []
const host = []
await open('/api/events.mux', 'mux', mux)
await open('/api/events.host', 'host', host)

const created = await call('session.create', {})
const sessionId = created.value.sessionId
console.log('session:', sessionId)
await call('session.selectModel', { sessionId, provider: 'mock', model: 'mock-chat' })
await call('session.prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text: '你好' }] })

await new Promise((resolve) => setTimeout(resolve, 1500))
console.log('mux 帧数:', mux.length, ' host 帧数:', host.length)
const types = {}
for (const frame of mux) types[frame.payload?.type ?? '?'] = (types[frame.payload?.type ?? '?'] ?? 0) + 1
console.log('mux 帧类型:', JSON.stringify(types))
const hostTypes = {}
for (const frame of host) hostTypes[frame.payload?.type ?? '?'] = (hostTypes[frame.payload?.type ?? '?'] ?? 0) + 1
console.log('host 帧类型:', JSON.stringify(hostTypes))
const sample = mux.find((frame) => frame.payload?.type === 'session/event')
console.log('样例帧:', JSON.stringify(sample).slice(0, 200))
process.exit(0)
