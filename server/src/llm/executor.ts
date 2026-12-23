/**
 * LLM 执行器：把统一聊天请求分发到各协议端点。
 *
 * 覆盖：
 *   - openai-completions：POST {baseURL}/chat/completions
 *   - openai-responses：POST {baseURL}/responses
 *   - anthropic-messages：POST {baseURL}/messages
 *   - ollama：POST {origin}/api/chat
 *
 * 两条路径：
 *   - `chatStream`：流式，产出框架 BlockAssembler 的 chunk 形状（block-start /
 *     text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish），
 *     会话层据此发 `assistant/chunk`，前端边收边渲染；
 *   - `chat`：一次性，给工作流等不需要流式的调用点（内部仍走流式后聚合）。
 *
 * 参照 alpha 的 `llm/openai_compat.py`：内联 `<think>` 拆分、工具参数跨片累积、
 * 被 max_tokens 截断的参数 JSON 尽力救回、瞬态错误重试。
 */
import crypto from 'node:crypto'
import { chatBaseURL } from './protocols.js'
import type { ToolCall } from '../services/sessions.js'

/**
 * 一轮对话里的一条消息。除普通 `{role, content}` 外，工具循环还会带：
 *   - assistant 轮：`tool_calls`（OpenAI function-call 形状，arguments 为 JSON 字符串）
 *   - tool 结果轮：`tool_call_id`（关联到对应的 tool_call）
 */
export type LlmMessage = {
  role: string
  content: string
  /** 多模态图片（P7-01）：base64 + mimeType。 */
  images?: Array<{ data: string; mimeType: string }>
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
  /**
   * P1-3：上一轮的推理内容。回灌后模型不会重复推导同一结论。
   * Anthropic 侧需要 `reasoningSignature` 一起回传（thinking 块必须带签名）。
   */
  reasoning?: string
  reasoningSignature?: string
}

export interface ChatRequest {
  provider: string
  model: string
  /**
   * 一轮对话上下文。除 `{role, content}` 外，工具循环还会带 OpenAI 形状的
   * `tool_calls`（assistant 轮）与 `tool_call_id`（tool 结果轮）。
   */
  messages: LlmMessage[]
  signal?: AbortSignal
  /** 已解析的路由信息（由 LlmService 提供）。 */
  route: { api: string; baseURL: string; apiKey?: string }
  /** 本轮可用工具（agent 工具循环注入）。 */
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  /** 推理强度（上游支持时透传）。 */
  reasoningEffort?: string
  /**
   * P1-4：推理预算（token）。
   *   - Anthropic：`thinking: { type: 'enabled', budget_tokens }`；
   *   - OpenAI 兼容：换算成 `reasoning_effort`（未显式指定时）；
   *   - Responses：`reasoning: { effort }`。
   * 0 / 未设置 = 不启用扩展思考。
   */
  thinkingBudget?: number
  /** JSON 输出模式（OpenAI 兼容协议加 response_format=json_object）。 */
  jsonMode?: boolean
  /** Anthropic prompt caching：system 块带 cache_control=ephemeral。 */
  cacheControl?: boolean
  /**
   * P1-5：缓存键。Responses 协议用作 `prompt_cache_key`（同一会话复用
   * 前缀缓存）；OpenAI 兼容协议的前缀缓存是自动的，不需要显式传。
   */
  cacheKey?: string
}

export interface ChatReply {
  text: string
  reasoning?: string
  toolCalls?: ToolCall[]
  usage?: Record<string, unknown>
  finishReason?: string
}

/** 框架的 content block（tool-call 的 arguments 是原始 JSON 字符串）。 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; signature?: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

/** 框架 BlockAssembler 的输入 chunk（与会话事件 `assistant/chunk` 同形）。 */
export type LlmChunk =
  | { type: 'block-start'; index: number; blockType: ContentBlock['type'] }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: ContentBlock }
  | { type: 'usage'; usage: Record<string, unknown> }
  /**
   * P1-11：实际服务本次请求的模型。回退链切到备用模型时，会话层需要知道
   * 「这条回答到底是谁生成的」，否则用户会拿主模型的质量预期去判断备用
   * 模型的输出。
   */
  | {
      type: 'model'
      provider: string
      model: string
      /** 回退来源（`provider/model`）；非回退时为空。 */
      fallbackFrom?: string
      /** 回退原因（上游错误 / 超时）。 */
      reason?: string
    }
  | { type: 'finish'; reason: { kind: 'stop' | 'max-tokens' | 'error' | 'aborted'; code?: string; message?: string } }

const DEFAULT_TIMEOUT_MS = 180_000
/** Anthropic 默认输出上限；开启扩展思考时会抬到 budget + 1024。 */
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096
/** P1-4：推理预算 → OpenAI `reasoning_effort` 的换算阈值。 */
function effortFromBudget(budget: number): 'low' | 'medium' | 'high' {
  if (budget < 2_000) return 'low'
  if (budget < 6_000) return 'medium'
  return 'high'
}
/** 瞬态状态码：重试有意义。 */
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504])
const RETRY_ATTEMPTS = 2

/**
 * 合并「调用方取消」与「硬超时」两路信号。
 *
 * 会话主循环总会传自己的 AbortSignal（用户点停止 / 断连），旧写法
 * `request.signal ?? AbortSignal.timeout(...)` 会让 180s 超时永远不生效；
 * 模型卡住时整个回合悬挂。Node 20.3+ 用原生 `AbortSignal.any`，老版本
 * 手动把两路 abort 转发到同一个控制器。
 */
function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
  if (signal === undefined) return timeout
  const nativeAny = (AbortSignal as typeof AbortSignal & {
    any?: (signals: AbortSignal[]) => AbortSignal
  }).any
  if (typeof nativeAny === 'function') return nativeAny([signal, timeout])
  const combined = new AbortController()
  const forward = () => combined.abort()
  signal.addEventListener('abort', forward, { once: true })
  timeout.addEventListener('abort', forward, { once: true })
  if (signal.aborted || timeout.aborted) forward()
  return combined.signal
}

// ------------------------------------------------------------------ 入口

/** 流式调用：逐个产出 chunk。 */
export async function* chatStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  const known = [
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
    'ollama',
    // P1-6：Gemini / Azure / Bedrock。
    'gemini-generateContent',
    'azure-openai',
    'bedrock-converse',
  ]
  if (!known.includes(request.route.api)) throw new Error(`unsupported LLM protocol "${request.route.api}"`)
  try {
    switch (request.route.api) {
      case 'openai-completions':
        yield* openAICompletionsStream(request)
        return
      case 'openai-responses':
        yield* openAIResponsesStream(request)
        return
      case 'anthropic-messages':
        yield* anthropicMessagesStream(request)
        return
      case 'ollama':
        yield* ollamaStream(request)
        return
      case 'gemini-generateContent':
        yield* geminiStream(request)
        return
      case 'azure-openai':
        yield* azureOpenAIStream(request)
        return
      case 'bedrock-converse':
        yield* bedrockStream(request)
        return
    }
  } catch (error) {
    // 流中途 reader.read() 抛错时，此前 chunk 已发给前端且无法回滚；
    // 转成 error finish 让会话层能落一条可观测的 turn/end，而不是裸异常。
    const message = error instanceof Error ? error.message : String(error)
    if (request.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', message } }
    } else {
      yield { type: 'finish', reason: { kind: 'error', code: 'stream-error', message } }
    }
  }
}

