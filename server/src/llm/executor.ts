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
  /** 内部标记：中断时的半截正文锚点（仅会话侧持久化用，发送给上游前剥掉）。 */
  interrupted?: boolean
  turn?: number
  step?: number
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
   * L-2：本次请求的输出 token 上限。
   *
   * 此前只有 Anthropic 协议带 `max_tokens`，其余六条协议**完全不传**，于是
   * 设置里的 `defaultMaxTokens` / 目录里的 `CatalogModel.maxTokens` 都是死配置：
   * 一个 8K 输出的模型可以生成到上游硬顶，标题生成这种 16 字任务也按满额计。
   * 未设置 = 不传（由上游默认值决定）。
   */
  maxOutputTokens?: number
  /**
   * P1-4：推理预算（token）。
   *   - Anthropic：`thinking: { type: 'enabled', budget_tokens }`；
   *   - OpenAI 兼容：换算成 `reasoning_effort`（未显式指定时）；
   *   - Responses：`reasoning: { effort }`。
   * 0 / 未设置 = 不启用扩展思考。
   */
  thinkingBudget?: number
  /** L-8：辅助调用用途标记；`session-title` 在适配器层强制关思考并封顶 64 输出 token。 */
  purpose?: string
  /** JSON 输出模式（OpenAI 兼容协议加 response_format=json_object）。 */
  jsonMode?: boolean
  /** Anthropic prompt caching：system 块带 cache_control=ephemeral。 */
  cacheControl?: boolean
  /**
   * P1-5：缓存键。Responses 协议用作 `prompt_cache_key`（同一会话复用
   * 前缀缓存）；OpenAI 兼容协议的前缀缓存是自动的，不需要显式传。
   */
  cacheKey?: string
  /**
   * G-3 / L-5：本请求的重试策略。缺省用 `DEFAULT_RETRY_POLICY`；
   * 来自 `StoredProfile.retryPolicy`（此前是死字段）。
   */
  retryPolicy?: Partial<RetryPolicy>
  /** L-6：空闲 watchdog 阈值（毫秒），0 = 关闭。缺省读环境变量。 */
  idleTimeoutMs?: number
  /** L-6：整次调用的总超时（毫秒），0 = 不设。缺省读环境变量。 */
  totalTimeoutMs?: number
  /**
   * 内部字段：整次调用（含所有重试）的绝对截止时间戳，由 `chatStream` 注入。
   * 每次重试必须共用同一个截止时间，否则「总超时」会被重试放大成 N 倍。
   */
  deadline?: number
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

/**
 * L-6：总超时（整次调用时长）。默认抬高到 15 分钟——64K 输出的推理模型在慢
 * 链路上跑 4 分钟是正常的，180s 会切断正在输出的流，用户看到的是「模型失败」
 * 而不是「被我们的超时砍了」。真正防挂死的是下面的空闲 watchdog。
 * `WEXORA_LLM_TOTAL_TIMEOUT_MS` 可覆盖，0 = 不设总超时。
 */
const DEFAULT_TIMEOUT_MS = envInt('WEXORA_LLM_TOTAL_TIMEOUT_MS', 900_000)
/**
 * L-6：空闲 watchdog——两次 chunk 之间（`reader.read()` 未完成）的最长等待。
 * 只在读未完成时计时，收到 chunk 立即重算，所以持续输出的长回答不会被切。
 * 上游 TCP 半开（网关静默丢包）时 `reader.read()` 会一直挂，这个定时器是唯一
 * 的出口。`WEXORA_LLM_IDLE_TIMEOUT_MS` 可覆盖，0 = 关闭。
 */
const DEFAULT_IDLE_TIMEOUT_MS = envInt('WEXORA_LLM_IDLE_TIMEOUT_MS', 120_000)
/** Anthropic 默认输出上限；开启扩展思考时会抬到 budget + 1024。 */
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096
/** P1-4：推理预算 → OpenAI `reasoning_effort` 的换算阈值。 */
function effortFromBudget(budget: number): 'low' | 'medium' | 'high' {
  if (budget < 2_000) return 'low'
  if (budget < 6_000) return 'medium'
  return 'high'
}
// ------------------------------------------------------- G-3 / L-5 重试策略

