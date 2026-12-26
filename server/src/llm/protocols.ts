/**
 * LLM 发现协议：把各家「模型清单端点」归一成 DiscoveredModelView。
 *
 * 覆盖协议：
 *   - openai-completions / openai-responses：`GET {baseURL}/models`
 *   - anthropic-messages：`GET {baseURL}/v1/models`（x-api-key + anthropic-version）
 *   - ollama：`GET {origin}/api/tags`
 *
 * 关键差异（对齐 pi-ai 与 alpha 的 model_catalog）：
 *   - pi-ai 只对 openai-* 开放列表；anthropic-messages 需要自己发现，
 *     这正是 Wexora 设置页报「has no model listing this build can read」的根因。
 *   - LongCat 这类网关把 OpenAI 兼容挂在 `/openai`、Anthropic 兼容挂在 `/anthropic`，
 *     路径要按协议补 `/v1/models` / `/models`，因此这里按候选列表逐个尝试。
 */

import { signSigV4 } from './sigv4.js'

export interface DiscoverRequest {
  settingsNs: string
  provider?: string
  baseURL?: string
  api?: string
  apiKey?: string
}

export interface DiscoveredModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

export interface DiscoverResult {
  ok: boolean
  models: DiscoveredModel[]
  source?: string
  error?: string
}

const DEFAULT_TIMEOUT_MS = 20_000

/** 去掉末尾斜杠。 */
function trimSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/** 把 baseURL 补成 chat 地址（anthropic-messages / ollama 需要 /v1）。 */
export function chatBaseURL(protocol: string, baseURL: string): string {
  const base = trimSlash(baseURL)
  if (base.length === 0) return base
  if ((protocol === 'ollama' || protocol === 'anthropic-messages') && !base.endsWith('/v1')) {
    return `${base}/v1`
  }
  return base
}

/** 候选模型清单 URL，按顺序尝试。 */
export function listingURLs(protocol: string, baseURL: string, apiKey?: string): string[] {
  const base = trimSlash(baseURL)
  if (base.length === 0) return []
  if (protocol === 'azure-openai') {
    const apiVersion = process.env.WEXORA_AZURE_API_VERSION ?? '2024-10-21'
    const root = base.endsWith('/openai') ? base : `${base}/openai`
    return [`${root}/models?api-version=${encodeURIComponent(apiVersion)}`]
  }
  if (protocol === 'gemini-generateContent') {
    const root = base.endsWith('/v1beta') ? base : `${base}/v1beta`
    const keyParam = apiKey !== undefined && apiKey.length > 0 ? `?key=${encodeURIComponent(apiKey)}` : ''
    return [`${root}/models${keyParam}`]
  }
  if (protocol === 'bedrock-converse') {
    return [`${base}/model-summary`]
  }
  if (protocol === 'ollama') {
    const origin = originOf(base)
    return [`${origin}/api/tags`]
  }
  if (protocol === 'anthropic-messages') {
    // 清单与 chat 同基路径：/anthropic/v1/models（LongCat）或 /v1/models（官方）。
    const root = base.endsWith('/v1') ? trimSlash(base.slice(0, -3)) : base
    return [`${root}/v1/models`, `${root}/models`]
  }
  // openai-completions / openai-responses
  const urls = [`${base}/models`]
  if (base.endsWith('/v1')) urls.push(`${trimSlash(base.slice(0, -3))}/models`)
  return urls
}

function originOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return trimSlash(url)
  }
}

/** 请求头：按协议选认证头名称。 */
function headers(protocol: string, apiKey: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (protocol === 'azure-openai') {
    if (apiKey !== undefined && apiKey.length > 0) headers['api-key'] = apiKey
    return headers
  }
  if (apiKey !== undefined && apiKey.length > 0) {
    if (protocol === 'anthropic-messages') {
      headers['x-api-key'] = apiKey
      headers['anthropic-version'] = '2023-06-01'
    } else {
      headers.authorization = `Bearer ${apiKey}`
    }
  }
  return headers
}