/** 一次性调用：聚合流式结果（工作流等用）。 */
export async function chat(request: ChatRequest): Promise<ChatReply> {
  const byIndex = new Map<number, ContentBlock>()
  let usage: Record<string, unknown> | undefined
  let finishKind: 'stop' | 'max-tokens' | 'error' | 'aborted' = 'stop'
  for await (const chunk of chatStream(request)) {
    switch (chunk.type) {
      case 'block-start':
        break
      case 'text-delta':
      case 'reasoning-delta': {
        const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning'
        const existing = byIndex.get(chunk.index)
        if (existing === undefined || existing.type !== kind) {
          byIndex.set(chunk.index, { type: kind, text: chunk.text })
        } else {
          existing.text += chunk.text
        }
        break
      }
      case 'tool-call-delta': {
        const existing = byIndex.get(chunk.index)
        if (existing === undefined || existing.type !== 'tool-call') {
          byIndex.set(chunk.index, {
            type: 'tool-call',
            id: chunk.id ?? '',
            name: chunk.name ?? '',
            arguments: chunk.argumentsDelta,
          })
        } else {
          if (chunk.id !== undefined) existing.id = chunk.id
          if (chunk.name !== undefined) existing.name = chunk.name
          existing.arguments += chunk.argumentsDelta
        }
        break
      }
      case 'block-end': {
        byIndex.set(chunk.index, chunk.block)
        break
      }
      case 'usage':
        usage = chunk.usage
        break
      case 'finish':
        finishKind = chunk.reason.kind
        break
    }
  }
  const blocks = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block)
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
  const reasoning = blocks
    .filter((block) => block.type === 'reasoning')
    .map((block) => (block.type === 'reasoning' ? block.text : ''))
    .join('')
  const toolCalls = blocks
    .filter((block) => block.type === 'tool-call')
    .map((block): ToolCall | undefined => {
      if (block.type !== 'tool-call') return undefined
      return {
        id: block.id || `call-${Math.random().toString(36).slice(2, 10)}`,
        name: block.name,
        arguments: parseArguments(block.arguments),
      }
    })
    .filter((call): call is ToolCall => call !== undefined)
  return {
    text,
    ...(reasoning.length > 0 ? { reasoning } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(usage === undefined ? {} : { usage }),
    finishReason: finishKind,
  }
}

// ------------------------------------------------------------------ OpenAI 兼容

async function* openAICompletionsStream(
  request: ChatRequest,
  transport?: { url: string; headers: Record<string, string> },
): AsyncGenerator<LlmChunk> {
  const { baseURL, apiKey } = request.route
  const url = transport?.url ?? `${chatBaseURL('openai-completions', baseURL)}/chat/completions`
  const payload = {
    model: request.model,
    // 多模态（P7-01）：带图片的用户消息转成 OpenAI content 数组。
    // P1-3：assistant 轮的推理内容以 `reasoning_content` 回灌（DeepSeek /
    // Moonshot 等兼容协议支持），避免模型重复推导同一结论。
    messages: request.messages.map((message) => {
      const base: Record<string, unknown> = { ...message }
      delete base.reasoning
      delete base.reasoningSignature
      if (message.reasoning !== undefined && message.reasoning.length > 0) {
        base.reasoning_content = message.reasoning
      }
      if (message.images === undefined || message.images.length === 0) return base
      return {
        ...base,
        content: [
          { type: 'text', text: message.content },
          ...message.images.map((image) => ({
            type: 'image_url',
            image_url: { url: `data:${image.mimeType};base64,${image.data}` },
          })),
        ],
      }
    }),
    stream: true,
    // 上游默认不在流式里回 usage；显式要，否则 token 统计全为 0。
    stream_options: { include_usage: true },
    ...(request.reasoningEffort === undefined
      ? request.thinkingBudget !== undefined && request.thinkingBudget > 0
        ? { reasoning_effort: effortFromBudget(request.thinkingBudget) }
        : {}
      : { reasoning_effort: request.reasoningEffort }),
    ...(request.jsonMode === true ? { response_format: { type: 'json_object' } } : {}),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          })),
          tool_choice: 'auto',
        }),
  }
  const headers: Record<string, string> =
    transport?.headers ?? {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(apiKey === undefined || apiKey.length === 0 ? {} : { authorization: `Bearer ${apiKey}` }),
    }
  const outcome = await runWithRetry(request, url, headers, payload)
  if (!outcome.ok) {
    yield { type: 'finish', reason: { kind: 'error', code: outcome.code, message: outcome.message } }
    return
  }
  const reader = outcome.body.getReader()
  const decoder = new TextDecoder()
  const assembler = new StreamAssembler()
  const splitter = new InlineThinkSplitter()
  let buffer = ''
  let usage: Record<string, unknown> | undefined
  let finishReason = 'stop'
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        // 部分网关的最后一个事件没有结尾空行：补一个空行让本轮切分处理掉，
        // 否则尾包（常含 usage / finish）会被静默丢弃。
        if (buffer.trim().length === 0) break
        buffer += '\n\n'
      } else {
        buffer += decoder.decode(value, { stream: true })
      }
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary).trim()
        buffer = buffer.slice(boundary + 2)
        if (frame.length === 0) continue
        for (const raw of frame.split('\n')) {
          const text = raw.replace(/^data:\s*/i, '').trim()
          if (text.length === 0 || text === '[DONE]') continue
          let payload: Record<string, unknown>
          try {
            payload = JSON.parse(text) as Record<string, unknown>
          } catch {
            continue
          }
          if (payload.usage !== undefined && typeof payload.usage === 'object') {
            usage = payload.usage as Record<string, unknown>
          }
          for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
            if (typeof choice !== 'object' || choice === null) continue
            const record = choice as Record<string, unknown>
            if (typeof record.finish_reason === 'string' && record.finish_reason.length > 0) {
              finishReason = record.finish_reason
            }
            const delta = (record.delta ?? {}) as Record<string, unknown>
            const rawText = typeof delta.content === 'string' ? delta.content : ''
            if (rawText.length > 0) {
              const split = splitter.feed(rawText)
              if (split.text.length > 0) assembler.text(split.text)
              if (split.thinking.length > 0) assembler.reasoning(split.thinking)
            }
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              assembler.reasoning(delta.reasoning_content)
            }
            for (const rawCall of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
              if (typeof rawCall !== 'object' || rawCall === null) continue
              const call = rawCall as Record<string, unknown>
              const index = typeof call.index === 'number' ? call.index : 0
              const fn = (call.function ?? {}) as Record<string, unknown>
              // 上游 tool_calls.index 是上游块位，必须映射成本地块位后再交给组装器；
              // 否则参数 delta（走映射）与这里的块位会错位。
              assembler.toolCallDeltaUpstream(
                index,
                typeof call.id === 'string' && call.id.length > 0 ? call.id : undefined,
                typeof fn.name === 'string' && fn.name.length > 0 ? fn.name : undefined,
                typeof fn.arguments === 'string' ? fn.arguments : '',
              )
            }
          }
          for (const chunk of assembler.drain()) yield chunk
        }
      }
      if (request.signal?.aborted) break
    }
    const tail = splitter.flush()
    if (tail.text.length > 0) assembler.text(tail.text)
    if (tail.thinking.length > 0) assembler.reasoning(tail.thinking)
    assembler.closeAll()
    for (const chunk of assembler.drain()) yield chunk
  } finally {
    reader.releaseLock()
  }
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: finishReason === 'length' ? 'max-tokens' : 'stop' } }
}

