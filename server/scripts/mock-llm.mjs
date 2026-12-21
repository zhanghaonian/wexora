/**
 * 开发用假 LLM 端点（OpenAI 兼容 + SSE 流式）。
 *
 * 用途：在没有真实 API Key 的机器上端到端验证 Wexora 的对话链
 * （session.prompt -> chatStream -> assistant/chunk -> 工具循环）。
 *
 *   node server/scripts/mock-llm.mjs [port]
 *
 * 端点：
 *   GET  /models             -> 模型清单（llm.discoverModels 用）
 *   POST /chat/completions   -> SSE 流式：两段正文 + 一次 tool_calls + finish
 */
import http from 'node:http'

const PORT = Number(process.argv[2] || 9999)

/** 一次流式响应的 SSE 帧序列。`withTool` 为真时附带一次 tool_calls。 */
function sseFrames(withTool, toolName) {
  const frames = []
  const delta = (content, extra = {}) => ({ choices: [{ index: 0, delta: { content, ...extra }, finish_reason: null }] })
  frames.push({ ...delta('你好，') })
  frames.push({ ...delta('这是来自 mock 的回复。') })
  if (withTool) {
    frames.push({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call-mock-1',
                type: 'function',
                function: { name: toolName, arguments: '{"path":"notes.txt","content":"hello"}' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })
  }
  frames.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 } })
  return frames
}

let callCount = 0

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host ?? '127.0.0.1'}`)
  if (req.method === 'GET' && url.pathname === '/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'mock-chat', name: 'Mock Chat' }, { id: 'mock-pro', name: 'Mock Pro' }] }))
    return
  }
  if (req.method === 'POST' && url.pathname === '/chat/completions') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    callCount += 1
    const frames = sseFrames(callCount === 1, process.env.MOCK_TOOL || 'skill')
    let index = 0
    const timer = setInterval(() => {
      if (index >= frames.length) {
        res.write('data: [DONE]\n\n')
        clearInterval(timer)
        res.end()
        return
      }
      res.write(`data: ${JSON.stringify(frames[index])}\n\n`)
      index += 1
    }, 60)
    req.on('close', () => clearInterval(timer))
    return
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found')
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-llm] 监听 http://127.0.0.1:${PORT}`)
})