/** 上游失败分类（对齐 `dsh-llm-retry` 的五个 code）。 */
export type FailureCode =
  | 'EMPTY_RESPONSE'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'TIMEOUT'
  | 'TRANSPORT'
  /** 上下文超限：压缩后重试一次是唯一正确动作（见 L-7）。 */
  | 'CONTEXT_OVERFLOW'
  /** 身份 / 配额 / 路由错误：重试无意义，直接降级或报错。 */
  | 'AUTH'
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'UNKNOWN'

/** 可重试的失败分类。4xx 身份/配额/参数错误**不**重试（放大成本且必然失败）。 */
const RETRYABLE_CODES: ReadonlySet<FailureCode> = new Set([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

/**
 * 上下文超限的判据。上游没有统一错误码，只能靠文案；这些模式覆盖
 * OpenAI（`context_length_exceeded` / `maximum context length`）、
 * Anthropic（`prompt is too long`）、Gemini（`input token count exceeds`）
 * 与 Ollama（`input is too long`）。
 */
const CONTEXT_OVERFLOW_PATTERN =
  /context[_ ]?(length|window)|maximum context|too many tokens|prompt is too long|input is too long|input token count exceeds|exceeds the context|context_length_exceeded/i

export interface RetryPolicy {
  /** 最大重试次数（不含首次尝试）。 */
  maxRetries: number
  /** 首次退避。 */
  initialDelayMs: number
  /** 退避上限。 */
  maxDelayMs: number
  /** 对称抖动比例（0.1 = ±10%）。0 = 关闭抖动。 */
  jitterRatio: number
}

/**
 * 默认重试策略：5 次重试、500ms → 10s 有界指数退避、10% 抖动。
 * 与 DSH `dsh-llm-retry` 的 normal mode 一致（`dsh-llm-retry/README.md:7,9`）。
 * 最坏延迟 500+1000+2000+4000+8000 ≈ 15.5s，仍在总超时之内。
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 5,
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim().length === 0) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** 归一化外部传入的策略：缺字段用默认值，负数/非有限值回默认。 */
export function normalizeRetryPolicy(policy: Partial<RetryPolicy> | undefined): RetryPolicy {
  const pick = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
  return {
    maxRetries: pick(policy?.maxRetries, DEFAULT_RETRY_POLICY.maxRetries),
    initialDelayMs: pick(policy?.initialDelayMs, DEFAULT_RETRY_POLICY.initialDelayMs),
    maxDelayMs: pick(policy?.maxDelayMs, DEFAULT_RETRY_POLICY.maxDelayMs),
    jitterRatio: pick(policy?.jitterRatio, DEFAULT_RETRY_POLICY.jitterRatio),
  }
}

/**
 * 把 HTTP 状态码 + 响应体归类成内核的错误分类。
 *
 * 注意 `context-overflow` 优先级高于 `bad-request`：上游用 400 表达
 * 上下文超限，此时正确动作是「压缩后重试」，不是「报错给用户」。
 */
export function classifyFailure(status: number, body: string): FailureCode {
  if (CONTEXT_OVERFLOW_PATTERN.test(body)) return 'CONTEXT_OVERFLOW'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 404) return 'NOT_FOUND'
  if (status === 413) return 'CONTEXT_OVERFLOW'
  if (status >= 500 || status === 408 || status === 409 || status === 425) return 'SERVER'
  if (status >= 400) return 'BAD_REQUEST'
  return 'UNKNOWN'
}

/**
 * L-7：对外暴露的语义错误码（kebab-case，用作 `finish.reason.code`）。
 *
 * 旧实现把 `code` 写成 `http-400`，语义分类只留在 message 文本里 ——
 * 上层拿到 400 时无法区分「参数写错了」和「上下文超了」，
 * 于是自动压缩重试（唯一正确动作）永远不会触发。
 */
export type UpstreamErrorKind =
  | 'context-overflow'
  | 'rate-limit'
  | 'auth'
  | 'not-found'
  | 'server'
  | 'bad-request'
  | 'unknown'

const UPSTREAM_ERROR_KIND: Record<FailureCode, UpstreamErrorKind> = {
  CONTEXT_OVERFLOW: 'context-overflow',
  RATE_LIMIT: 'rate-limit',
  AUTH: 'auth',
  NOT_FOUND: 'not-found',
  SERVER: 'server',
  BAD_REQUEST: 'bad-request',
  EMPTY_RESPONSE: 'unknown',
  TIMEOUT: 'unknown',
  TRANSPORT: 'unknown',
  UNKNOWN: 'unknown',
}

/**
 * L-7：HTTP 状态 + 响应体 → 语义错误码。
 *
 * 判据顺序与 `classifyFailure()` 一致：`context-overflow` 优先于 `bad-request`，
 * 因为上游用 400 表达上下文超限，此时正确动作是「压缩后重试」而不是「报错给用户」。
 */
export function classifyUpstreamError(status: number, body: string): UpstreamErrorKind {
  return UPSTREAM_ERROR_KIND[classifyFailure(status, body)] ?? 'unknown'
}

/** L-7：是否为「上下文超限」——上层据此走压缩重试。 */
export function isContextOverflow(code: string | undefined): boolean {
  return code === 'context-overflow'
}

/** 第 attempt 次重试的退避（`attempt` 从 0 起）。 */
export function backoffMs(policy: RetryPolicy, attempt: number): number {
  const base = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** attempt)
  if (policy.jitterRatio <= 0) return base
  // 对称抖动：delay * (1 ± ratio)。多个并发子智能体同时撞限流时，固定退避会
  // 形成同步重试风暴；抖动把它们的相位错开。
  const spread = base * policy.jitterRatio
  return Math.max(0, Math.round(base + (Math.random() * 2 - 1) * spread))
}