// ------------------------------------------------------------------ OpenAI Responses

async function* openAIResponsesStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  const { baseURL, apiKey } = request.route
  const url = `${chatBaseURL('openai-responses', baseURL)}/responses`
  const payload = {
    model: request.model,
    input: toResponsesInput(request.messages),
    stream: true,
    // P1-5：同一会话复用前缀缓存（Responses 协议）。
    ...(request.cacheKey === undefined || request.cacheKey.length === 0 ? {} : { prompt_cache_key: request.cacheKey }),
    // P1-4：Responses 用 `reasoning.effort`；显式 reasoningEffort 优先。
    ...(request.reasoningEffort === undefined
      ? request.thinkingBudget !== undefined && request.thinkingBudget > 0
        ? { reasoning: { effort: effortFromBudget(request.thinkingBudget) } }
        : {}
      : { reasoning: { effort: request.reasoningEffort } }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          })),
        }),
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(apiKey === undefined || apiKey.length === 0 ? {} : { authorization: `Bearer ${apiKey}` }),
  }
  const outcome = await runWithRetry(request, url, headers, payload)
  if (!outcome.ok) {
    yield { type: 'finish', reason: { kind: 'error', code: outcome.code, message: outcome.message } }
    return
  }
  const reader = outcome.body.getReader()
  const decoder = new TextDecoder()
  const assembler = new StreamAssembler()
  let buffer = ''
  let finishReason: 'stop' | 'max-tokens' = 'stop'
  let streamError: string | undefined
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        if (buffer.trim().length === 0) break
        buffer += '\n\n'
      } else {
        buffer += decoder.decode(value, { stream: true })
      }
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary).trim()
        buffer = buffer.slice(boundary + 2)
        if (frame.length === 0) continue
        const text = frame.replace(/^event:.*\n?/, '').replace(/^data:\s*/i, '').trim()
        if (text.length === 0) continue
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(text) as Record<string, unknown>
        } catch {
          continue
        }
        const type = typeof payload.type === 'string' ? payload.type : ''
        if (type === 'response.output_text.delta') {
          assembler.text(typeof payload.delta === 'string' ? payload.delta : '')
        } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.refusal.delta') {
          assembler.reasoning(typeof payload.delta === 'string' ? payload.delta : '')
        } else if (type === 'response.output_item.done') {
          const item = (payload.item ?? {}) as Record<string, unknown>
          if (item.type === 'function_call') {
            const index = assembler.nextToolIndex()
            assembler.toolCallDelta(
              index,
              typeof item.call_id === 'string' ? item.call_id : undefined,
              typeof item.name === 'string' ? item.name : undefined,
              typeof item.arguments === 'string' ? item.arguments : '',
            )
            assembler.close(index)
          }
        } else if (type === 'response.completed' || type === 'response.incomplete') {
          const response = (payload.response ?? {}) as Record<string, unknown>
          const details = (response.incomplete_details ?? {}) as Record<string, unknown>
          if (response.status === 'incomplete' && details.reason === 'max_output_tokens') {
            finishReason = 'max-tokens'
          }
        } else if (type === 'response.failed' || type === 'response.error') {
          const response = (payload.response ?? {}) as Record<string, unknown>
          const error = (payload.error ?? response.error ?? {}) as Record<string, unknown>
          streamError = typeof error.message === 'string' ? error.message : 'response failed'
        }
        for (const chunk of assembler.drain()) yield chunk
      }
      if (request.signal?.aborted) break
    }
    assembler.closeAll()
    for (const chunk of assembler.drain()) yield chunk
  } finally {
    reader.releaseLock()
  }
  if (streamError !== undefined) {
    yield { type: 'finish', reason: { kind: 'error', code: 'upstream', message: streamError } }
    return
  }
  yield { type: 'finish', reason: { kind: finishReason } }
}

// ------------------------------------------------------------------ Anthropic

async function* anthropicMessagesStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  const { baseURL, apiKey } = request.route
  const url = `${chatBaseURL('anthropic-messages', baseURL)}/messages`
  const { system, messages } = toAnthropicMessages(request.messages, request.cacheControl === true)
  // P1-4：扩展思考。开启后 `max_tokens` 必须大于 `budget_tokens`，否则上游 400。
  const budget =
    typeof request.thinkingBudget === 'number' && request.thinkingBudget > 0
      ? Math.floor(request.thinkingBudget)
      : undefined
  const maxTokens = budget === undefined ? DEFAULT_ANTHROPIC_MAX_TOKENS : Math.max(DEFAULT_ANTHROPIC_MAX_TOKENS, budget + 1024)
  const payload = {
    model: request.model,
    max_tokens: maxTokens,
    ...(system.length > 0 ? { system } : {}),
    messages,
    stream: true,
    ...(budget === undefined ? {} : { thinking: { type: 'enabled', budget_tokens: budget } }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema,
          })),
        }),
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'anthropic-version': '2023-06-01',
    ...(apiKey === undefined || apiKey.length === 0 ? {} : { 'x-api-key': apiKey }),
  }
  const outcome = await runWithRetry(request, url, headers, payload)
  if (!outcome.ok) {
    yield { type: 'finish', reason: { kind: 'error', code: outcome.code, message: outcome.message } }
    return
  }
  const reader = outcome.body.getReader()
  const decoder = new TextDecoder()
  const assembler = new StreamAssembler()
  let buffer = ''
  let finishReason = 'stop'
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        if (buffer.trim().length === 0) break
        buffer += '\n\n'
      } else {
        buffer += decoder.decode(value, { stream: true })
      }
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary).trim()
        buffer = buffer.slice(boundary + 2)
        if (frame.length === 0) continue
        const text = frame.replace(/^event:.*\n?/, '').replace(/^data:\s*/i, '').trim()
        if (text.length === 0) continue
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(text) as Record<string, unknown>
        } catch {
          continue
        }
        const type = typeof payload.type === 'string' ? payload.type : ''
        const index = typeof payload.index === 'number' ? payload.index : 0
        if (type === 'content_block_start') {
          const block = (payload.content_block ?? {}) as Record<string, unknown>
          if (block.type === 'tool_use') {
            // Anthropic 的 index 是上游 content block 下标。所有块位（文本 /
            // 推理 / 工具）都经同一个映射，参数 delta 与 block-end 才会落到
            // 同一个本地块上。
            assembler.toolStartUpstream(
              index,
              typeof block.id === 'string' ? block.id : undefined,
              typeof block.name === 'string' ? block.name : undefined,
            )
          } else {
            assembler.openUpstream(index, block.type === 'thinking' ? 'reasoning' : 'text')
          }
        } else if (type === 'content_block_delta') {
          const delta = (payload.delta ?? {}) as Record<string, unknown>
          if (delta.type === 'text_delta' && typeof delta.text === 'string') assembler.textUpstream(index, delta.text)
          else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            assembler.reasoningUpstream(index, delta.thinking)
          } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
            // P1-3：thinking 块的签名。回灌时必须原样带回，否则 Anthropic 报错。
            assembler.signatureUpstream(index, delta.signature)
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            assembler.toolArgsUpstream(index, delta.partial_json)
          }
        } else if (type === 'content_block_stop') {
          assembler.closeUpstream(index)
        } else if (type === 'message_delta') {
          const delta = (payload.delta ?? {}) as Record<string, unknown>
          if (typeof delta.stop_reason === 'string' && delta.stop_reason.length > 0) {
            finishReason = delta.stop_reason
          }
        }
        for (const chunk of assembler.drain()) yield chunk
      }
      if (request.signal?.aborted) break
    }
    assembler.closeAll()
    for (const chunk of assembler.drain()) yield chunk
  } finally {
    reader.releaseLock()
  }
  yield { type: 'finish', reason: { kind: finishReason === 'max_tokens' ? 'max-tokens' : 'stop' } }
}

