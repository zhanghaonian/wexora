/**
 * 最小 stdio MCP 服务器，用于验证 Wexora 后端的 MCP 客户端。
 *
 * 支持：initialize / notifications/initialized / tools/list / tools/call。
 * 暴露两个工具：echo（回显）、add（两数相加）。
 *
 * 用法：node server/scripts/mock-mcp-server.mjs
 */
import readline from 'node:readline'

const tools = [
  {
    name: 'echo',
    description: '回显输入的文本',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'add',
    description: '两数相加',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
  },
]

const rl = readline.createInterface({ input: process.stdin })

rl.on('line', (line) => {
  const text = line.trim()
  if (text.length === 0) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return
  }
  if (message.method === 'initialize') {
    reply(message.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'mock-mcp', version: '1.0.0' },
    })
    // 服务端 -> 客户端请求（P6-03）：客户端应回 roots/list。
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9001, method: 'roots/list', params: {} })}\n`)
    return
  }
  if (message.method === 'notifications/initialized') return
  if (message.method === 'resources/list') {
    reply(message.id, { resources: [{ uri: 'mock://greeting', name: 'greeting', mimeType: 'text/plain' }] })
    return
  }
  if (message.method === 'resources/read') {
    reply(message.id, { contents: [{ uri: String(message.params?.uri ?? 'mock://greeting'), text: 'hello from mock' }] })
    return
  }
  if (message.method === 'prompts/list') {
    reply(message.id, { prompts: [{ name: 'greet', description: 'Say hello' }] })
    return
  }
  if (message.method === 'prompts/get') {
    reply(message.id, { messages: [{ role: 'user', content: { type: 'text', text: 'Hello from prompt' } }] })
    return
  }
  if (message.method === 'tools/list') {
    reply(message.id, { tools })
    return
  }
  if (message.method === 'tools/call') {
    const name = String(message.params?.name ?? '')
    const args = message.params?.arguments ?? {}
    if (name === 'echo') {
      reply(message.id, { content: [{ type: 'text', text: String(args.text ?? '') }] })
      return
    }
    if (name === 'add') {
      const sum = Number(args.a ?? 0) + Number(args.b ?? 0)
      reply(message.id, { content: [{ type: 'text', text: String(sum) }] })
      return
    }
    reply(message.id, { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true })
    return
  }
  if (message.id !== undefined) {
    reply(message.id, { code: -32601, message: `未知方法：${String(message.method)}` })
  }
})

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

process.stderr.write('mock-mcp 已启动\n')