/**
 * 解析上游的「什么时候可以再试」。
 *
 * 429/503 的 `Retry-After` 可能是秒数，也可能是 HTTP-date；Cloudflare /
 * OpenAI 网关还常用 `x-ratelimit-reset-after`（秒）。返回 `undefined` 表示
 * 上游没说，退回指数退避。
 */
export function providerRetryAfterMs(headers: Headers): number | undefined {
  const readRelative = (name: string): number | undefined => {
    const raw = headers.get(name)
    if (raw === null || raw.trim().length === 0) return undefined
    const trimmed = raw.trim()
    if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number.parseFloat(trimmed) * 1000)
    const at = Date.parse(trimmed)
    if (!Number.isNaN(at)) return Math.max(0, at - nowFn())
    return undefined
  }
  const relative = readRelative('retry-after') ?? readRelative('x-ratelimit-reset-after')
  if (relative !== undefined) return relative
  // `x-ratelimit-reset` 是绝对时刻（Unix 秒），不是等待时长——当成相对秒会
  // 得到 1e12 量级的值，直接把请求判成「上游要等太久」而永不重试。
  const reset = headers.get('x-ratelimit-reset')
  if (reset !== null && reset.trim().length > 0) {
    const epochSeconds = Number.parseFloat(reset.trim())
    if (Number.isFinite(epochSeconds) && epochSeconds > 0) {
      return Math.max(0, Math.round(epochSeconds * 1000) - nowFn())
    }
  }
  return undefined
}

/** 可注入的时钟（验证脚本用），默认真实 `Date.now`。 */
let nowFn: () => number = () => Date.now()
/** 仅供 `verify-llm-retry.mjs` 使用：注入假时钟以便断言退避间隔。 */
export function __setClock(fn: (() => number) | undefined): void {
  nowFn = fn ?? (() => Date.now())
}
/** 仅供验证脚本：退避等待的可注入 sleep，返回实际等待的毫秒数。 */
let sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export function __setSleeper(fn: ((ms: number) => Promise<void>) | undefined): void {
  sleepFn = fn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
}