// ------------------------------------------------------------------ Ollama

async function* ollamaStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  const url = `${originOf(request.route.baseURL)}/api/chat`
  const payload = {
    model: request.model,
    messages: request.messages.map((m) => {
      const message: Record<string, unknown> = { role: m.role, content: m.content }
      if (m.tool_calls !== undefined) message.tool_calls = m.tool_calls
      if (m.tool_call_id !== undefined) message.tool_call_id = m.tool_call_id
      // Ollama 用 images: string[]（base64）承载图像块。
      if (m.images !== undefined && m.images.length > 0) message.images = m.images.map((image) => image.data)
      return message
    }),
    stream: true,
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
          })),
        }),
  }
  const outcome = await runWithRetry(request, url, { 'content-type': 'application/json' }, payload)
  if (!outcome.ok) {
    yield { type: 'finish', reason: { kind: 'error', code: outcome.code, message: outcome.message } }
    return
  }
  const reader = outcome.body.getReader()
  const decoder = new TextDecoder()
  const assembler = new StreamAssembler()
  let buffer = ''
  let finishReason: 'stop' | 'max-tokens' = 'stop'
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary: number
      while ((boundary = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, boundary).trim()
        buffer = buffer.slice(boundary + 1)
        if (line.length === 0) continue
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (payload.done === true && payload.done_reason === 'length') finishReason = 'max-tokens'
        const message = (payload.message ?? {}) as Record<string, unknown>
        if (typeof message.content === 'string' && message.content.length > 0) assembler.text(message.content)
        for (const tool of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          const fn = ((tool ?? {}) as Record<string, unknown>).function as Record<string, unknown> | undefined
          const index = assembler.nextToolIndex()
          // Ollama 在最终帧里一次性给出完整 function.arguments；旧实现只传函数名、
          // 参数填空串，导致所有工具调用都拿到 {}。对象与字符串两种形态都兼容。
          const rawArgs = fn?.arguments
          const args = typeof rawArgs === 'string' ? rawArgs : rawArgs === undefined || rawArgs === null ? '' : JSON.stringify(rawArgs)
          const id = (tool as Record<string, unknown>).id
          assembler.toolCallDelta(index, typeof id === 'string' && id.length > 0 ? id : undefined, typeof fn?.name === 'string' ? fn.name : undefined, args)
          assembler.close(index)
        }
        for (const chunk of assembler.drain()) yield chunk
      }
      if (request.signal?.aborted) break
    }
    assembler.closeAll()
    for (const chunk of assembler.drain()) yield chunk
  } finally {
    reader.releaseLock()
  }
  yield { type: 'finish', reason: { kind: finishReason } }
}

// ------------------------------------------------------------------ 传输

type StreamOutcome =
  | { ok: true; body: ReadableStream<Uint8Array> }
  | { ok: false; code: string; message: string }

/** 发起流式请求；瞬态失败时重试（重试在外层，调用方只拿到一个流）。 */
async function runWithRetry(
  request: ChatRequest,
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<StreamOutcome> {
  let lastError: { code: string; message: string } | null = null
  for (let attempt = 0; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: requestSignal(request.signal),
      })
      if (!response.ok) {
        const text = await safeText(response)
        lastError = {
          code: `http-${response.status}`,
          message: `${url} 返回 ${response.status}${text.length > 0 ? `: ${text.slice(0, 200)}` : ''}`,
        }
        if (!RETRYABLE_STATUS.has(response.status) || attempt >= RETRY_ATTEMPTS) {
          return { ok: false, ...lastError }
        }
        await delay(2 ** attempt * 300)
        continue
      }
      if (response.body === null) return { ok: false, code: 'empty-body', message: `${url} 没有响应体` }
      return { ok: true, body: response.body }
    } catch (error) {
      if (request.signal?.aborted) {
        return { ok: false, code: 'aborted', message: 'model request aborted by caller' }
      }
      lastError = {
        code: 'transport',
        message: `${url} 连接失败：${error instanceof Error ? error.message : String(error)}`,
      }
      if (attempt >= RETRY_ATTEMPTS) return { ok: false, ...lastError }
      await delay(2 ** attempt * 300)
    }
  }
  return { ok: false, ...(lastError ?? { code: 'transport', message: 'model request failed' }) }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

function originOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return url.replace(/\/+$/, '')
  }
}

// ------------------------------------------------------------------ 组装

/** 正文块固定 0 号位。 */
const TEXT_INDEX = 0
/** 推理块固定 1 号位：与正文分开，两类 delta 各写各的 index。 */
const REASONING_INDEX = 1

/**
 * 把上游 delta 攒成框架的 block chunk 序列。
 *
 * 块位分配：OpenAI completions 的正文固定 0 号位、推理固定 1 号位、工具块从 2 起；
 * 带上游 index 的协议（Anthropic content block、OpenAI tool_calls）统一经
 * `blockSlots` 映射到本地块位，文本 / 推理 / 工具共用同一映射表，因此一个上游块
 * 的所有 delta（含参数增量）与 block-end 必然落到同一个本地块。
 * 先 `block-start` 再 delta 的顺序与框架 BlockAssembler 的输入约定一致。
 */
