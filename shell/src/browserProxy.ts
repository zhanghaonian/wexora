/**
 * 内置浏览器的反向代理（主进程）。
 *
 * 为什么需要：很多站点（MinIO Console、Grafana、Jupyter…）带
 * `X-Frame-Options: DENY` 或 `CSP frame-ancestors 'none'`，iframe 直连一定
 * 空白。`srcDoc` 方案又会让页面跑在 opaque origin 上，SPA 访问
 * `localStorage` / `cookie` 直接抛 SecurityError，页面白屏。
 *
 * 这里起一个**独立端口**的 HTTP 代理：
 *   - 页面跑在代理源上（不是应用源），所以 XFO / frame-ancestors 不生效，
 *     同时不能读写应用的 DOM / `/api`；
 *   - 代理源是真实 origin，`localStorage` / `cookie` 可用；
 *   - 页面路径保持 `/`（`/page` 取页后 302 到 `/`），SPA 的 router basename
 *     与直连一致；相对 / 绝对路径都转发回目标站，API 调用同源，不受 CORS 限制。
 *
 * 只监听 127.0.0.1，端口随机。
 */
import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'

const MAX_REDIRECTS = 5
const TIMEOUT_MS = 15_000
const COOKIE_NAME = 'wexora_proxy'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Wexora/0.1'

interface PageResponse {
  status: number
  finalUrl: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

interface Session {
  origin: string
  /** 取页时拿到的 HTML（已解压）；`/` 直接复用，避免二次请求。 */
  html: string
  createdAt: number
}

function requestPage(url: string, redirects = 0): Promise<PageResponse> {
  return new Promise((resolve, reject) => {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      reject(new Error('无效的地址'))
      return
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error('只支持 http:// 或 https://'))
      return
    }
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
          // 不声明压缩：代理不转发 content-encoding，压缩体会让浏览器解析失败。
          'accept-encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        const location = res.headers.location
        if (status >= 300 && status < 400 && location !== undefined && redirects < MAX_REDIRECTS) {
          res.resume()
          let next: string
          try {
            next = new URL(location, target).toString()
          } catch {
            reject(new Error('重定向地址无效'))
            return
          }
          resolve(requestPage(next, redirects + 1))
          return
        }
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status,
            finalUrl: target.toString(),
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        )
        res.on('error', reject)
      },
    )
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
    req.end()
  })
}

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

/**
 * 改写 HTML：
 *   - 删掉页面自带的 `<base>`（浏览器只用第一个，留着相对资源会落到代理根）；
 *   - 注入 `<base href="/">`，让页面路径 / basename 与直连一致；
 *   - 删掉 meta CSP（目标站的 CSP 会拦代理源）。
 */
function rewriteHtml(html: string): string {
  let out = html.replace(/<base\b[^>]*>/gi, '')
  out = out.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '')
  const tag = '<base href="/">'
  const head = out.match(/<head[^>]*>/i)
  if (head !== null && head[0] !== undefined) return out.replace(head[0], `${head[0]}${tag}`)
  const htmlTag = out.match(/<html[^>]*>/i)
  if (htmlTag !== null && htmlTag[0] !== undefined) return out.replace(htmlTag[0], `${htmlTag[0]}${tag}`)
  return `${tag}${out}`
}

