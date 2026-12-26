/**
 * 内置浏览器用的 HTTP 探测 / 取页（服务端）。
 *
 * 为什么需要：iframe 被 `X-Frame-Options` / `CSP frame-ancestors` 拒绝时
 * **不会触发任何事件**，渲染进程只能看到空白。服务端先替页面发一次请求，
 * 就能拿到：
 *   - 重定向后的最终 URL（`http://` 站点常 302 到 `https://`）；
 *   - 是否禁止内嵌（XFO / frame-ancestors）；
 *   - DNS / 连接 / TLS 失败（iframe 里同样表现为空白或错误页）。
 *
 * `fetchPage` 是「本地代理」兜底：把页面取回后由前端用 `srcDoc` 渲染，
 * 绕开 frame-ancestors。只允许 http(s)，限制体积 / 超时 / 重定向次数。
 */
import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import { TextDecoder } from 'node:util'

import { assertPublicUrl, isHttpUrl } from './urlGuard.js'

/** 与 Chromium 桌面版接近的 UA：部分站点对 curl / node 直接 403。 */
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Wexora/0.1'

const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024

export interface InspectResult {
  ok: boolean
  /** 归一化后的输入 URL。 */
  url: string
  /** 重定向后的最终 URL；失败时为空串。 */
  finalUrl: string
  status: number
  contentType: string
  /** 站点是否禁止被 iframe 内嵌。 */
  frameBlocked: boolean
  /** 禁止内嵌的原因（响应头原文）。 */
  frameBlockReason?: string
  /** 失败原因（DNS / 连接 / TLS / 非法协议）。 */
  error?: string
}

export interface FetchResult extends InspectResult {
  html: string
  /** 响应体超过上限被截断（此时 html 为空串）。 */
  truncated: boolean
}

interface PageResponse {
  status: number
  finalUrl: string
  headers: http.IncomingHttpHeaders
  body: Buffer
  truncated: boolean
}

/** 读取可能重复出现的响应头（Node 对 set-cookie 之外的多值头会合并）。 */
function headerOf(headers: http.IncomingHttpHeaders, name: string): string {
  const value = headers[name]
  if (value === undefined) return ''
  return Array.isArray(value) ? value.join(', ') : value
}

/** 判断响应头是否禁止 iframe 内嵌。 */
export function detectFrameBlock(headers: http.IncomingHttpHeaders): {
  blocked: boolean
  reason?: string
} {
  const xfo = headerOf(headers, 'x-frame-options').trim()
  if (xfo.length > 0) {
    const lower = xfo.toLowerCase()
    // SAMEORIGIN 同样会拦：面板页面的 origin 是 http://127.0.0.1:<port>，
    // 与目标站点不同源。
    if (lower.includes('deny') || lower.includes('sameorigin') || lower.includes('allow-from')) {
      return { blocked: true, reason: `X-Frame-Options: ${xfo}` }
    }
  }
  const csp = headerOf(headers, 'content-security-policy')
  if (csp.length > 0) {
    for (const directive of csp.split(',')) {
      const match = directive.match(/frame-ancestors\s+([^;]+)/i)
      if (match === null) continue
      const sources = match[1].trim()
      // `*` 允许任意来源；空值表示不允许任何来源。
      if (!sources.includes('*')) {
        return { blocked: true, reason: `CSP frame-ancestors ${sources || '(none)'}` }
      }
    }
  }
  return { blocked: false }
}

/** 按 content-encoding 解压响应体；未知编码原样返回。 */
function decodeBody(buffer: Buffer, encoding: string): Buffer {
  const value = encoding.trim().toLowerCase()
  try {
    if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(buffer)
    if (value === 'deflate') return zlib.inflateSync(buffer)
    if (value === 'br') return zlib.brotliDecompressSync(buffer)
  } catch {
    /* 解压失败就当原始字节 */
  }
  return buffer
}

/** 按 content-type 的 charset 解码；不支持时退回 utf-8。 */
function decodeText(buffer: Buffer, contentType: string): string {
  const match = contentType.match(/charset\s*=\s*"?([a-z0-9_-]+)"?/i)
  const charset = match?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(buffer)
  } catch {
    return new TextDecoder('utf-8').decode(buffer)
  }
}

/**
 * 发一次 GET，跟随重定向，读到响应头即返回（`readBody=false` 时立即销毁，
 * 不下载正文）。
 */