class StreamAssembler {
  private readonly order: number[] = []
  private readonly kinds = new Map<number, ContentBlock['type']>()
  private readonly texts = new Map<number, string>()
  private readonly args = new Map<number, string>()
  private readonly ids = new Map<number, string>()
  private readonly names = new Map<number, string>()
  /** P1-3：Anthropic thinking 块的签名（回灌时必需）。 */
  private readonly signatures = new Map<number, string>()
  private pending: LlmChunk[] = []
  /** 工具块下标从 2 起：0/1 留给正文与推理，避免与固定块位撞车。 */
  private nextIndex = REASONING_INDEX + 1
  /**
   * 上游块位 -> 本组装器的本地块位。
   *
   * 所有「带上游 index」的协议（OpenAI tool_calls.index、Anthropic content
   * block index）都经这张表映射；文本 / 推理 / 工具用同一个空间，保证一个
   * 上游块的所有 delta（含参数增量）与 block-end 落到同一个本地块。
   */
  private readonly blockSlots = new Map<number, number>()

  /** 新块：先发 block-start。 */
  private ensure(index: number, kind: ContentBlock['type']): void {
    if (this.kinds.has(index)) return
    this.kinds.set(index, kind)
    this.order.push(index)
    this.pending.push({ type: 'block-start', index, blockType: kind })
  }

  /** 下一个工具块下标（Ollama / Responses 没有 index 概念时用）。 */
  nextToolIndex(): number {
    return this.nextIndex++
  }

  text(delta: string): void {
    this.textAt(TEXT_INDEX, delta)
  }

  reasoning(delta: string): void {
    this.reasoningAt(REASONING_INDEX, delta)
  }

  textAt(index: number, delta: string): void {
    if (delta.length === 0) return
    this.ensure(index, 'text')
    this.texts.set(index, (this.texts.get(index) ?? '') + delta)
    this.pending.push({ type: 'text-delta', index, text: delta })
  }

  reasoningAt(index: number, delta: string): void {
    if (delta.length === 0) return
    this.ensure(index, 'reasoning')
    this.texts.set(index, (this.texts.get(index) ?? '') + delta)
    this.pending.push({ type: 'reasoning-delta', index, text: delta })
  }

  /**
   * 上游块位映射到本地块位；第一次见到就分配一个新位。
   * 文本 / 推理 / 工具共用，因此永远不会有两个上游块写到同一个本地块。
   */
  private localBlockOf(upstreamIndex: number): number {
    let index = this.blockSlots.get(upstreamIndex)
    if (index === undefined) {
      index = this.nextIndex++
      this.blockSlots.set(upstreamIndex, index)
    }
    return index
  }

  /** 上游 index 的文本 / 推理块起点。 */
  openUpstream(upstreamIndex: number, kind: 'text' | 'reasoning'): void {
    this.ensure(this.localBlockOf(upstreamIndex), kind)
  }

  textUpstream(upstreamIndex: number, delta: string): void {
    this.textAt(this.localBlockOf(upstreamIndex), delta)
  }

  reasoningUpstream(upstreamIndex: number, delta: string): void {
    this.reasoningAt(this.localBlockOf(upstreamIndex), delta)
  }

  /** 上游 tool_use 块起点（Anthropic content_block_start）。 */
  toolStartUpstream(upstreamIndex: number, id: string | undefined, name: string | undefined): void {
    const index = this.localBlockOf(upstreamIndex)
    this.ensure(index, 'tool-call')
    if (id !== undefined && id.length > 0) this.ids.set(index, id)
    if (name !== undefined && name.length > 0) this.names.set(index, name)
  }

  /** 上游工具参数增量（Anthropic input_json_delta）。 */
  toolArgsUpstream(upstreamIndex: number, delta: string): void {
    if (delta.length === 0) return
    const index = this.localBlockOf(upstreamIndex)
    this.ensure(index, 'tool-call')
    this.args.set(index, (this.args.get(index) ?? '') + delta)
    this.pending.push({ type: 'tool-call-delta', index, argumentsDelta: delta })
  }

  /** 上游 thinking 块的签名增量（Anthropic signature_delta）。 */
  signatureUpstream(upstreamIndex: number, signature: string): void {
    if (signature.length === 0) return
    const index = this.localBlockOf(upstreamIndex)
    this.signatures.set(index, (this.signatures.get(index) ?? '') + signature)
  }

  /** 上游块结束（Anthropic content_block_stop）。 */
  closeUpstream(upstreamIndex: number): void {
    this.close(this.localBlockOf(upstreamIndex))
  }

  /**
   * 本地块位上的工具增量。
   *
   * OpenAI tool_calls 走 `toolCallDeltaUpstream` 先映射；Responses / Ollama
   * 没有上游 index，用 `nextToolIndex()` 直接分配本地块位后调用本方法。
   */
  toolCallDelta(index: number, id: string | undefined, name: string | undefined, args: string): void {
    this.ensure(index, 'tool-call')
    if (id !== undefined && id.length > 0) this.ids.set(index, id)
    if (name !== undefined && name.length > 0) this.names.set(index, name)
    this.args.set(index, (this.args.get(index) ?? '') + args)
    this.pending.push({ type: 'tool-call-delta', index, ...(id === undefined ? {} : { id }), ...(name === undefined ? {} : { name }), argumentsDelta: args })
  }

  /** OpenAI tool_calls：上游 index 先映射，再按本地块位追加。 */
  toolCallDeltaUpstream(upstreamIndex: number, id: string | undefined, name: string | undefined, args: string): void {
    this.toolCallDelta(this.localBlockOf(upstreamIndex), id, name, args)
  }

  close(index: number): void {
    const kind = this.kinds.get(index)
    if (kind === undefined) return
    if (kind === 'tool-call') {
      const block: ContentBlock = {
        type: 'tool-call',
        id: this.ids.get(index) ?? `call-${index}`,
        name: this.names.get(index) ?? '',
        arguments: this.args.get(index) ?? '',
      }
      this.pending.push({ type: 'block-end', index, block })
      return
    }
    const block: ContentBlock =
      kind === 'reasoning'
        ? { type: kind, text: this.texts.get(index) ?? '', ...(this.signatures.has(index) ? { signature: this.signatures.get(index) } : {}) }
        : { type: kind, text: this.texts.get(index) ?? '' }
    this.pending.push({ type: 'block-end', index, block })
  }

  /** 流结束时把所有未闭合的块补成 block-end。 */
  closeAll(): void {
    for (const index of [...this.order]) {
      const kind = this.kinds.get(index)
      if (kind === undefined) continue
      const already = this.pending.some((chunk) => chunk.type === 'block-end' && chunk.index === index)
      if (!already) this.close(index)
    }
  }

  drain(): LlmChunk[] {
    const out = this.pending
    this.pending = []
    return out
  }
}

