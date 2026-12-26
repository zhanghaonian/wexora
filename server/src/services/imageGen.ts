/**
 * 文生图 / 参考图编辑（P7-15 增强版）。
 *
 * 支持：
 *   - OpenAI Images API（gpt-image / dall-e / 兼容端点）与 `/images/edits` 参考图编辑；
 *   - Gemini 原生图像模型（gemini-*-image 等 generateContent + inlineData，支持参考图）；
 *   - 凭据自动解析：显式传入 → WEXORA_IMAGE_API_KEY / OPENAI_API_KEY → 图像专用设置 → 已配置的 LLM 提供方；
 *   - 多图生成、透明背景、负向提示词、重试与超时、SSRF 下载守卫与魔数识别格式。
 */
import fs from 'node:fs'
import path from 'node:path'
import { assertToolNetworkTarget } from './networkPolicy.js'
import { detectImageMeta } from '../utils/imageMeta.js'

export interface ImageGenResult {
  ok: boolean
  path: string
  paths?: string[]
  mimeType?: string
  width?: number
  height?: number
  bytes?: number
  provider?: 'openai' | 'gemini'
  model?: string
  revisedPrompt?: string
  error?: string
}

export interface ImageGenInput {
  prompt: string
  path: string
  apiKey?: string
  url?: string
  model?: string
  size?: string
  quality?: string
  background?: string
  outputFormat?: 'png' | 'jpeg' | 'webp'
  style?: string
  negativePrompt?: string
  count?: number
  referencePaths?: string[]
  maskPath?: string
  provider?: 'auto' | 'openai' | 'gemini'
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ImageCredentialResolver {
  credentials?: { resolve(ref: string): string | undefined }
  llm?: {
    resolveRoute(provider: string): {
      api: string
      baseURL: string
      apiKey?: string
      models?: Array<{ id: string }>
    }
  }
  settingsValue?: (ns: string) => unknown
}

interface ResolvedImageBackend {
  kind: 'openai' | 'gemini'
  baseURL: string
  apiKey: string
  model: string
}

interface StoredProviderShape {
  apiKeyEnv?: string
  baseURL?: string
  api?: string
  models?: Array<{ id?: string } | string>
}

const IMAGE_MODEL_RE = /(?:gpt-image|dall-e|gemini[^\s/]*image|imagen|flux|seedream|seededit|doubao[^\s/]*image|cogview|kolors|wanx[^\s/]*image)/i

function looksLikeImageModel(model: string): boolean {
  return IMAGE_MODEL_RE.test(model)
}

function cleanBaseURL(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

export function openaiImageEndpoint(baseURL: string, edits = false): string {
  const target = edits ? 'images/edits' : 'images/generations'
  const raw = cleanBaseURL(baseURL || 'https://api.openai.com/v1')
  const [withoutHash] = raw.split('#')
  const qIndex = withoutHash.indexOf('?')
  const pathPart = (qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash).replace(/\/+$/, '')
  const query = qIndex >= 0 ? withoutHash.slice(qIndex) : ''
  if (/\/images\/(generations|edits)$/i.test(pathPart)) {
    return `${pathPart.replace(/\/images\/(generations|edits)$/i, `/${target}`)}${query}`
  }
  const trimmed = pathPart.replace(/\/(?:chat\/completions|completions|responses)$/i, '')
  if (/\/openai\/deployments\/[^/]+$/i.test(trimmed)) {
    return `${trimmed}/${target}${query.length > 0 ? query : '?api-version=2024-02-01'}`
  }
  return `${trimmed}/${target}${query}`
}

export function geminiGenerateContentEndpoint(baseURL: string, model: string): string {
  const raw = cleanBaseURL(baseURL || 'https://generativelanguage.googleapis.com/v1beta')
  if (/:generateContent/i.test(raw)) {
    return raw.replace(/:generateContent.*$/i, (suffix) => suffix).replace(/models\/[^/:]+:/i, `models/${encodeURIComponent(model)}:`)
  }
  const [noQuery] = raw.split('?')
  const clean = noQuery.replace(/\/models\/[^/]+$/i, '')
  const base = /\/v1(?:beta)?$/i.test(clean) ? clean : `${clean}/v1beta`
  return `${base}/models/${encodeURIComponent(model)}:generateContent`
}

function inferKind(input: ImageGenInput, baseURL: string, model: string): 'openai' | 'gemini' {
  if (input.provider === 'openai' || input.provider === 'gemini') return input.provider
  const lowerUrl = baseURL.toLowerCase()
  if (lowerUrl.includes('generativelanguage.googleapis.com') || lowerUrl.includes('/v1beta/models/')) return 'gemini'
  if (/^gemini-.*image|^imagen-/i.test(model)) return 'gemini'
  return 'openai'
}

/** 综合环境变量、图像设置、已保存凭据与 LLM 提供方，选出可用的图像后端。 */
export function resolveImageBackend(
  input: ImageGenInput,
  sources: ImageCredentialResolver,
): ResolvedImageBackend | { error: string } {
  const envImageKey =
    process.env['WEXORA_IMAGE_API_KEY'] ??
    sources.credentials?.resolve('WEXORA_IMAGE_API_KEY')
  const envOpenAiKey = process.env['OPENAI_API_KEY'] ?? sources.credentials?.resolve('OPENAI_API_KEY')
  const envUrl = input.url ?? process.env['WEXORA_IMAGE_URL']

  let imageSettings: { provider?: string; model?: string; baseURL?: string; apiKeyEnv?: string } = {}
  try {
    const raw = sources.settingsValue?.('image-generation')
    if (raw !== null && typeof raw === 'object') imageSettings = raw as typeof imageSettings
  } catch {
    /* 设置命名空间未注册 */
  }

  // 1. 显式 API Key / URL 覆盖（保持旧行为）。
  if (input.apiKey !== undefined && input.apiKey.length > 0) {
    const baseURL = envUrl ?? 'https://api.openai.com/v1'
    const model = input.model ?? 'gpt-image-1'
    return { kind: inferKind(input, baseURL, model), baseURL, apiKey: input.apiKey, model }
  }

  // 2. 图像专用设置（指定 provider + apiKeyEnv 或直接模型名）。
  const requestedProvider = imageSettings.provider ?? process.env['WEXORA_IMAGE_PROVIDER']
  const preferredModel = input.model ?? imageSettings.model ?? process.env['WEXORA_IMAGE_MODEL']

  const tryProviderRoute = (providerId: string): ResolvedImageBackend | undefined => {
    if (sources.llm === undefined || providerId.trim() === '') return undefined
    try {
      const route = sources.llm.resolveRoute(providerId)
      if (route.apiKey === undefined || route.apiKey.length === 0) return undefined
      if (imageSettings.apiKeyEnv !== undefined) {
        const overrideKey = sources.credentials?.resolve(imageSettings.apiKeyEnv)
        if (overrideKey !== undefined) route.apiKey = overrideKey
      }
      const models = (route.models ?? []).map((m) => m.id)
      const kind = inferKind(input, route.baseURL, preferredModel ?? '')
      const model =
        preferredModel ??
        models.find((id) => kind === 'gemini' ? /gemini.*image/i.test(id) : IMAGE_MODEL_RE.test(id)) ??
        (kind === 'gemini' ? 'gemini-2.5-flash-image' : 'gpt-image-1')
      return { kind, baseURL: route.baseURL, apiKey: route.apiKey, model }
    } catch {
      return undefined
    }
  }

  if (requestedProvider !== undefined && requestedProvider.trim() !== '') {
    const fromRoute = tryProviderRoute(requestedProvider.trim())
    if (fromRoute !== undefined) return fromRoute
  }

  // 3. 环境变量密钥。
  if (envImageKey !== undefined && envImageKey.length > 0) {
    const baseURL = imageSettings.baseURL ?? envUrl ?? 'https://api.openai.com/v1'
    const model = preferredModel ?? 'gpt-image-1'
    return { kind: inferKind(input, baseURL, model), baseURL, apiKey: envImageKey, model }
  }
  if (envOpenAiKey !== undefined && envOpenAiKey.length > 0) {
    const baseURL = imageSettings.baseURL ?? envUrl ?? 'https://api.openai.com/v1'
    const model = preferredModel ?? 'gpt-image-1'
    return { kind: 'openai', baseURL, apiKey: envOpenAiKey, model }
  }

  // 4. 已配置的 LLM 提供方：优先含图像模型的 route，再退 OpenAI / Gemini 已配置密钥。
  if (sources.llm !== undefined) {
    const storedRaw = sources.settingsValue?.('llm-pi-ai') as { providers?: Record<string, StoredProviderShape> } | undefined
    const stored = storedRaw?.providers ?? {}
    const providerIds = Array.from(new Set([...Object.keys(stored), 'openai', 'gemini']))
    const candidates: ResolvedImageBackend[] = []
    for (const id of providerIds) {
      try {
        const route = sources.llm.resolveRoute(id)
        if (route.apiKey === undefined || route.apiKey.length === 0) continue
        const routeModels = (route.models ?? []).map((m) => m.id)
        const modelList = routeModels.length > 0 ? routeModels : (stored[id]?.models ?? []).map((m) => typeof m === 'string' ? m : String(m.id ?? ''))
        const imageModel = modelList.find((m) => looksLikeImageModel(m))
        if (preferredModel !== undefined || imageModel !== undefined) {
          const model = preferredModel ?? imageModel as string
          candidates.push({ kind: inferKind(input, route.baseURL, model), baseURL: route.baseURL, apiKey: route.apiKey, model })
        }
      } catch {
        /* 跳过不可解析的 provider */
      }
    }
    if (candidates.length > 0) {
      const gemini = candidates.find((c) => c.kind === 'gemini' && preferredModel !== undefined && /^gemini/i.test(preferredModel))
      if (gemini !== undefined) return gemini
      return candidates[0]!
    }
    const openAiRoute = tryProviderRoute('openai')
    if (openAiRoute !== undefined && (preferredModel === undefined || openAiRoute.kind === 'openai')) return openAiRoute
    const geminiRoute = tryProviderRoute('gemini')
    if (geminiRoute !== undefined) return geminiRoute
  }

  return {
    error:
      '未找到可用的图像生成凭据。请在「模型」设置中配置 OpenAI 或 Gemini API Key，或设置环境变量 WEXORA_IMAGE_API_KEY / OPENAI_API_KEY（也可通过设置命名空间 image-generation 指定 provider 与 model）',
  }
}

function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`图像生成超时（${timeoutMs}ms）`)), timeoutMs)
  timer.unref?.()
  const onAbort = (): void => controller.abort(external?.reason)
  if (external !== undefined) {
    if (external.aborted) controller.abort(external.reason)
    else external.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

async function fetchWithRetry(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal, retries = 2): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const { signal: combined, cleanup } = combineSignals(timeoutMs, signal)
    try {
      const response = await fetch(url, { ...init, signal: combined })
      cleanup()
      if ((response.status === 429 || response.status === 408 || response.status >= 500) && attempt < retries) {
        const retryAfter = Number(response.headers.get('retry-after') ?? 0)
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 900 * 2 ** attempt + Math.random() * 250
        await new Promise((r) => setTimeout(r, Math.min(10_000, delayMs)))
        continue
      }
      return response
    } catch (error) {
      cleanup()
      lastError = error
      if (signal?.aborted === true) throw error
      if (attempt < retries) await new Promise((r) => setTimeout(r, 800 * 2 ** attempt))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function sizeToAspectRatio(size: string | undefined): string | undefined {
  if (size === undefined) return undefined
  const map: Record<string, string> = {
    '1024x1024': '1:1',
    '1536x1024': '3:2',
    '1024x1536': '2:3',
    '1792x1024': '16:9',
    '1024x1792': '9:16',
    '1280x720': '16:9',
    '720x1280': '9:16',
    '1344x768': '16:9',
  }
  return map[size.toLowerCase()]
}

function uniqueImagePath(firstPath: string, index: number, ext: string): string {
  if (index === 0) return firstPath
  const dir = path.dirname(firstPath)
  const parsed = path.parse(firstPath)
  return path.join(dir, `${parsed.name}-${index + 1}${ext || parsed.ext || '.png'}`)
}

async function generateOpenAiImages(
  backend: ResolvedImageBackend,
  input: ImageGenInput,
  prompt: string,
  count: number,
): Promise<{ images: Array<{ bytes: Buffer }>; revisedPrompt?: string }> {
  const timeoutMs = Math.max(10_000, Math.min(300_000, input.timeoutMs ?? 180_000))
  const hasRefs = (input.referencePaths?.length ?? 0) > 0
  const model = backend.model
  const isGptImage = /^gpt-image-/i.test(model)
  const headers: Record<string, string> = {
    authorization: `Bearer ${backend.apiKey}`,
  }
  // 兼容部分网关要求的 OpenAI-Organization 环境变量。
  if (process.env['OPENAI_ORG_ID']) headers['OpenAI-Organization'] = process.env['OPENAI_ORG_ID']

  let body: NonNullable<RequestInit['body']>
  let url: string
  if (hasRefs) {
    const form = new FormData()
    form.append('model', model)
    form.append('prompt', prompt)
    form.append('n', String(count))
    if (input.size !== undefined && input.size !== '') form.append('size', input.size)
    if (input.quality !== undefined && input.quality !== '') form.append('quality', input.quality)
    if (input.background !== undefined && input.background !== '') form.append('background', input.background)
    for (const ref of input.referencePaths ?? []) {
      const buf = fs.readFileSync(ref)
      const meta = detectImageMeta(buf)
      const safeExt = meta.ext === 'jpg' ? 'png' : meta.ext
      // OpenAI 图像编辑要求 png/jpg/webp；原样发送并由服务端校验格式。
      form.append('image', new Blob([new Uint8Array(buf)], { type: meta.mimeType }), `reference.${safeExt}`)
    }
    if (input.maskPath !== undefined && input.maskPath !== '') {
      const mask = fs.readFileSync(input.maskPath)
      form.append('mask', new Blob([new Uint8Array(mask)], { type: detectImageMeta(mask).mimeType }), 'mask.png')
    }
    if (input.url !== undefined && input.url.length > 0) {
      url = /\/generations(\?|$)/i.test(input.url) ? input.url.replace(/\/generations(\?|$)/i, '/edits$1') : input.url
    } else {
      url = openaiImageEndpoint(backend.baseURL, true)
    }
    body = form
    // FormData 的 Content-Type boundary 由 fetch 自动生成。
  } else {
    const payload: Record<string, unknown> = { model, prompt, n: count }
    if (input.size !== undefined && input.size !== '') payload.size = input.size
    else payload.size = '1024x1024'
    // gpt-image-1 不支持 response_format 参数（固定返回 b64_json），dall-e 默认返回 URL，显式请求 b64。
    if (!isGptImage) payload.response_format = 'b64_json'
    if (input.quality !== undefined && input.quality !== '') payload.quality = input.quality
    if (input.background !== undefined && input.background !== '' && isGptImage) payload.background = input.background
    if (input.outputFormat !== undefined && isGptImage) payload.output_format = input.outputFormat
    if (input.style !== undefined && input.style !== '' && /^dall-e-3/i.test(model)) payload.style = input.style
    url = input.url !== undefined && input.url.length > 0 ? input.url : openaiImageEndpoint(backend.baseURL, false)
    headers['content-type'] = 'application/json'
    body = JSON.stringify(payload)
  }

  const checkedUrl = await assertToolNetworkTarget(url, { allowLoopback: true })
  const images: Array<{ bytes: Buffer }> = []
  let revised: string | undefined
  // 部分兼容网关忽略 n 或单次只回 1 张：未凑够 count 时按剩余张数补请求（最多 count+1 轮）。
  const maxRounds = count + 1
  for (let round = 0; round < maxRounds && images.length < count; round += 1) {
    const remaining = count - images.length
    const requestBody = hasRefs
      ? body
      : JSON.stringify({ ...(JSON.parse(body as string) as Record<string, unknown>), n: remaining })
    const response = await fetchWithRetry(checkedUrl.toString(), { method: 'POST', headers, body: requestBody }, timeoutMs, input.signal)
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${extractErrorMessage(text).slice(0, 500)}`)
    }
    let payload: { data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }> }
    try {
      payload = JSON.parse(text) as typeof payload
    } catch {
      throw new Error(`图像接口返回非 JSON 内容：${text.slice(0, 200)}`)
    }
    const items = payload.data ?? []
    if (items.length === 0) break
    if (revised === undefined && typeof items[0]?.revised_prompt === 'string') revised = items[0].revised_prompt

    for (const item of items.slice(0, remaining)) {
      if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
        const clean = item.b64_json.replace(/^data:image\/[^;]+;base64,/, '')
        images.push({ bytes: Buffer.from(clean, 'base64') })
      } else if (typeof item.url === 'string' && item.url.length > 0) {
        const imgResponse = await fetchDownloadWithGuard(item.url, 60_000, input.signal)
        if (!imgResponse.ok) throw new Error(`下载生成图像失败：HTTP ${imgResponse.status}`)
        const arrayBuffer = await imgResponse.arrayBuffer()
        if (arrayBuffer.byteLength > 50 * 1024 * 1024) throw new Error('下载的图像超过 50MB 上限')
        images.push({ bytes: Buffer.from(arrayBuffer) })
      }
    }
  }
  if (images.length === 0) throw new Error('图像接口未返回可用图像数据（data 为空或缺少 b64_json / url）')
  return { images, ...(revised !== undefined ? { revisedPrompt: revised } : {}) }
}

async function generateGeminiImages(
  backend: ResolvedImageBackend,
  input: ImageGenInput,
  prompt: string,
  count: number,
): Promise<{ images: Array<{ bytes: Buffer }>; revisedPrompt?: string }> {
  const timeoutMs = Math.max(10_000, Math.min(300_000, input.timeoutMs ?? 180_000))
  const url = geminiGenerateContentEndpoint(backend.baseURL, backend.model)
  const parts: Array<Record<string, unknown>> = [{ text: prompt }]
  for (const ref of (input.referencePaths ?? []).slice(0, 6)) {
    const buf = fs.readFileSync(ref)
    parts.push({ inlineData: { mimeType: detectImageMeta(buf).mimeType, data: buf.toString('base64') } })
  }
  const aspectRatio = sizeToAspectRatio(input.size)
  const generationConfig: Record<string, unknown> = {
    responseModalities: ['TEXT', 'IMAGE'],
    ...(aspectRatio !== undefined ? { imageConfig: { aspectRatio } } : {}),
  }

  // 原生 Gemini 一次通常返回 1 张图；count > 1 时并行请求。
  const jobs = Array.from({ length: count }, async () => {
    const checkedUrl = await assertToolNetworkTarget(url, { allowLoopback: true })
    const response = await fetchWithRetry(
      checkedUrl.toString(),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': backend.apiKey,
          authorization: `Bearer ${backend.apiKey}`,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig,
        }),
      },
      timeoutMs,
      input.signal,
      1,
    )
    const text = await response.text()
    if (!response.ok) throw new Error(`Gemini HTTP ${response.status}: ${extractErrorMessage(text).slice(0, 500)}`)
    const data = JSON.parse(text) as {
      candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string }; inline_data?: { data?: string } }> } }>
      promptFeedback?: { blockReason?: string }
    }
    const out: Buffer[] = []
    for (const candidate of data.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        const b64 = part.inlineData?.data ?? part.inline_data?.data
        if (typeof b64 === 'string' && b64.length > 0) out.push(Buffer.from(b64, 'base64'))
      }
    }
    if (out.length === 0) {
      throw new Error(`Gemini 响应未包含图像数据${data.promptFeedback?.blockReason !== undefined ? `（${data.promptFeedback.blockReason}）` : ''}`)
    }
    return out.map((bytes) => ({ bytes }))
  })
  const groups = await Promise.all(jobs)
  return { images: groups.flat() }
}

async function fetchDownloadWithGuard(rawUrl: string, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  let current = rawUrl
  for (let hop = 0; hop <= 4; hop += 1) {
    const checked = await assertToolNetworkTarget(current, { allowLoopback: true })
    const response = await fetchWithRetry(checked.toString(), { method: 'GET', redirect: 'manual' }, timeoutMs, signal, 1)
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (location === null) return response
      current = new URL(location, checked).toString()
      continue
    }
    return response
  }
  throw new Error('图片下载重定向次数过多')
}

function extractErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
    if (typeof parsed.error === 'object' && parsed.error !== null && typeof parsed.error.message === 'string') {
      return parsed.error.message
    }
    if (typeof parsed.error === 'string') return parsed.error
    if (typeof parsed.message === 'string') return parsed.message
  } catch {
    /* 非 JSON */
  }
  return text
}

export async function generateImage(
  input: ImageGenInput,
  sources: ImageCredentialResolver = {},
): Promise<ImageGenResult> {
  const promptRaw = String(input.prompt ?? '').trim()
  if (promptRaw.length === 0) return { ok: false, path: input.path, error: 'prompt is required' }
  if (typeof input.path !== 'string' || input.path.trim().length === 0) {
    return { ok: false, path: String(input.path ?? ''), error: 'path is required' }
  }
  const prompt = input.negativePrompt !== undefined && input.negativePrompt.trim() !== ''
    ? `${promptRaw}\n\nAvoid: ${input.negativePrompt.trim()}`
    : promptRaw
  const count = Math.max(1, Math.min(4, Math.round(input.count ?? 1)))

  for (const ref of [...(input.referencePaths ?? []), ...(input.maskPath !== undefined && input.maskPath !== '' ? [input.maskPath] : [])]) {
    if (!fs.existsSync(ref) || !fs.statSync(ref).isFile()) {
      return { ok: false, path: input.path, error: `参考图 / 蒙版文件不存在：${ref}` }
    }
  }

  let backend: ResolvedImageBackend | { error: string }
  if (input.url !== undefined && input.url.length > 0 && (input.apiKey !== undefined || process.env['WEXORA_IMAGE_API_KEY'] !== undefined || process.env['OPENAI_API_KEY'] !== undefined)) {
    const key = (input.apiKey ?? process.env['WEXORA_IMAGE_API_KEY'] ?? process.env['OPENAI_API_KEY']) as string
    backend = { kind: inferKind(input, input.url, input.model ?? 'gpt-image-1'), baseURL: input.url, apiKey: key, model: input.model ?? 'gpt-image-1' }
  } else {
    backend = resolveImageBackend(input, sources)
  }
  if ('error' in backend) return { ok: false, path: input.path, error: backend.error }

  try {
    const result =
      backend.kind === 'gemini'
        ? await generateGeminiImages(backend, input, prompt, count)
        : await generateOpenAiImages(backend, input, prompt, count)

    const paths: string[] = []
    let firstMeta: ReturnType<typeof detectImageMeta> | undefined
    let firstBytes = 0
    result.images.forEach((item, index) => {
      const meta = detectImageMeta(item.bytes, input.outputFormat === 'jpeg' ? 'image/jpeg' : input.outputFormat === 'webp' ? 'image/webp' : 'image/png')
      const target = uniqueImagePath(path.resolve(input.path), index, `.${meta.ext}`)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, item.bytes)
      paths.push(target)
      if (index === 0) {
        firstMeta = meta
        firstBytes = item.bytes.length
      }
    })

    return {
      ok: true,
      path: paths[0] ?? input.path,
      paths,
      ...(firstMeta === undefined ? {} : { mimeType: firstMeta.mimeType, width: firstMeta.width, height: firstMeta.height }),
      bytes: firstBytes,
      provider: backend.kind,
      model: backend.model,
      ...(result.revisedPrompt !== undefined ? { revisedPrompt: result.revisedPrompt } : {}),
    }
  } catch (error) {
    return {
      ok: false,
      path: input.path,
      provider: backend.kind,
      model: backend.model,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