/** 把请求转发到目标源；剥掉 XFO / CSP，保留 cookie / 认证头。 */
function forward(target: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  void (async () => {
    try {
      const url = new URL(target)
      const transport = url.protocol === 'https:' ? https : http
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue
        // 不要向上游声明压缩：代理不转发 content-encoding，若上游仍压缩，
        // 浏览器拿到的是 gzip 字节，JS/CSS 会解析失败（白屏）。
        if (key === 'host' || key === 'connection' || key === 'accept-encoding') continue
        headers[key] = Array.isArray(value) ? value.join(', ') : value
      }
      const upstream = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: req.method ?? 'GET',
          headers,
        },
        (upstreamRes) => {
          const outHeaders: Record<string, string | string[]> = {}
          for (const [key, value] of Object.entries(upstreamRes.headers)) {
            if (value === undefined) continue
            if (key === 'content-encoding' || key === 'content-length' || key === 'transfer-encoding') continue
            if (
              key === 'x-frame-options' ||
              key === 'content-security-policy' ||
              key === 'content-security-policy-report-only'
            ) {
              continue
            }
            outHeaders[key] = value
          }
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
          // 上游若仍返回压缩体（忽略 accept-encoding），这里解压后再给浏览器。
          const encoding = String(upstreamRes.headers['content-encoding'] ?? '').trim().toLowerCase()
          const decoder =
            encoding === 'gzip' || encoding === 'x-gzip'
              ? zlib.createGunzip()
              : encoding === 'deflate'
                ? zlib.createInflate()
                : encoding === 'br'
                  ? zlib.createBrotliDecompress()
                  : null
          if (decoder !== null) {
            upstreamRes.on('error', () => {
              if (!res.headersSent) res.writeHead(502)
              res.end()
            })
            upstreamRes.pipe(decoder).pipe(res)
          } else {
            upstreamRes.pipe(res)
          }
        },
      )
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
      req.pipe(upstream)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })()
}

export interface BrowserProxy {
  port: number
  close(): void
}

/** 起一个随机端口的本机反向代理；返回端口与关闭函数。 */
export function startBrowserProxy(): Promise<BrowserProxy> {
  /** sessionId → 目标源 + 取页 HTML。 */
  const sessions = new Map<string, Session>()
  /** 最近一次取页的会话：覆盖没有 cookie 的请求（如 JS 里写死的 `/api/...`）。 */
  let lastSession = ''

  const readSession = (req: http.IncomingMessage): Session | undefined => {
    const cookie = req.headers.cookie ?? ''
    const match = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`))
    const id = match?.[1]
    if (id !== undefined) {
      const session = sessions.get(id)
      if (session !== undefined) return session
    }
    return lastSession.length > 0 ? sessions.get(lastSession) : undefined
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    // 取页：抓目标 HTML，建会话，302 到 `/`（页面路径与直连一致）。
    if (url.pathname === '/page') {
      const target = url.searchParams.get('url') ?? ''
      void (async () => {
        try {
          const page = await requestPage(target)
          const origin = new URL(page.finalUrl).origin
          const html = decodeBody(page.body, page.headers['content-encoding'] ?? '').toString('utf8')
          const id = randomUUID()
          sessions.set(id, { origin, html, createdAt: Date.now() })
          lastSession = id
          res.writeHead(302, {
            location: '/',
            'set-cookie': `${COOKIE_NAME}=${id}; Path=/; HttpOnly; SameSite=Lax`,
            'cache-control': 'no-store',
          })
          res.end()
        } catch (error) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(`代理取回失败：${error instanceof Error ? error.message : String(error)}`)
        }
      })()
      return
    }

    const session = readSession(req)
    if (session === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('代理会话不存在，请重新打开页面。')
      return
    }

    // 页面本身：复用取页时拿到的 HTML。
    if (url.pathname === '/' && (req.method ?? 'GET') === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(rewriteHtml(session.html))
      return
    }

    // 其它路径（静态资源 / API / WebSocket 之外的请求）转发回目标站。
    forward(`${session.origin}${url.pathname}${url.search}`, req, res)
  })

  // 会话过期清理：每 10 分钟清一次超过 2 小时的会话。
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - 2 * 60 * 60 * 1000
    for (const [id, session] of sessions) {
      if (session.createdAt < cutoff) sessions.delete(id)
    }
  }, 10 * 60 * 1000)
  sweeper.unref()

  return new Promise<BrowserProxy>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        port,
        close: () => {
          clearInterval(sweeper)
          server.close()
          sessions.clear()
        },
      })
    })
  })
}