// ------------------------------------------------------------------ P1-6：Azure

/**
 * Azure OpenAI：URL 形态与鉴权头都与标准 OpenAI 不同，但 SSE 事件体一致，
 * 所以直接复用 `openAICompletionsStream` 的解析逻辑，只换传输层。
 *
 *   POST {endpoint}/openai/deployments/{deployment}/chat/completions?api-version=…
 *   api-key: {apiKey}
 */
async function* azureOpenAIStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  const base = request.route.baseURL.replace(/\/+$/, '')
  const deployment = encodeURIComponent(request.model)
  const apiVersion = process.env.WEXORA_AZURE_API_VERSION ?? '2024-10-21'
  const url = `${base}/openai/deployments/${deployment}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`
  const apiKey = request.route.apiKey ?? ''
  yield* openAICompletionsStream(request, {
    url,
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(apiKey.length === 0 ? {} : { 'api-key': apiKey }),
    },
  })
}

// ------------------------------------------------------------------ P1-6：Gemini

/**
 * Gemini `generateContent` 流式（SSE）。
 *
 * 与 OpenAI 形状的差异：角色是 `user` / `model`；工具调用是 `functionCall`
 * part；工具结果是 `functionResponse` part；系统提示走 `systemInstruction`。
 */
async function* geminiStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  const base = request.route.baseURL.replace(/\/+$/, '')
  const apiKey = request.route.apiKey ?? ''
  const url = `${base}/v1beta/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse${
    apiKey.length === 0 ? '' : `&key=${encodeURIComponent(apiKey)}`
  }`
  const systemText = request.messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n')
  const contents: Array<Record<string, unknown>> = []
  for (const message of request.messages) {
    if (message.role === 'system') continue
    if (message.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = []
      if (message.content.length > 0) parts.push({ text: message.content })
      for (const call of message.tool_calls ?? []) {
        parts.push({
          functionCall: { name: call.function.name, args: parseArguments(call.function.arguments) },
        })
      }
      contents.push({ role: 'model', parts })
      continue
    }
    if (message.tool_call_id !== undefined) {
      contents.push({
        role: 'user',
        parts: [{ functionResponse: { name: message.tool_call_id, response: { content: message.content } } }],
      })
      continue
    }
    const parts: Array<Record<string, unknown>> = [{ text: message.content }]
    for (const image of message.images ?? []) {
      parts.push({
        inlineData: { mimeType: image.mimeType, data: image.data },
      })
    }
    contents.push({ role: 'user', parts })
  }
  const payload: Record<string, unknown> = {
    contents,
    ...(systemText.length === 0 ? {} : { systemInstruction: { parts: [{ text: systemText }] } }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          tools: [
            {
              functionDeclarations: request.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              })),
            },
          ],
        }),
    ...(request.thinkingBudget !== undefined && request.thinkingBudget > 0
      ? { generationConfig: { thinkingConfig: { thinkingBudget: request.thinkingBudget } } }
      : {}),
  }
  const outcome = await runWithRetry(request, url, { 'content-type': 'application/json', accept: 'text/event-stream' }, payload)
  if (!outcome.ok) {
    yield { type: 'finish', reason: { kind: 'error', code: outcome.code, message: outcome.message } }
    return
  }
  const reader = outcome.body.getReader()
  const decoder = new TextDecoder()
  const assembler = new StreamAssembler()
  let buffer = ''
  let finishReason = 'stop'
  let usage: Record<string, unknown> | undefined
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        if (buffer.trim().length === 0) break
        buffer += '\n\n'
      } else {
        buffer += decoder.decode(value, { stream: true })
      }
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary).trim()
        buffer = buffer.slice(boundary + 2)
        if (frame.length === 0) continue
        const text = frame.replace(/^event:.*\n?/, '').replace(/^data:\s*/i, '').trim()
        if (text.length === 0 || text === '[DONE]') continue
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(text) as Record<string, unknown>
        } catch {
          continue
        }
        const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
        for (const candidate of candidates as Array<Record<string, unknown>>) {
          const content = (candidate.content ?? {}) as Record<string, unknown>
          const parts = Array.isArray(content.parts) ? content.parts : []
          for (const part of parts as Array<Record<string, unknown>>) {
            if (typeof part.text === 'string' && part.text.length > 0) {
              assembler.text(part.text)
            } else if (part.functionCall !== undefined && typeof part.functionCall === 'object') {
              const call = part.functionCall as Record<string, unknown>
              const name = typeof call.name === 'string' ? call.name : ''
              const args = JSON.stringify(call.args ?? {})
              assembler.toolCallDelta(assembler.nextToolIndex(), undefined, name, args)
            }
          }
          if (typeof candidate.finishReason === 'string') {
            finishReason = candidate.finishReason === 'MAX_TOKENS' ? 'max-tokens' : 'stop'
          }
        }
        const meta = payload.usageMetadata
        if (meta !== undefined && typeof meta === 'object') {
          const record = meta as Record<string, unknown>
          usage = {
            input_tokens: record.promptTokenCount,
            output_tokens: record.candidatesTokenCount,
            total_tokens: record.totalTokenCount,
          }
        }
        for (const chunk of assembler.drain()) yield chunk
      }
      if (request.signal?.aborted) break
    }
    assembler.closeAll()
    for (const chunk of assembler.drain()) yield chunk
  } finally {
    reader.releaseLock()
  }
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: finishReason === 'max-tokens' ? 'max-tokens' : 'stop' } }
}

// ------------------------------------------------------------------ P1-6：Bedrock