/**
 * 合并「调用方取消」与「硬超时」两路信号。
 *
 * 会话主循环总会传自己的 AbortSignal（用户点停止 / 断连），旧写法
 * `request.signal ?? AbortSignal.timeout(...)` 会让 180s 超时永远不生效；
 * 模型卡住时整个回合悬挂。Node 20.3+ 用原生 `AbortSignal.any`，老版本
 * 手动把两路 abort 转发到同一个控制器。
 */
function requestSignal(signal: AbortSignal | undefined, totalMs: number): AbortSignal {
  if (totalMs <= 0) return signal ?? new AbortController().signal
  const timeout = AbortSignal.timeout(totalMs)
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

/**
 * L-6：空闲超时。`reader.read()` 挂住超过 `idleMs` 就主动 cancel 上游响应体
 * 并抛 `IdleTimeoutError`——上游 TCP 半开（网关静默丢包）时这是唯一出口。
 *
 * 只在读未完成时计时：每收到一个 chunk 就重新起表，所以持续输出的长回答
 * 不会被切（这正是「空闲」与「总时长」的语义差别）。
 */
class IdleTimeoutError extends Error {
  readonly kind = 'timeout' as const
  constructor(readonly idleMs: number) {
    super(`模型输出空闲超过 ${idleMs}ms（上游可能在等待或链路半开）`)
    this.name = 'IdleTimeoutError'
  }
}

function idleMsOf(request: ChatRequest): number {
  const value = request.idleTimeoutMs
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return DEFAULT_IDLE_TIMEOUT_MS
}

/** 本请求的总超时（毫秒）；0 = 不设。 */
function totalMsOf(request: ChatRequest): number {
  const value = request.totalTimeoutMs
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return DEFAULT_TIMEOUT_MS
}

async function readWithIdle(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
  const pending = reader.read()
  // 输掉竞速的那一路若随后 reject，会变成 unhandledRejection；挂一个空处理器。
  pending.catch(() => {})
  if (idleMs <= 0) return pending
  let timer: NodeJS.Timeout | undefined
  // `reader.cancel()` 会让挂起的 `read()` 以 `{done:true}` **完成**（而不是 reject）。
  // 只靠 Promise.race 的话，cancel 那一拍可能先赢下竞速，空闲超时就被当成
  // 正常 EOF 吞掉——用户看到「模型只说了一半」，日志里什么都没有。
  let expired = false
  const expiredPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      // 主动 cancel：否则上游 socket 会挂到总超时或 GC 才释放。
      reader.cancel().catch(() => {})
      reject(new IdleTimeoutError(idleMs))
    }, idleMs)
  })
  try {
    const result = await Promise.race([pending, expiredPromise])
    if (expired) throw new IdleTimeoutError(idleMs)
    return result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 提前释放上游响应体：`cancel()` 后再 `releaseLock()`。 */
async function releaseBody(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel()
  } catch {
    /* 部分 SSE 实现上 cancel 会抛 TypeError，忽略 */
  }
  try {
    reader.releaseLock()
  } catch {
    /* 已释放 */
  }
}

// ------------------------------------------------------------------ 入口

/**
 * G-3：`EMPTY_RESPONSE` 重试。
 *
 * 各协议循环在「流结束但没有任何内容块」时只会 yield 一个 `finish{stop}`，
 * provider 层视为成功——上游截断 / 长连接被切断时用户看到的就是空回答。
 * 这里在所有协议外层统一处理：攒住首块之前的所有 chunk，若整条流没有任何
 * 内容块且重试预算还有，就丢弃并重来。
 *
 * 只在**未向消费方发出任何 chunk 前**重试：已经发出去的无法撤回，重试会让
 * 前端看到重复内容。
 */
