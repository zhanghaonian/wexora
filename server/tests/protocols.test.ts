import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatStream, type ChatRequest, type LlmChunk } from '../src/llm/executor.js'

/** 构造一个 SSE 流式响应。 */
function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function request(api: string): ChatRequest {
  return {
    provider: 'test',
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    route: { api, baseURL: 'https://example.test', apiKey: 'k' },
    tools: [{ name: 'read_file', description: 'read a file', inputSchema: { type: 'object' } }],
  }
}

async function collect(api: string): Promise<LlmChunk[]> {
  const chunks: LlmChunk[] = []
  for await (const chunk of chatStream(request(api))) chunks.push(chunk)
  return chunks
}

function textOf(chunks: readonly LlmChunk[]): string {
  return chunks
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => (chunk as { text?: string }).text ?? '')
    .join('')
}

function toolCallsOf(chunks: readonly LlmChunk[]): Array<{ name?: string; arguments?: string }> {
  return chunks
    .filter((chunk) => chunk.type === 'tool-call-delta')
    .map((chunk) => {
      const record = chunk as unknown as { name?: string; argumentsDelta?: string; arguments?: string }
      return { name: record.name, arguments: record.argumentsDelta ?? record.arguments }
    })
}

function usageOf(chunks: readonly LlmChunk[]): Record<string, unknown> | undefined {
  return chunks.find((chunk) => chunk.type === 'usage')?.usage as Record<string, unknown> | undefined
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('P1-6 Gemini generateContent', () => {
  it('文本 + 工具调用 + usage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"a.txt"}}}]}}]}\n\n',
          'data: {"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5}}\n\n',
        ]),
      ),
    )
    const chunks = await collect('gemini-generateContent')
    expect(textOf(chunks)).toContain('你好')
    expect(toolCallsOf(chunks).some((call) => call.name === 'read_file')).toBe(true)
    expect(usageOf(chunks)).toBeDefined()
  })
})

describe('P1-6 Azure OpenAI', () => {
  it('文本 + 工具调用 + usage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}]}}]}\n\n',
          'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
          'data: [DONE]\n\n',
        ]),
      ),
    )
    const chunks = await collect('azure-openai')
    expect(textOf(chunks)).toContain('你好')
    expect(toolCallsOf(chunks).some((call) => call.name === 'read_file')).toBe(true)
    expect(usageOf(chunks)).toBeDefined()
  })
})

describe('P1-6 Bedrock Converse', () => {
  it('文本 + 工具调用 + usage', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKID')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'SECRET')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          'data: {"contentBlockDelta":{"delta":{"text":"你好"}}}\n\n',
          'data: {"contentBlockDelta":{"delta":{"toolUse":{"toolUseId":"c1","name":"read_file","input":{"path":"a.txt"}}}}}\n\n',
          'data: {"metadata":{"usage":{"inputTokens":10,"outputTokens":5}}}\n\n',
        ]),
      ),
    )
    const chunks = await collect('bedrock-converse')
    expect(textOf(chunks)).toContain('你好')
    expect(toolCallsOf(chunks).some((call) => call.name === 'read_file')).toBe(true)
    expect(usageOf(chunks)).toBeDefined()
  })

  it('缺少 AWS 凭据时返回可读错误', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', '')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', '')
    const chunks = await collect('bedrock-converse')
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    expect(finish).toBeDefined()
    expect((finish as { reason?: { code?: string } }).reason?.code).toBe('AWS_CREDENTIALS_MISSING')
  })
})