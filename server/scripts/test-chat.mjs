/**
 * 端到端对话链验证：建会话 -> 发 prompt -> 打印事件序列与 SSE 帧形状。
 * 用法：node server/scripts/test-chat.mjs [baseUrl]
 */
const base = process.argv[2] ?? 'http://127.0.0.1:8000'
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

function summarize(value) {
  return JSON.stringify(value, null, 0)
}

async function main() {
  // 1. 配置一个指向 mock 的 provider（settings.mutate + credentials.set）。
  const ns = 'llm-pi-ai'
  let described = await call('settings.describe', {})
  if (!described.ok) throw new Error(`settings.describe 失败：${summarize(described)}`)
  const namespace = described.value.namespaces.find((item) => item.ns === ns)
  if (namespace === undefined) throw new Error('缺少 llm-pi-ai 命名空间')

  const mutated = await call('settings.mutate', {
    ns,
    ops: [
      { op: 'set', path: ['providers', 'mock', 'baseURL'], value: 'http://127.0.0.1:9999' },
      { op: 'set', path: ['providers', 'mock', 'api'], value: 'openai-completions' },
      { op: 'set', path: ['providers', 'mock', 'apiKeyEnv'], value: 'MOCK_API_KEY' },
    ],
    expectedRevision: namespace.revision,
  })
  console.log('settings.mutate:', mutated.ok ? 'ok' : summarize(mutated))

  const credential = await call('credentials.set', { ref: 'MOCK_API_KEY', value: 'mock-key' })
  console.log('credentials.set:', credential.ok ? 'ok' : summarize(credential))

  // 2. 模型清单发现（设置页「获取可用模型」）。
  const discovered = await call('llm.discoverModels', { settingsNs: ns, provider: 'mock', baseURL: 'http://127.0.0.1:9999' })
  console.log('llm.discoverModels:', discovered.ok ? summarize(discovered.value) : summarize(discovered))

  // 3. 建会话并发起对话。
  const created = await call('session.create', {})
  console.log('session.create:', summarize(created))
  const sessionId = created.value.sessionId

  const selected = await call('session.selectModel', { sessionId, provider: 'mock', model: 'mock-chat' })
  console.log('session.selectModel:', selected.ok ? 'ok' : summarize(selected))

  // 4. 订阅 mux 流，收集本轮帧。
  const frames = []
  const controller = new AbortController()
  const stream = await fetch(`${base}/api/events.mux`, { signal: controller.signal })
  const reader = stream.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const pump = (async () => {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const chunk = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = chunk.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('')
        if (data === '') continue
        frames.push(JSON.parse(data))
      }
    }
  })()

  const prompted = await call('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: '你好' }],
    clientTimeZone: 'Asia/Shanghai',
  })
  console.log('session.prompt:', prompted.ok ? summarize(prompted.value) : summarize(prompted))

  await new Promise((resolve) => setTimeout(resolve, 400))
  controller.abort()
  await pump.catch(() => undefined)

  console.log('\n--- mux 帧 ---')
  for (const frame of frames) {
    const payload = frame.payload
    if (payload?.type !== 'session/event') {
      console.log(payload?.type, summarize(payload))
      continue
    }
    const event = payload.event
    const data = event.data
    let detail = ''
    if (event.type === 'assistant/chunk') detail = `chunk.type=${data.chunk?.type}`
    else if (event.type === 'assistant/message') detail = `blocks=${summarize(data.message?.content?.map((b) => b.type))}`
    else if (event.type === 'user/message') detail = `role=${data.role} source=${summarize(data.source)} surfaceOp=${event.surfaceOp}`
    else if (event.type === 'tool/call') detail = `name=${data.name}`
    else if (event.type === 'tool/result') detail = `callId=${data.message?.source?.callId} surfaceOp=${event.surfaceOp}`
    else detail = summarize(data)
    console.log(`${event.seq}\t${event.type}\tsurfaceOp=${event.surfaceOp ?? '-'}\t${detail}`)
  }

  const history = await call('session.history', { sessionId })
  console.log('\nhistory 事件数：', history.ok ? history.value.events.length : summarize(history))
  const list = await call('session.list', {})
  console.log('session.list:', list.ok ? summarize(list.value) : summarize(list))
}

void main()