export async function* chatStream(request: ChatRequest): AsyncGenerator<LlmChunk> {
  // L-8：`session-title` purpose 在所有协议适配器之前统一映射为「关思考 + 有界输出 ≤64」。
  if (request.purpose === 'session-title') {
    const { reasoningEffort: _dropEffort, thinkingBudget: _dropThinking, ...rest } = request
    request = { ...rest, maxOutputTokens: Math.min(request.maxOutputTokens ?? 64, 64) }
  }
  const policy = normalizeRetryPolicy(request.retryPolicy)
  // L-6：整次调用（含所有重试）共享一个截止时间。之前每次尝试各自
  // `AbortSignal.timeout(totalMs)`，5 次重试 × 300ms 会跑成 17s，总超时形同虚设。
  const totalMs = totalMsOf(request)
  const deadline = totalMs > 0 ? nowFn() + totalMs : 0
  // 把截止时间随请求一起传下去：`runWithRetry` 的每次重试都必须共用它。
  const scoped: ChatRequest = deadline > 0 ? { ...request, deadline } : request
  // L-7：本地前置检查。缺 key 时发起一次 401 往返纯属浪费（还要等网络 / DNS
  // 超时），且用户看到的是上游措辞千奇百怪的 401。这里直接给出可执行的提示。
  // 只对「已知协议」且「确实要 key」的做检查：Ollama 不需要 key；Bedrock 走
  // SigV4，由 `bedrockStream()` 自行检查；未知协议必须让派发处抛
  // `unsupported LLM protocol`，不能被这里抢先用凭据错误盖掉。
  const needsApiKey =
    (KNOWN_PROTOCOLS as readonly string[]).includes(request.route.api) &&
    request.route.api !== 'ollama' &&
    request.route.api !== 'bedrock-converse'
  if (needsApiKey && (request.route.apiKey ?? '').length === 0) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        code: 'auth',
        message: `${request.route.api} 缺少 API Key：请在「设置 → 模型」为 ${request.provider} 填写凭据，或设置对应环境变量。`,
      },
    }
    return
  }
  for (let attempt = 0; ; attempt += 1) {
    const pending: LlmChunk[] = []
    let decided = false
    let sawContent = false
    let retryable = false
    for await (const chunk of streamOnce(scoped, deadline)) {
      if (decided) {
        yield chunk
        continue
      }
      if (chunk.type !== 'usage' && chunk.type !== 'finish') {
        // block-start / *-delta / block-end 都意味着有内容产生。
        sawContent = true
        decided = true
        for (const held of pending) yield held
        pending.length = 0
        yield chunk
        continue
      }
      if (chunk.type === 'finish') {
        const kind = chunk.reason.kind
        const retryableFinish = kind === 'stop' || kind === 'max-tokens'
        if (!sawContent && retryableFinish && attempt < policy.maxRetries) {
          // 丢掉 pending（含 usage），重来一次。
          retryable = true
          break
        }
        if (!sawContent && retryableFinish) {
          // 重试预算耗尽：空回答是错误，不是成功——否则上层只能看到「模型
          // 什么都没说」而不知道原因。
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              code: 'EMPTY_RESPONSE',
              message: `上游连续 ${attempt + 1} 次返回空响应（无正文、无推理、无工具调用）`,
            },
          }
          return
        }
        decided = true
        for (const held of pending) yield held
        pending.length = 0
        yield chunk
        continue
      }
      pending.push(chunk)
    }
    if (!retryable) return
    // L-6：退避也要吃总预算——否则最后一次退避会把整个调用拖过截止时间。
    const remaining = deadline > 0 ? deadline - nowFn() : 0
    if (deadline > 0 && remaining <= 0) {
      yield {
        type: 'finish',
        reason: { kind: 'error', code: 'LLM_TIMEOUT', message: `模型响应超时：整次调用（含重试）超过 ${totalMs}ms` },
      }
      return
    }
    const wait = deadline > 0 ? Math.min(backoffMs(policy, attempt), remaining) : backoffMs(policy, attempt)
    if (wait > 0) {
      await sleepFn(wait)
      if (request.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', code: 'LLM_ABORTED', message: 'model request aborted by caller' } }
        return
      }
    }
  }
}

/**
 * 已实现的协议 id。派发与 L-7 的本地前置检查共用同一份清单 ——
 * 否则「未知协议」会被前置检查抢先用「缺少 API Key」挡住，
 * 配置错误（协议名写错）就被误报成凭据错误。
 */
const KNOWN_PROTOCOLS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'ollama',
  // P1-6：Gemini / Azure / Bedrock。
  'gemini-generateContent',
  'azure-openai',
  'bedrock-converse',
] as const