function requestPage(
  url: string,
  options: { timeoutMs: number; maxBytes: number; readBody: boolean; redirects: number },
): Promise<PageResponse> {
  return new Promise((resolve, reject) => {
    if (!isHttpUrl(url)) {
      reject(new Error('只支持 http:// 或 https:// 地址'))
      return
    }
    const target = new URL(url)
    const transport = target.protocol === 'https:' ? https : http
    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        const location = headerOf(res.headers, 'location')
        if (status >= 300 && status < 400 && location.length > 0) {
          res.resume()
          if (options.redirects >= MAX_REDIRECTS) {
            reject(new Error('重定向次数过多'))
            return
          }
          let next: string
          try {
            next = new URL(location, target).toString()
          } catch {
            reject(new Error('重定向地址无效'))
            return
          }
          if (!isHttpUrl(next)) {
            reject(new Error(`重定向到了不支持的协议：${next.slice(0, 32)}`))
            return
          }
          // 逐跳校验：公网 URL 302 到内网地址同样要拦，否则守卫可被重定向绕过。
          assertPublicUrl(new URL(next)).then(
            () =>
              resolve(
                requestPage(next, {
                  ...options,
                  redirects: options.redirects + 1,
                }),
              ),
            (error) => reject(error),
          )
          return
        }

        if (!options.readBody) {
          // 只需要响应头：立刻销毁，避免下载大文件。销毁可能触发 socket 错误，
          // 先挂空处理器，避免未捕获的 'error' 事件。
          res.on('error', () => {
            /* 已拿到响应头，忽略后续 socket 错误 */
          })
          res.destroy()
          resolve({
            status,
            finalUrl: url,
            headers: res.headers,
            body: Buffer.alloc(0),
            truncated: false,
          })
          return
        }

        const chunks: Buffer[] = []
        let total = 0
        let truncated = false
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > options.maxBytes) {
            truncated = true
            res.destroy()
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          resolve({
            status,
            finalUrl: url,
            headers: res.headers,
            body: Buffer.concat(chunks),
            truncated,
          })
        })
        res.on('error', (error) => reject(error))
        res.on('aborted', () => reject(new Error('响应中断')))
      },
    )
    req.setTimeout(options.timeoutMs, () => {
      req.destroy(new Error('请求超时'))
    })
    req.on('error', (error) => reject(error))
    req.end()
  })
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: string } | undefined)?.code
  if (typeof code === 'string' && code.length > 0) return `${message} (${code})`
  return message
}

/** 探测一个 URL：状态码 / 最终地址 / 是否禁止内嵌。不下载正文。 */
export async function inspectUrl(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<InspectResult> {
  const target = String(url ?? '').trim()
  if (!isHttpUrl(target)) {
    return {
      ok: false,
      url: target,
      finalUrl: '',
      status: 0,
      contentType: '',
      frameBlocked: false,
      error: '只支持 http:// 或 https:// 地址',
    }
  }
  try {
    // SSRF 守卫：与 fetch_url / fetch_rendered 共用 urlGuard 的判定，
    // 在任何网络动作之前拦掉内网 / 回环 / 云元数据地址。
    await assertPublicUrl(new URL(target))
    const response = await requestPage(target, {
      timeoutMs,
      maxBytes: 0,
      readBody: false,
      redirects: 0,
    })
    const contentType = headerOf(response.headers, 'content-type')
    const frame = detectFrameBlock(response.headers)
    return {
      ok: true,
      url: target,
      finalUrl: response.finalUrl,
      status: response.status,
      contentType,
      frameBlocked: frame.blocked,
      ...(frame.reason !== undefined ? { frameBlockReason: frame.reason } : {}),
    }
  } catch (error) {
    return {
      ok: false,
      url: target,
      finalUrl: '',
      status: 0,
      contentType: '',
      frameBlocked: false,
      error: describeError(error),
    }
  }
}

/** 取回一个页面（本地代理兜底）。只处理文本 / HTML。 */
export async function fetchPage(
  url: string,
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<FetchResult> {
  const target = String(url ?? '').trim()
  if (!isHttpUrl(target)) {
    return {
      ok: false,
      url: target,
      finalUrl: '',
      status: 0,
      contentType: '',
      frameBlocked: false,
      html: '',
      truncated: false,
      error: '只支持 http:// 或 https:// 地址',
    }
  }
  try {
    const timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS
    const requested = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)
      ? options.maxBytes
      : DEFAULT_MAX_BYTES
    // SSRF 守卫：与 inspectUrl 同一套判定，在任何网络动作之前执行。
    await assertPublicUrl(new URL(target))
    const response = await requestPage(target, {
      timeoutMs,
      maxBytes: Math.max(1024, Math.min(requested, 8 * 1024 * 1024)),
      readBody: true,
      redirects: 0,
    })
    const contentType = headerOf(response.headers, 'content-type')
    const frame = detectFrameBlock(response.headers)
    const isText =
      contentType.length === 0 ||
      /^(text\/|application\/(xhtml\+xml|xml|json))/i.test(contentType)
    const body = decodeBody(response.body, headerOf(response.headers, 'content-encoding'))
    return {
      ok: response.status >= 200 && response.status < 400,
      url: target,
      finalUrl: response.finalUrl,
      status: response.status,
      contentType,
      frameBlocked: frame.blocked,
      ...(frame.reason !== undefined ? { frameBlockReason: frame.reason } : {}),
      html: isText && !response.truncated ? decodeText(body, contentType) : '',
      truncated: response.truncated,
    }
  } catch (error) {
    return {
      ok: false,
      url: target,
      finalUrl: '',
      status: 0,
      contentType: '',
      frameBlocked: false,
      html: '',
      truncated: false,
      error: describeError(error),
    }
  }
}