/** 把各家返回归一成模型列表。 */
export function parseModels(payload: unknown, source: string): DiscoveredModel[] {
  let raw: unknown = payload
  if (isPlainObject(payload)) {
    const record = payload as Record<string, unknown>
    raw = record.data ?? record.models ?? record.modelSummaries ?? record.model_list ?? record.data
  }
  if (isPlainObject(raw)) {
    const record = raw as Record<string, unknown>
    raw = record.models ?? record.data ?? []
  }
  if (!Array.isArray(raw)) return []

  const models: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (id.length === 0 || seen.has(id)) continue
      seen.add(id)
      models.push({ id, name: id })
      continue
    }
    if (!isPlainObject(item)) continue
    const record = item as Record<string, unknown>
    const rawId = String(
      record.id ?? record.model ?? record.name ?? record.modelId ?? record.model_id ?? record.model_name ?? '',
    ).trim()
    const id = rawId.startsWith('models/') ? rawId.slice('models/'.length) : rawId
    if (id.length === 0 || seen.has(id)) continue
    const nameValue = record.display_name ?? record.displayName ?? record.modelName ?? record.name
    const name = typeof nameValue === 'string' && nameValue.length > 0 ? nameValue : undefined
    const contextWindow = numberField(record, ['context_window', 'contextWindow', 'max_context_window', 'context_length', 'inputTokenLimit'])
    const maxTokens = numberField(record, ['max_tokens', 'maxTokens', 'max_output_tokens', 'outputTokenLimit'])
    seen.add(id)
    models.push({
      id,
      ...(name === undefined ? {} : { name }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
  }
  void source
  return models
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 合并超时与外部取消信号。 */
function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  const timer = setTimeout(onAbort, timeoutMs)
  if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
  controller.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
    { once: true },
  )
  return controller.signal
}

/** 探测一次端点，返回归一结果或错误文本。 */
async function probe(url: string, protocol: string, apiKey: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: true; models: DiscoveredModel[] } | { ok: false; error: string }> {
  const safeUrl = url.replace(/([?&]key=)[^&]+/g, '$1***')
  let response: Response
  let reqHeaders = headers(protocol, apiKey)
  if (protocol === 'bedrock-converse') {
    const accessKey = process.env.AWS_ACCESS_KEY_ID
    const secretKey = process.env.AWS_SECRET_ACCESS_KEY
    if (accessKey !== undefined && secretKey !== undefined && url.includes('amazonaws.com')) {
      reqHeaders = signSigV4({
        method: 'GET',
        url,
        body: '',
        region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1',
        service: 'bedrock',
        accessKey,
        secretKey,
        ...(process.env.AWS_SESSION_TOKEN === undefined ? {} : { sessionToken: process.env.AWS_SESSION_TOKEN }),
      })
    }
  }
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: reqHeaders,
      signal: combinedSignal(timeoutMs, signal),
    })
  } catch (error) {
    if (signal?.aborted) return { ok: false, error: 'model discovery aborted by caller' }
    return { ok: false, error: `${safeUrl}: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: `${safeUrl} 返回 ${response.status}，密钥可能被拒绝` }
  }
  if (!response.ok) {
    const text = await safeText(response)
    return { ok: false, error: `${safeUrl} 返回 ${response.status}${text.length > 0 ? `: ${text.slice(0, 160)}` : ''}` }
  }
  const text = await safeText(response)
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return { ok: false, error: `${safeUrl} 返回的不是 JSON` }
  }
  const models = parseModels(payload, url)
  if (models.length === 0) return { ok: false, error: `${safeUrl} 未返回可用模型` }
  return { ok: true, models }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/** 按候选 URL 依次发现，命中即返回。 */
export async function discover(request: DiscoverRequest, timeoutMs = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<DiscoverResult> {
  const baseURL = request.baseURL?.trim() ?? ''
  if (baseURL.length === 0) {
    return { ok: false, models: [], error: '请先填写 API 地址' }
  }
  const protocol = request.api ?? 'openai-completions'
  const urls = listingURLs(protocol, baseURL, request.apiKey)
  if (urls.length === 0) {
    return { ok: false, models: [], error: `协议 "${protocol}" 没有可用的模型清单端点` }
  }
  const errors: string[] = []
  for (const url of urls) {
    const result = await probe(url, protocol, request.apiKey, timeoutMs, signal)
    if (result.ok) {
      return { ok: true, models: result.models, source: url }
    }
    errors.push(result.error)
  }
  return { ok: false, models: [], error: errors.slice(-3).join('；') || '未获取到模型列表' }
}

/** 协议是否支持「运行时发现」。不支持时设置页应引导手动登记。 */
export function isListable(protocol: string): boolean {
  return (
    protocol === 'openai-completions' ||
    protocol === 'openai-responses' ||
    protocol === 'anthropic-messages' ||
    protocol === 'ollama' ||
    protocol === 'azure-openai' ||
    protocol === 'gemini-generateContent' ||
    protocol === 'bedrock-converse'
  )
}