async function* streamOnce(request: ChatRequest, deadline = 0): AsyncGenerator<LlmChunk> {
  if (!(KNOWN_PROTOCOLS as readonly string[]).includes(request.route.api)) {
    throw new Error(`unsupported LLM protocol "${request.route.api}"`)
  }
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
    //
    // L-6：超时与取消必须可区分。旧实现两者都落到 `kind:'aborted'`，用户看到
    // 的文案一样，运维也分不清是「我们砍了它」还是「用户点了停止」。
    const message = error instanceof Error ? error.message : String(error)
    // L-6：`deadline` 由 chatStream 统一算好（整次调用共享），不再每次尝试重置。
    const timedOut =
      error instanceof IdleTimeoutError ||
      (error instanceof Error && error.name === 'TimeoutError') ||
      (deadline > 0 && nowFn() >= deadline && request.signal?.aborted !== true)
    if (timedOut) {
      yield { type: 'finish', reason: { kind: 'error', code: 'LLM_TIMEOUT', message: `模型响应超时：${message}` } }
    } else if (request.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', code: 'LLM_ABORTED', message } }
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
      delete base.interrupted
      delete base.turn
      delete base.step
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
    // L-2：请求级输出上限（此前只有 Anthropic 传，其余协议全靠上游默认）。
    ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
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
      const { done, value } = await readWithIdle(reader, idleMsOf(request))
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
    await releaseBody(reader)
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
    // L-2：Responses 的输出上限字段名是 `max_output_tokens`（不是 `max_tokens`）。
    ...(request.maxOutputTokens === undefined ? {} : { max_output_tokens: request.maxOutputTokens }),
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
  // L-1：Responses 把用量放在 `response.completed.response.usage`（含
  // `input_tokens_details.cached_tokens`），旧实现整个 `response` 只读了
  // `incomplete_details`，输出成本恒为 0。
  let usage: Record<string, unknown> | undefined
  try {
    while (true) {
      const { done, value } = await readWithIdle(reader, idleMsOf(request))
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
          // L-1：用量与输入/输出明细都在这里。
          const meta = response.usage
          if (meta !== undefined && typeof meta === 'object') {
            const raw = meta as Record<string, unknown>
            const inputDetails = (raw.input_tokens_details ?? {}) as Record<string, unknown>
            const outputDetails = (raw.output_tokens_details ?? {}) as Record<string, unknown>
            usage = {
              input_tokens: raw.input_tokens,
              output_tokens: raw.output_tokens,
              total_tokens: raw.total_tokens,
              ...(typeof inputDetails.cached_tokens === 'number' ? { prompt_cache_hit_tokens: inputDetails.cached_tokens } : {}),
              ...(typeof outputDetails.reasoning_tokens === 'number' ? { reasoning_tokens: outputDetails.reasoning_tokens } : {}),
            }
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
    await releaseBody(reader)
  }
  if (streamError !== undefined) {
    yield { type: 'finish', reason: { kind: 'error', code: 'upstream', message: streamError } }
    return
  }
  // L-1：与其余协议同形，closeAll 之后产出 usage。
  if (usage !== undefined) yield { type: 'usage', usage }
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
  const maxTokens = request.maxOutputTokens ?? (budget === undefined ? DEFAULT_ANTHROPIC_MAX_TOKENS : Math.max(DEFAULT_ANTHROPIC_MAX_TOKENS, budget + 1024))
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
  // L-1：Anthropic 把用量拆在两个事件里——`message_start.message.usage` 给输入
  // 侧（含缓存命中 / 缓存写入），`message_delta.usage` 给输出侧。旧实现只读
  // `delta.stop_reason`，两者全丢 → 这条协议的 turnCost 恒为 0，预算护栏与
  // 用量面板对它形同虚设。
  let usage: Record<string, unknown> | undefined
  try {
    while (true) {
      const { done, value } = await readWithIdle(reader, idleMsOf(request))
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
        if (type === 'message_start') {
          // L-1：输入侧用量（含 cache_read_input_tokens / cache_creation_input_tokens）。
          const message = (payload.message ?? {}) as Record<string, unknown>
          const meta = message.usage
          if (meta !== undefined && typeof meta === 'object') usage = { ...(meta as Record<string, unknown>) }
        } else if (type === 'content_block_start') {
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
          // L-1：输出侧用量。Anthropic 只在这里给 `output_tokens`，必须与
          // `message_start` 的输入侧合并，否则只剩一半。
          const meta = payload.usage
          if (meta !== undefined && typeof meta === 'object') {
            usage = { ...(usage ?? {}), ...(meta as Record<string, unknown>) }
          }
        }
        for (const chunk of assembler.drain()) yield chunk
      }
      if (request.signal?.aborted) break
    }
    assembler.closeAll()
    for (const chunk of assembler.drain()) yield chunk
  } finally {
    await releaseBody(reader)
  }
  // L-1：与 openai-completions / Gemini / Bedrock 同形，在 closeAll 之后产出 usage。
  if (usage !== undefined) yield { type: 'usage', usage }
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
    // L-2：Ollama 的输出上限在 `options.num_predict`。
    ...(request.maxOutputTokens === undefined ? {} : { options: { num_predict: request.maxOutputTokens } }),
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
  // L-1：Ollama 在 `done:true` 的末帧里给 `prompt_eval_count` / `eval_count`；
  // 旧实现只读 `done_reason`，本地模型的 token 支出完全不计。
  let usage: Record<string, unknown> | undefined
  try {
    while (true) {
      const { done, value } = await readWithIdle(reader, idleMsOf(request))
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
        if (payload.done === true) {
          if (payload.done_reason === 'length') finishReason = 'max-tokens'
          const promptEval = payload.prompt_eval_count
          const evalCount = payload.eval_count
          if (typeof promptEval === 'number' || typeof evalCount === 'number') {
            usage = {
              input_tokens: typeof promptEval === 'number' ? promptEval : 0,
              output_tokens: typeof evalCount === 'number' ? evalCount : 0,
            }
          }
        }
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
    await releaseBody(reader)
  }
  // L-1：Ollama 的 usage 只可能来自末帧，`closeAll` 之后再产出。
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: finishReason } }
}

// ------------------------------------------------------------------ 传输

type StreamOutcome =
  | { ok: true; body: ReadableStream<Uint8Array> }
  | { ok: false; code: string; message: string }

/**
 * 发起流式请求；瞬态失败时按分类重试。
 *
 * G-3 / L-5：旧实现只认 8 个状态码、固定 300ms/600ms 退避、不读 `Retry-After`。
 * 上游 429 时 300ms 后立刻重试通常仍被限流，3 次尝试在 900ms 内烧完，然后整条
 * 降级链切模型——用户看到的是「换了模型」而不是「限流了」。现在：
 *   - 按 `classifyFailure()` 分类，只重试瞬态错误（4xx 身份/参数错误不重试）；
 *   - 有界指数退避 + 对称抖动，避免并发子智能体的同步重试风暴；
 *   - 429/503 优先采纳 `Retry-After` / `x-ratelimit-reset-after`，且此时不叠加
 *     抖动（上游已经给了确定时间，再抖只会更晚）。
 */
async function runWithRetry(
  request: ChatRequest,
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<StreamOutcome> {
  const policy = normalizeRetryPolicy(request.retryPolicy)
  // L-6：整次调用共享的截止时间。每次尝试各自起表会让 5 次重试把 300ms 的
  // 总超时放大到 17s，用户点「停止」也没用。
  const totalMs = totalMsOf(request)
  const deadline = request.deadline ?? (totalMs > 0 ? nowFn() + totalMs : 0)
  let lastError: { code: string; message: string } | null = null
  for (let attempt = 0; attempt <= policy.maxRetries; attempt += 1) {
    const remaining = deadline > 0 ? deadline - nowFn() : 0
    if (deadline > 0 && remaining <= 0) {
      return {
        ok: false,
        // L-6：`TimeoutReason` 需要能区分「我们砍的」和「用户点的停止」，
        // 所以超时统一用 `LLM_TIMEOUT`（而不是泛化的 `timeout`）冒出到 finish。
        code: 'LLM_TIMEOUT',
        message: `${originOf(url)} 总超时：整次调用（含 ${attempt} 次重试）超过 ${totalMs}ms`,
      }
    }
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: requestSignal(request.signal, remaining),
      })
      if (!response.ok) {
        const text = await safeText(response)
        const failure = classifyFailure(response.status, text)
        // L-7：`code` 用语义码（`context-overflow` 等），`message` 里保留
        // `http-<status>` 与响应体前 200 字。`originOf()` 已剥掉 path 与 query，
        // 所以 Gemini 的 `?key=` 不会进日志 —— 但下面 Gemini 已改为 header 传 key，
        // 双保险。
        const kind = classifyUpstreamError(response.status, text)
        lastError = {
          code: kind,
          message: `${originOf(url)} 返回 ${response.status}（${failure}）${text.length > 0 ? `: ${text.slice(0, 200)}` : ''}`,
        }
        if (!RETRYABLE_CODES.has(failure) || attempt >= policy.maxRetries) {
          return { ok: false, ...lastError }
        }
        const retryAfter = providerRetryAfterMs(response.headers)
        if (retryAfter !== undefined && retryAfter > policy.maxDelayMs) {
          // 上游要我们等的时间超过策略上限：继续等没有意义，直接把这次失败
          // 交出去，让降级链/上层决定。
          return { ok: false, code: kind, message: `${lastError.message}（上游要求等待 ${retryAfter}ms 后重试，超过上限 ${policy.maxDelayMs}ms）` }
        }
        // 采纳上游时间时不叠加抖动；但退避也不能把整次调用拖过截止时间。
        const wait = retryAfter ?? backoffMs(policy, attempt)
        await sleepFn(deadline > 0 ? Math.min(wait, Math.max(0, deadline - nowFn())) : wait)
        continue
      }
      if (response.body === null) return { ok: false, code: 'empty-body', message: `${originOf(url)} 没有响应体` }
      return { ok: true, body: response.body }
    } catch (error) {
      if (request.signal?.aborted) {
        return { ok: false, code: 'aborted', message: 'model request aborted by caller' }
      }
      const name = error instanceof Error ? error.name : ''
      const failure: FailureCode = name === 'TimeoutError' ? 'TIMEOUT' : 'TRANSPORT'
      lastError = {
        code: failure === 'TIMEOUT' ? 'LLM_TIMEOUT' : 'transport',
        message: `${originOf(url)} 连接失败：${error instanceof Error ? error.message : String(error)}`,
      }
      if (!RETRYABLE_CODES.has(failure) || attempt >= policy.maxRetries) return { ok: false, ...lastError }
      const backoff = backoffMs(policy, attempt)
      await sleepFn(deadline > 0 ? Math.min(backoff, Math.max(0, deadline - nowFn())) : backoff)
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
  // L-7：密钥改走 `x-goog-api-key` 头。原来拼在 `?key=` 里，会进网关 / 反向
  // 代理的访问日志与任何打印完整 URL 的地方；且 `originOf()` 只剥 query 是
  // 兜底，不是保证。Gemini 官方同时支持该头，行为等价。
  const url = `${base}/v1beta/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(apiKey.length === 0 ? {} : { 'x-goog-api-key': apiKey }),
  }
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
    // L-2：`generationConfig` 同时承载思考预算与输出上限，必须合成一个键——
    // 写成两个同名 spread 时后者会整体覆盖前者，思考预算会被静默丢掉。
    ...(request.thinkingBudget === undefined || request.thinkingBudget <= 0
      ? request.maxOutputTokens === undefined
        ? {}
        : { generationConfig: { maxOutputTokens: request.maxOutputTokens } }
      : {
          generationConfig: {
            thinkingConfig: { thinkingBudget: request.thinkingBudget },
            ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
          },
        }),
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
  let usage: Record<string, unknown> | undefined
  try {
    while (true) {
      const { done, value } = await readWithIdle(reader, idleMsOf(request))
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
    await releaseBody(reader)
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
      const { done, value } = await readWithIdle(reader, idleMsOf(request))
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
    await releaseBody(reader)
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