/** AWS SigV4 签名（Bedrock Converse API 用）。 */
function sigV4(input: {
  method: string
  url: string
  body: string
  region: string
  service: string
  accessKey: string
  secretKey: string
  sessionToken?: string
  now?: Date
}): Record<string, string> {
  const now = input.now ?? new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const parsed = new URL(input.url)
  const host = parsed.host
  const canonicalUri = parsed.pathname || '/'
  const canonicalQuery = parsed.search.replace(/^\?/, '')
  const payloadHash = crypto.createHash('sha256').update(input.body).digest('hex')
  const headers: Record<string, string> = {
    host,
    'content-type': 'application/json',
    'x-amz-date': amzDate,
    ...(input.sessionToken === undefined ? {} : { 'x-amz-security-token': input.sessionToken }),
  }
  const signedHeaderNames = Object.keys(headers).sort()
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join('')
  const signedHeaders = signedHeaderNames.join(';')
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')
  const hmac = (key: Buffer | string, data: string): Buffer =>
    crypto.createHmac('sha256', key).update(data).digest()
  const kDate = hmac(`AWS4${input.secretKey}`, dateStamp)
  const kRegion = hmac(kDate, input.region)
  const kService = hmac(kRegion, input.service)
  const kSigning = hmac(kService, 'aws4_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  return {
    ...headers,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

/** Bedrock Converse 流式。凭据来自标准 AWS 环境变量。 */
async function* bedrockStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  const accessKey = process.env.AWS_ACCESS_KEY_ID ?? ''
  const secretKey = process.env.AWS_SECRET_ACCESS_KEY ?? ''
  if (accessKey.length === 0 || secretKey.length === 0) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        code: 'AWS_CREDENTIALS_MISSING',
        message: 'Bedrock 需要 AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY',
      },
    }
    return
  }
  const base = request.route.baseURL.replace(/\/+$/, '')
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1'
  const url = `${base}/model/${encodeURIComponent(request.model)}/converse-stream`
  const systemText = request.messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n')
  const messages: Array<Record<string, unknown>> = []
  for (const message of request.messages) {
    if (message.role === 'system') continue
    if (message.role === 'assistant') {
      const content: Array<Record<string, unknown>> = []
      if (message.content.length > 0) content.push({ text: message.content })
      for (const call of message.tool_calls ?? []) {
        content.push({
          toolUse: { toolUseId: call.id, name: call.function.name, input: parseArguments(call.function.arguments) },
        })
      }
      messages.push({ role: 'assistant', content })
      continue
    }
    if (message.tool_call_id !== undefined) {
      messages.push({
        role: 'user',
        content: [{ toolResult: { toolUseId: message.tool_call_id, content: [{ text: message.content }] } }],
      })
      continue
    }
    messages.push({ role: 'user', content: [{ text: message.content }] })
  }
  const body = JSON.stringify({
    messages,
    ...(systemText.length === 0 ? {} : { system: [{ text: systemText }] }),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : {
          toolConfig: {
            tools: request.tools.map((tool) => ({
              toolSpec: {
                name: tool.name,
                description: tool.description,
                inputSchema: { json: tool.inputSchema },
              },
            })),
          },
        }),
    ...(request.thinkingBudget !== undefined && request.thinkingBudget > 0
      ? { additionalModelRequestFields: { thinking: { type: 'enabled', budget_tokens: request.thinkingBudget } } }
      : {}),
  })
  const headers = sigV4({
    method: 'POST',
    url,
    body,
    region,
    service: 'bedrock',
    accessKey,
    secretKey,
    ...(process.env.AWS_SESSION_TOKEN === undefined ? {} : { sessionToken: process.env.AWS_SESSION_TOKEN }),
  })
  headers.accept = 'text/event-stream'
  const outcome = await runWithRetry(request, url, headers, JSON.parse(body) as Record<string, unknown>)
  if (!outcome.ok) {
    yield { type: 'finish', reason: { kind: 'error', code: outcome.code, message: outcome.message } }
    return
  }
  const reader = outcome.body.getReader()
  const decoder = new TextDecoder()
  const assembler = new StreamAssembler()
  let buffer = ''
  let finishReason = 'stop'
  let usage: Record<string, unknown> | undefined
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        if (buffer.trim().length === 0) break
        buffer += '\n\n'
      } else {
        buffer += decoder.decode(value, { stream: true })
      }
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary).trim()
        buffer = buffer.slice(boundary + 2)
        if (frame.length === 0) continue
        const text = frame.replace(/^event:.*\n?/, '').replace(/^data:\s*/i, '').trim()
        if (text.length === 0) continue
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(text) as Record<string, unknown>
        } catch {
          continue
        }
        if (payload.contentBlockDelta !== undefined) {
          const delta = (payload.contentBlockDelta as Record<string, unknown>).delta as Record<string, unknown> | undefined
          if (delta?.text !== undefined && typeof delta.text === 'string') assembler.text(delta.text)
          else if (delta?.toolUse !== undefined) {
            const toolUse = delta.toolUse as Record<string, unknown>
            assembler.toolCallDelta(
              assembler.nextToolIndex(),
              typeof toolUse.toolUseId === 'string' ? toolUse.toolUseId : undefined,
              typeof toolUse.name === 'string' ? toolUse.name : undefined,
              typeof toolUse.input === 'string' ? toolUse.input : JSON.stringify(toolUse.input ?? {}),
            )
          }
        } else if (payload.messageStop !== undefined) {
          const stop = (payload.messageStop as Record<string, unknown>).stopReason
          if (typeof stop === 'string') finishReason = stop === 'max_tokens' ? 'max-tokens' : 'stop'
        } else if (payload.metadata !== undefined) {
          const meta = (payload.metadata as Record<string, unknown>).usage as Record<string, unknown> | undefined
          if (meta !== undefined) {
            usage = { input_tokens: meta.inputTokens, output_tokens: meta.outputTokens, total_tokens: meta.totalTokens }
          }
        }
        for (const chunk of assembler.drain()) yield chunk
      }
      if (request.signal?.aborted) break
    }
    assembler.closeAll()
    for (const chunk of assembler.drain()) yield chunk
  } finally {
    reader.releaseLock()
  }
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: finishReason === 'max-tokens' ? 'max-tokens' : 'stop' } }
}

// ------------------------------------------------------------------ 内联思考

const THINK_OPEN_RE = /<think(?:ing)?>/i
const THINK_CLOSE_RE = /<\/think(?:ing)?>/i

/** 流式版的内联 `<think>` 拆分器（跨 chunk 保留半个标签）。 */
class InlineThinkSplitter {
  private buffer = ''
  private inThink = false

  feed(raw: string): { text: string; thinking: string } {
    this.buffer += raw
    let text = ''
    let thinking = ''
    while (this.buffer.length > 0) {
      if (this.inThink) {
        const match = THINK_CLOSE_RE.exec(this.buffer)
        if (match === null) {
          const keep = partialTagLen(this.buffer, ['</think>', '</thinking>'])
          const cut = this.buffer.length - keep
          if (cut <= 0) break
          thinking += this.buffer.slice(0, cut)
          this.buffer = this.buffer.slice(cut)
          break
        }
        thinking += this.buffer.slice(0, match.index)
        this.buffer = this.buffer.slice(match.index + match[0].length)
        this.inThink = false
      } else {
        const match = THINK_OPEN_RE.exec(this.buffer)
        if (match === null) {
          const keep = partialTagLen(this.buffer, ['<think>', '<thinking>'])
          const cut = this.buffer.length - keep
          if (cut <= 0) break
          text += this.buffer.slice(0, cut)
          this.buffer = this.buffer.slice(cut)
          break
        }
        text += this.buffer.slice(0, match.index)
        this.buffer = this.buffer.slice(match.index + match[0].length)
        this.inThink = true
      }
    }
    return { text, thinking }
  }

  flush(): { text: string; thinking: string } {
    const rest = this.buffer
    this.buffer = ''
    if (rest.length === 0) return { text: '', thinking: '' }
    if (this.inThink) return { text: '', thinking: rest }
    return { text: rest, thinking: '' }
  }
}

/** 末尾「可能是某个标签前缀」的长度（半个标签不当正文推出去）。 */
function partialTagLen(text: string, tags: readonly string[]): number {
  const lowered = text.toLowerCase()
  const start = lowered.lastIndexOf('<')
  if (start < 0) return 0
  const tail = lowered.slice(start)
  for (const tag of tags) {
    if (tail.length < tag.length && tag.startsWith(tail)) return tail.length
  }
  return 0
}

// ------------------------------------------------------------------ 协议消息映射

/**
 * Anthropic 消息映射：tool_calls → `tool_use` 内容块，tool 结果 → `tool_result`
 * 内容块。直接丢这两个字段会让 Anthropic 的工具循环在第二步就「忘记」工具返回。
 */
function toAnthropicMessages(
  messages: LlmMessage[],
  cacheControl = false,
): {
  system: string | Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }>
  messages: Array<{ role: 'assistant' | 'user'; content: unknown }>
} {
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
  const system =
    cacheControl && systemText.length > 0
      ? [{ type: 'text' as const, text: systemText, cache_control: { type: 'ephemeral' as const } }]
      : systemText
  const out: Array<{ role: 'assistant' | 'user'; content: unknown }> = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.tool_calls !== undefined && message.tool_calls.length > 0) {
      const content: Array<Record<string, unknown>> = []
      // P1-3：thinking 块必须带签名，否则 Anthropic 直接 400。
      if (message.reasoning !== undefined && message.reasoning.length > 0 && message.reasoningSignature !== undefined) {
        content.push({
          type: 'thinking',
          thinking: message.reasoning,
          signature: message.reasoningSignature,
        })
      }
      if (message.content.length > 0) content.push({ type: 'text', text: message.content })
      for (const call of message.tool_calls) {
        content.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: parseArguments(call.function.arguments),
        })
      }
      out.push({ role: 'assistant', content })
      continue
    }
    if (message.tool_call_id !== undefined) {
      out.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content }],
      })
      continue
    }
    if (message.images !== undefined && message.images.length > 0) {
      out.push({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: [
          { type: 'text', text: message.content },
          ...message.images.map((image) => ({
            type: 'image',
            source: { type: 'base64', media_type: image.mimeType, data: image.data },
          })),
        ],
      })
      continue
    }
    if (
      message.role === 'assistant' &&
      message.reasoning !== undefined &&
      message.reasoning.length > 0 &&
      message.reasoningSignature !== undefined
    ) {
      out.push({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: message.reasoning, signature: message.reasoningSignature },
          ...(message.content.length === 0 ? [] : [{ type: 'text', text: message.content }]),
        ],
      })
      continue
    }
    out.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: message.content })
  }
  // P1-5：第二个缓存断点放在最后一条 user 消息上。Anthropic 最多 4 个断点，
  // 只缓存 system 时，每轮的用户消息都要重新计费；把断点下移到最新的
  // user 消息，历史轮次就能整段命中。
  if (cacheControl && out.length > 0) {
    const last = out[out.length - 1]
    if (last !== undefined && last.role === 'user') {
      if (typeof last.content === 'string') {
        last.content = [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }]
      } else if (Array.isArray(last.content) && last.content.length > 0) {
        const first = last.content[0] as Record<string, unknown> | undefined
        if (first !== undefined && first.type === 'text') first.cache_control = { type: 'ephemeral' }
      }
    }
  }
  return { system, messages: out }
}

/**
 * OpenAI Responses 输入映射：tool_calls → `function_call` 项，tool 结果 →
 * `function_call_output` 项。用 `input_text` 包一层 tool 结果会被上游拒绝。
 */
function toResponsesInput(messages: LlmMessage[]): unknown[] {
  const items: unknown[] = []
  for (const message of messages) {
    if (message.tool_calls !== undefined && message.tool_calls.length > 0) {
      if (message.content.length > 0) {
        items.push({ role: 'assistant', content: [{ type: 'output_text', text: message.content }] })
      }
      for (const call of message.tool_calls) {
        items.push({
          type: 'function_call',
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        })
      }
      continue
    }
    if (message.tool_call_id !== undefined) {
      items.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content })
      continue
    }
    const type = message.role === 'assistant' ? 'output_text' : 'input_text'
    items.push({ role: message.role, content: [{ type, text: message.content }] })
  }
  return items
}

// ------------------------------------------------------------------ 参数

/** 容错解析工具参数：非法 JSON 退回 `{_raw: ...}`（截断的 JSON 尽力救回）。 */
export function parseArguments(raw: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>
  if (raw === undefined || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { _value: parsed }
  } catch {
    const salvaged = salvageJsonObject(raw)
    if (salvaged !== undefined) return salvaged
    return { _raw: raw }
  }
}

/** 逐个键值用 raw_decode 救回被截断的 JSON 对象。 */
function salvageJsonObject(text: string): Record<string, unknown> | undefined {
  const source = String(text)
  const start = source.indexOf('{')
  if (start < 0) return undefined
  const result: Record<string, unknown> = {}
  let i = start + 1
  const n = source.length
  while (i < n) {
    while (i < n && ' \t\r\n,'.includes(source[i] ?? '')) i += 1
    if (i >= n || source[i] === '}') break
    const keyEnd = scanValueEnd(source, i)
    if (keyEnd <= i) break
    let key: unknown
    try {
      key = JSON.parse(source.slice(i, keyEnd)) as unknown
    } catch {
      break
    }
    if (typeof key !== 'string') break
    i = keyEnd
    while (i < n && ' \t\r\n'.includes(source[i] ?? '')) i += 1
    if (i >= n || source[i] !== ':') break
    i += 1
    while (i < n && ' \t\r\n'.includes(source[i] ?? '')) i += 1
    const valueEnd = scanValueEnd(source, i)
    if (valueEnd <= i) break
    try {
      result[key] = JSON.parse(source.slice(i, valueEnd)) as unknown
    } catch {
      break
    }
    i = valueEnd
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/**
 * 从 `index` 起扫描一个 JSON 值，返回它的结束下标（不含）。
 * 只用于「被截断的参数」：扫不出完整值时返回 -1，调用方据此停止。
 */
function scanValueEnd(source: string, index: number): number {
  const n = source.length
  let i = index
  while (i < n && ' \t\r\n'.includes(source[i] ?? '')) i += 1
  if (i >= n) return -1
  const ch = source[i]
  if (ch === '"') {
    i += 1
    while (i < n) {
      const c = source[i]
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '"') return i + 1
      i += 1
    }
    return -1
  }
  if (ch === '{' || ch === '[') {
    const open = ch
    const close = ch === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    while (i < n) {
      const c = source[i]
      if (inString) {
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '"') inString = false
        i += 1
        continue
      }
      if (c === '"') {
        inString = true
        i += 1
        continue
      }
      if (c === open) depth += 1
      else if (c === close) {
        depth -= 1
        if (depth === 0) return i + 1
      }
      i += 1
    }
    return -1
  }
  // 数字 / true / false / null：吃到分隔符为止
  while (i < n && !',}] \t\r\n'.includes(source[i] ?? '')) i += 1
  return i
}
