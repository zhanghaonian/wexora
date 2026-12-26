/**
 * RPC HTTP 服务。
 *
 * 端点（对齐 dsh-host-apiproxy 的 toFetchHandler）：
 *   POST /api/<method>      unary 调用，body 为 ClientRequest
 *   GET  /api/events.mux    会话事件下行（SSE）
 *   GET  /api/events.host   host 事件下行（SSE）
 *   POST /api/respond       客户端响应帧
 *   GET  /api/health        健康检查（壳探测用）
 *
 * 传输细节：响应统一 `ServerResponse`；SSE 帧是 `ServerRequest`，
 * 与客户端的 Connection 传输一致。
 */
import http from 'node:http'
import type { Duplex } from 'node:stream'
import { dispatch, hasMethod } from './rpc/router.js'
import { isClientRequest, type ClientResponse, type RpcResult, type ServerResponse } from './rpc/protocol.js'
import { eventBus, type EventStream } from './services/events.js'
import { acceptDownlink, acceptLink, type WsDownlink } from './ws.js'
import type { PlanService } from './services/plans.js'

export interface ServerOptions {
  host: string
  port: number
  /** 允许的 Origin 列表；空表示不校验（仅本机）。 */
  allowedOrigins?: string[]
  /**
   * 可选的本机 RPC token。设置后，除 `/api/health` 外的 `/api/*` 请求必须带
   * `Authorization: Bearer <token>`。壳侧代理应注入该头；未设置时保持旧行为
   * （仅 Origin 校验），避免破坏现有开发/测试装配。
   */
  token?: string
  /**
   * 回执落地口：`/api/respond` 收到的 client-response 交给谁处理。
   * 审批帧（`approval/requested`）的 rpcId 必须由服务层登记，
   * 因此传输层不自己判断「是不是待答帧」，一律转给 PlanService。
   */
  responses?: {
    respond: (message: ClientResponse) => { accepted: boolean; reason?: 'not-pending' | 'bad-response' }
  }
  /** 事件触发器 webhook（P5-09）：POST /api/trigger/<id>。 */
  triggers?: { fire(id: string, inputs: Record<string, unknown>): Promise<unknown> }
  /** bot webhook（P2）：POST /api/bot-hook/<token>。 */
  webhooks?: {
    handle(
      token: string,
      body: string,
      headers: http.IncomingHttpHeaders,
    ): Promise<{ status?: number; body?: unknown }>
  }
  /** bot connector 入站（P2）：POST /api/bot-connector/<id>。 */
  connectors?: {
    ingestHttp(
      id: string,
      body: string,
      headers: http.IncomingHttpHeaders,
    ): Promise<{ status?: number; body?: unknown }>
  }
  /** 会话分享（P8-04）：GET /api/share/<token>。 */
  shares?: { get(token: string): { title: string; markdown: string } | undefined }
  /** C-14：会话导出下载面（GET/HEAD /api/session.export），由 index.ts 注入 SessionService 实现。 */
  sessionExport?: {
    prepare(input: { sessionId: string; includeDescendants: boolean; format: 'zip' | 'md' }): Promise<{
      filename: string
      contentType: string
      body: Buffer
    }> | {
      filename: string
      contentType: string
      body: Buffer
    }
  }
  /**
   * mux 下行连接建立时向该连接单独推送的基线帧（`session/subscribed` 与
   * `session/queue` 快照）。不广播给其它已连接客户端，避免重置它们的队列镜像。
   */
  muxBaseline?: { frames(): Array<{ method: string; payload: unknown }> }
  /** P4-15：健康检查扩展（版本 / 依赖状态）。 */
  health?: {
    version?: string
    dependencies?: () => Record<string, unknown>
    /** P5-4：深度探针（磁盘水位 / 插件健康 / 调度器 / 模型就绪）。 */
    probes?: () => Promise<Record<string, unknown>>
  }
  /**
   * 终端（右侧面板的 cmd 风格 shell）：WS `/api/terminal`。
   * 由 index.ts 注入，因为要按会话访问模式把关（与 agent 执行命令同一套）。
   */
  terminal?: {
    /** 打开一个 shell 会话；返回会话 id 与初始信息。 */
    open(input: { sessionId?: string; shell?: string; cwd?: string }): {
      id: string
      shell: string
      cwd: string
    }
    /** 写输入。 */
    write(id: string, data: string): void
    /** 改尺寸。 */
    resize(id: string, cols: number, rows: number): void
    /** 中断前台进程。 */
    interrupt(id: string): void
    /** 关闭会话。 */
    close(id: string): void
    /** 订阅输出。 */
    onData(id: string, listener: (text: string) => void): () => void
    /** 订阅退出。 */
    onExit(id: string, listener: (code: number | null, signal: string | null) => void): () => void
  }
}

/** 把可读流读成字符串。 */
async function readBody(req: http.IncomingMessage, limitBytes = 8 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    total += buffer.length
    if (total > limitBytes) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * `client-response` 帧守卫（框架 clientResponseSchema 的严格形状）。
 * 与 `isClientRequest` 同构：type + rpcId + result（result 必须是 RpcResult）。
 * 这里就地实现，避免为了一个守卫去改协议模块。
 */
function isClientResponse(value: unknown): value is ClientResponse {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.type !== 'client-response' || typeof record.rpcId !== 'string') return false
  const result = record.result
  if (typeof result !== 'object' || result === null) return false
  const shell = result as Record<string, unknown>
  if (shell.ok === true) return true
  if (shell.ok !== false) return false
  const error = shell.error
  if (typeof error !== 'object' || error === null) return false
  const body = error as Record<string, unknown>
  return typeof body.code === 'string' && typeof body.message === 'string'
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

function sendResult(res: http.ServerResponse, rpcId: string, result: RpcResult): void {
  const body: ServerResponse = { type: 'server-response', rpcId, result }
  sendJson(res, 200, body)
}

/**
 * 校验来源：本机浏览器 / 壳静态服务（随机端口）一律放行，外部站点拒绝。
 *
 * 旧实现 allowedOrigins 为空时全部放行，本机任意网页都能调用凭据 /
 * 插件安装 RPC（本地 CSRF → RCE 入口）。现在即使没配置白名单，也只接受
 * localhost / 127.0.0.1 / [::1] 源。显式配置 allowedOrigins 时严格按列表。
 */
function originAllowed(req: http.IncomingMessage, allowed: string[] | undefined): boolean {
  const origin = req.headers.origin
  if (allowed !== undefined && allowed.length > 0) {
    return origin !== undefined && allowed.includes(origin)
  }
  if (origin === undefined) return true // curl / 壳内反代不带 Origin
  try {
    const parsed = new URL(origin)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)
      : false
  } catch {
    return false
  }
}

/**
 * upgrade 路径的准入检查，与 HTTP 处理器的规则保持一致。
 *
 * 返回 null 表示放行，否则返回要写回客户端的 HTTP 状态码：
 *   403 —— Origin 不在白名单（`originAllowed` 与 HTTP 路径同一套判定）；
 *   401 —— 缺少 / 错误的 Bearer token（仅在服务端配置了 token 时要求）。
 *
 * 旧实现 upgrade 完全不校验，任何能连到本机端口的一方都能直接开
 * `/api/terminal` 拿到真 PTY；壳侧又会替浏览器注入 token，等于把后门
 * 暴露在本地端口上。
 */
function upgradeDenied(
  req: http.IncomingMessage,
  allowed: string[] | undefined,
  token: string | undefined,
): number | null {
  if (!originAllowed(req, allowed)) return 403
  if (token !== undefined && token.length > 0 && req.headers.authorization !== `Bearer ${token}`) {
    return 401
  }
  return null
}

/**
 * 用合法的 HTTP 响应拒绝升级，然后关 socket。
 *
 * 只 `socket.destroy()` 会让浏览器侧停在 CONNECTING（壳的注释
 * main.ts:900-901 记录了这个问题：后端拒绝升级时必须原样回写响应），
 * 所以这里先写状态行再销毁。
 */
function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const payload =
    `HTTP/1.1 ${status} ${message}\r\n` +
    'content-type: text/plain; charset=utf-8\r\n' +
    'content-length: 0\r\n' +
    'connection: close\r\n\r\n'
  try {
    // 用 end() 而不是 write()+destroy()：destroy 会丢掉还没刷出去的缓冲，
    // 那样浏览器侧依然只会看到连接被重置。
    socket.end(payload)
    return
  } catch {
    /* socket 已不可写 */
  }
  socket.destroy()
}

/** 客户端断开时取消正在处理的调用。 */
function requestSignal(req: http.IncomingMessage): AbortSignal {
  const controller = new AbortController()
  req.on('close', () => controller.abort())
  return controller.signal
}

/** 把响应写成某一条 SSE 流（mux / host）；返回关闭函数。 */
function openSse(res: http.ServerResponse, stream: EventStream, since: number): (() => void) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write(': connected\n\n')
  // 断线续传：先补发缓冲窗口内 afterSeq 之后的帧，再订阅实时帧。
  // 先补发再订阅之间若有新帧会落到实时订阅里，不会丢失（同一事件循环串行）。
  for (const item of eventBus.replay(stream, since)) {
    res.write(`id: ${item.seq}\ndata: ${JSON.stringify(item.frame)}\n\n`)
  }
  // 背压保护：write 返回 false 时说明内核缓冲已满。排队但设上限，
  // 超过上限的慢客户端直接断开，避免长会话把服务端内存拖爆。
  let slowDropped = false
  let slowSince = 0
  const MAX_PENDING_BYTES = 4 * 1024 * 1024
  const SLOW_GRACE_MS = 30_000
  const writeFrame = (text: string): void => {
    if (res.writableEnded || slowDropped) return
    const ok = res.write(text)
    const buffered = res.socket?.writableLength ?? 0
    if (!ok && buffered > MAX_PENDING_BYTES) {
      // 慢消费者：先给 30s 宽限（可能只是瞬时抖动），仍不下降就断开，
      // 避免长会话把服务端内存拖爆。
      if (slowSince === 0) slowSince = Date.now()
      else if (Date.now() - slowSince > SLOW_GRACE_MS) {
        slowDropped = true
        res.end()
      }
    } else if (buffered < MAX_PENDING_BYTES / 2) {
      slowSince = 0
    }
  }
  // 只收本面的帧：mux 帧进了 host 流（或反之）会被客户端 schema 解析丢弃。
  const unsubscribe = eventBus.subscribe(stream, (frame, seq) => {
    writeFrame(`id: ${seq}\ndata: ${JSON.stringify(frame)}\n\n`)
  })
  const keepAlive = setInterval(() => {
    writeFrame(': keep-alive\n\n')
  }, 15_000)
  const close = (): void => {
    clearInterval(keepAlive)
    unsubscribe()
    try {
      if (!res.writableEnded) res.end()
    } catch {
      /* socket 已经不可写 */
    }
  }
  res.on('close', close)
  res.on('error', close)
  return close
}

export function createServer(options: ServerOptions): http.Server {
  const startedAt = Date.now()
  const allowed = options.allowedOrigins
  const token = options.token?.trim()

  const server = http.createServer(async (req, res) => {
    let pathname = '/'
    let search = ''
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      pathname = url.pathname
      search = url.search
    } catch {
      /* 按根路径处理 */
    }

    if (!originAllowed(req, allowed)) {
      sendJson(res, 403, { error: 'forbidden', message: 'origin not allowed' })
      return
    }

    // 本机 RPC token：防的是「本机恶意网页 / curl 直接打后端」这类没有
    // Origin 或 Origin 不在白名单的调用。健康检查保持开放，壳靠它探活。
    if (
      token !== undefined &&
      token.length > 0 &&
      (pathname === '/api' || pathname.startsWith('/api/')) &&
      pathname !== '/api/health' &&
      !pathname.startsWith('/api/bot-hook/') &&
      !pathname.startsWith('/api/bot-connector/') &&
      req.headers.authorization !== `Bearer ${token}`
    ) {
      sendJson(res, 401, { error: 'unauthorized', message: 'missing or invalid bearer token' })
      return
    }

    // 健康检查：壳用它确认后端身份（要求 200）。
    if (pathname === '/api/health' && req.method === 'GET') {
      // P4-15：live / ready / uptime / 依赖状态。依赖探针抛错不拖垮健康检查。
      let dependencies: Record<string, unknown> = {}
      try {
        dependencies = options.health?.dependencies?.() ?? {}
      } catch (error) {
        dependencies = { error: error instanceof Error ? error.message : String(error) }
      }
      // P5-4：深度探针。探针失败只标记 degraded，不影响 live / ready。
      let probes: Record<string, unknown> = {}
      if (options.health?.probes !== undefined) {
        try {
          probes = await options.health.probes()
        } catch (error) {
          probes = { error: error instanceof Error ? error.message : String(error) }
        }
      }
      const degraded = Object.values(probes).some(
        (item) => item !== null && typeof item === 'object' && (item as { ok?: boolean }).ok === false,
      )
      sendJson(res, 200, {
        ok: true,
        service: 'wexora-server',
        time: Date.now(),
        live: true,
        ready: true,
        uptimeMs: Date.now() - startedAt,
        ...(options.health?.version === undefined ? {} : { version: options.health.version }),
        ...(degraded ? { degraded: true } : {}),
        dependencies,
        ...(Object.keys(probes).length === 0 ? {} : { probes }),
      })
      return
    }

    // bot webhook（P2）：POST /api/bot-hook/<token>。token 本身是入口凭证，
    // 不走本机 RPC bearer；可选 HMAC 签名由 BotAutomationService 校验。
    if (pathname.startsWith('/api/bot-hook/') && req.method === 'POST') {
      if (options.webhooks === undefined) {
        sendJson(res, 404, { ok: false, error: 'webhook-not-configured' })
        return
      }
      const token = decodeURIComponent(pathname.slice('/api/bot-hook/'.length))
      try {
        const body = await readBody(req, 1024 * 1024)
        const result = await options.webhooks.handle(token, body, req.headers)
        sendJson(res, result.status ?? 200, result.body ?? { ok: true })
      } catch (error) {
        const code = (error as { code?: string } | undefined)?.code
        if (code === 'webhook-rate-limited') {
          const retryAfter = Number((error as { details?: { retryAfter?: unknown } }).details?.retryAfter ?? 60)
          res.setHeader('Retry-After', String(Number.isFinite(retryAfter) ? retryAfter : 60))
        }
        const status =
          code === 'webhook-rate-limited'
            ? 429
            : code === 'webhook-not-found' || code === 'webhook-signature'
              ? 401
              : 400
        sendJson(res, status, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    // bot connector 入站（P2）：POST /api/bot-connector/<id>。
    if (pathname.startsWith('/api/bot-connector/') && req.method === 'POST') {
      if (options.connectors === undefined) {
        sendJson(res, 404, { ok: false, error: 'connector-not-configured' })
        return
      }
      const id = decodeURIComponent(pathname.slice('/api/bot-connector/'.length))
      try {
        const body = await readBody(req, 1024 * 1024)
        const result = await options.connectors.ingestHttp(id, body, req.headers)
        if (result.status === 429) {
          const retryAfter = Number((result.body as { retryAfter?: unknown } | undefined)?.retryAfter ?? 60)
          res.setHeader('Retry-After', String(Number.isFinite(retryAfter) ? retryAfter : 60))
        }
        sendJson(res, result.status ?? 200, result.body ?? { ok: true })
      } catch (error) {
        const code = (error as { code?: string } | undefined)?.code
        const status = code === 'connector-not-found' ? 404 : 400
        sendJson(res, status, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    // SSE 下行：mux 面与 host 面分开，帧形状互不兼容。
    // 续传：客户端带 Last-Event-ID 头或 ?since= 查询参数；服务端有界缓冲
    // （最近 2000 帧）内补发，断档太久则回 409 让客户端全量重建。
    if ((pathname === '/api/events.mux' || pathname === '/api/events.host') && req.method === 'GET') {
      const stream: EventStream = pathname === '/api/events.mux' ? 'mux' : 'host'
      const header = req.headers['last-event-id']
      const querySince = new URLSearchParams(search).get('since')
      const raw = header ?? querySince
      const parsed = raw === undefined || raw === null || raw === '' ? 0 : Number(raw)
      // 非数字 id（例如某些客户端回传自己的 rpcId）不当作断档，降级为 0
      // （补发整个缓冲窗口），比断线后完全丢帧好。
      const since = Number.isFinite(parsed) ? parsed : 0
      // 断档检测：缓冲窗口已装不下 afterSeq 之后的帧时，回 409 让客户端
      // 丢弃 Last-Event-ID 并全量重建，而不是补发一段不连续的 seq。
      if (eventBus.hasGap(stream, Math.max(0, Math.floor(since)))) {
        sendJson(res, 409, {
          error: 'event-gap',
          message: 'event replay window has a gap; reconnect without Last-Event-ID',
          since: Math.max(0, Math.floor(since)),
          current: eventBus.currentSeqOf(stream),
        })
        return
      }
      openSse(res, stream, Math.max(0, Math.floor(since)))
      return
    }

    // 事件触发器 webhook（P5-09）：POST /api/trigger/<id>。
    if (pathname.startsWith('/api/trigger/') && req.method === 'POST') {
      const id = decodeURIComponent(pathname.slice('/api/trigger/'.length))
      if (id.length === 0) {
        sendJson(res, 400, { error: 'bad-request', message: 'trigger id is required' })
        return
      }
      let inputs: Record<string, unknown> = {}
      try {
        const body = JSON.parse(await readBody(req)) as unknown
        if (body !== null && typeof body === 'object' && !Array.isArray(body)) inputs = body as Record<string, unknown>
      } catch {
        /* 空 body / 非 JSON：按空参数 */
      }
      try {
        await options.triggers?.fire(id, inputs)
        sendJson(res, 200, { fired: true, id })
      } catch (error) {
        sendJson(res, 404, { error: 'trigger-not-found', message: error instanceof Error ? error.message : String(error) })
      }
      return
    }

    // 会话分享（P8-04）：GET /api/share/<token> 返回只读 Markdown。
    if (pathname.startsWith('/api/share/') && req.method === 'GET') {
      const token = decodeURIComponent(pathname.slice('/api/share/'.length))
      const share = token.length === 0 ? undefined : options.shares?.get(token)
      if (share === undefined) {
        sendJson(res, 404, { error: 'not-found', message: 'share not found or expired' })
        return
      }
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`# ${share.title}\n\n${share.markdown}`)
      return
    }

    // 会话导出下载（C-14：ZIP / Markdown + 后代 + 媒体 + HEAD 预检；仍在 Bearer token 门禁内，壳代理自动注入 token）。
    if (pathname === '/api/session.export' && (req.method === 'GET' || req.method === 'HEAD')) {
      const isHead = req.method === 'HEAD'
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (sessionId.length === 0 || options.sessionExport === undefined) {
        const payload = Buffer.from(JSON.stringify({
          error: sessionId.length === 0 ? 'bad-request' : 'not-implemented',
          message: sessionId.length === 0 ? 'sessionId is required' : 'session export handler not configured',
        }))
        res.writeHead(sessionId.length === 0 ? 400 : 501, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length })
        res.end(isHead ? undefined : payload)
        return
      }
      try {
        const prepared = await options.sessionExport.prepare({
          sessionId,
          includeDescendants: url.searchParams.get('includeDescendants') === 'true',
          format: url.searchParams.get('format') === 'md' ? 'md' : 'zip',
        })
        const asciiName = prepared.filename.replace(/[^A-Za-z0-9._-]/g, '_') || 'session-export.zip'
        const headers: Record<string, string | number> = {
          'content-type': prepared.contentType,
          'content-length': prepared.body.length,
          'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(prepared.filename)}`,
          'cache-control': 'no-store',
        }
        res.writeHead(200, headers)
        res.end(isHead ? undefined : prepared.body)
      } catch (error) {
        const code = (error as { code?: string } | null)?.code ?? 'internal-error'
        const status = code === 'session-not-found' ? 404 : code === 'bad-request' ? 400 : 500
        const payload = Buffer.from(JSON.stringify({ error: code, message: error instanceof Error ? error.message : String(error) }))
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length })
        res.end(isHead ? undefined : payload)
      }
      return
    }

    // 客户端响应帧。形状按框架的 clientResponseSchema 校验；通过后交给
    // PlanService 落地（审批帧的 rpcId ↔ approvalId 在它那里登记）。
    if (pathname === '/api/respond' && req.method === 'POST') {
      let body: unknown
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        sendJson(res, 200, { accepted: false, reason: 'bad-response' })
        return
      }
      if (!isClientResponse(body)) {
        sendJson(res, 200, { accepted: false, reason: 'bad-response' })
        return
      }
      if (options.responses === undefined) {
        // 没接服务时保持旧行为（仅回执），便于单独起传输层做冒烟。
        sendJson(res, 200, { accepted: true })
        return
      }
      try {
        const receipt = options.responses.respond(body)
        sendJson(res, 200, receipt)
      } catch {
        // respond 是外部服务回调；抛错不能变成未捕获 rejection 拖垮进程。
        sendJson(res, 200, { accepted: false, reason: 'bad-response' })
      }
      return
    }

    // unary RPC。
    if (req.method === 'POST' && pathname.startsWith('/api/')) {
      const method = pathname.slice('/api/'.length)
      const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') {
        res.writeHead(415, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('content type must be application/json')
        return
      }
      let raw: string
      try {
        raw = await readBody(req)
      } catch {
        res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('request body too large')
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('body is not JSON')
        return
      }
      if (!isClientRequest(parsed)) {
        const rawId = typeof (parsed as Record<string, unknown>)?.rpcId === 'string' ? String((parsed as Record<string, unknown>).rpcId) : 'invalid-request'
        sendResult(res, rawId, { ok: false, error: { code: 'bad-request', message: 'invalid client-request message' } })
        return
      }
      if (parsed.method !== method) {
        sendResult(res, parsed.rpcId, {
          ok: false,
          error: { code: 'bad-request', message: `method "${parsed.method}" does not match path "${method}"` },
        })
        return
      }
      if (!hasMethod(method)) {
        sendResult(res, parsed.rpcId, { ok: false, error: { code: 'unknown-method', message: `unknown method "${method}"` } })
        return
      }
      const result = await dispatch(method, parsed.payload, requestSignal(req), parsed.rpcId as string | number | undefined)
      sendResult(res, parsed.rpcId, result)
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    void search
  })

  // 下行事件：浏览器客户端开的是 WebSocket（只收不发），不是 SSE。
  // 两条流分开接，帧形状互不兼容。
  server.on('upgrade', (req, socket, head) => {
    let pathname = '/'
    let search = ''
    try {
      const target = new URL(req.url ?? '/', 'http://127.0.0.1')
      pathname = target.pathname
      // C-5：续传游标走查询参数（与 SSE 的 `?since=` 同一个参数名），
      // 所以这里必须把 search 一起解析出来，不能只取 pathname。
      search = target.search
    } catch {
      socket.destroy()
      return
    }
    const stream: EventStream | undefined =
      pathname === '/api/events.mux' ? 'mux' : pathname === '/api/events.host' ? 'host' : undefined
    // U-1：upgrade 路径必须过与 HTTP 处理器等价的来源 + token 检查。
    // `/api/health` 本来就不该出现在 upgrade 路径上，开放行为保持不变
    // （这里只对真正会被接管的三个路径做校验）。
    if (stream !== undefined || pathname === '/api/terminal') {
      const denied = upgradeDenied(req, allowed, token)
      if (denied !== null) {
        rejectUpgrade(socket, denied, denied === 403 ? 'Forbidden' : 'Unauthorized')
        return
      }
    }
    if (stream === undefined) {
      // 终端：双向 WS（客户端发输入，服务端推输出）。
      if (pathname === '/api/terminal' && options.terminal !== undefined) {
        const terminal = options.terminal
        acceptLink(req, socket, head, (link) => {
          let sessionId: string | undefined
          let unsubscribeData: (() => void) | undefined
          let unsubscribeExit: (() => void) | undefined

          const cleanup = (): void => {
            unsubscribeData?.()
            unsubscribeExit?.()
            unsubscribeData = undefined
            unsubscribeExit = undefined
          }

          link.onMessage((text) => {
            let message: { type?: unknown; sessionId?: unknown; shell?: unknown; cwd?: unknown; data?: unknown; cols?: unknown; rows?: unknown }
            try {
              message = JSON.parse(text) as typeof message
            } catch {
              return
            }
            switch (message.type) {
              case 'open': {
                cleanup()
                try {
                  const session = terminal.open({
                    ...(typeof message.sessionId === 'string' ? { sessionId: message.sessionId } : {}),
                    ...(typeof message.shell === 'string' ? { shell: message.shell } : {}),
                    ...(typeof message.cwd === 'string' ? { cwd: message.cwd } : {}),
                  })
                  sessionId = session.id
                  link.send(JSON.stringify({ type: 'open', ...session }))
                  unsubscribeData = terminal.onData(session.id, (text) => {
                    link.send(JSON.stringify({ type: 'data', data: text }))
                  })
                  unsubscribeExit = terminal.onExit(session.id, (code, signal) => {
                    link.send(JSON.stringify({ type: 'exit', code, signal }))
                  })
                } catch (error) {
                  const errCode = (error as { code?: unknown } | null | undefined)?.code
                  link.send(
                    JSON.stringify({
                      type: 'error',
                      ...(typeof errCode === 'string' ? { code: errCode } : {}),
                      message: error instanceof Error ? error.message : String(error),
                    }),
                  )
                }
                return
              }
              case 'write':
                if (sessionId !== undefined && typeof message.data === 'string') {
                  terminal.write(sessionId, message.data)
                }
                return
              case 'resize':
                if (sessionId !== undefined) {
                  terminal.resize(
                    sessionId,
                    typeof message.cols === 'number' ? message.cols : 80,
                    typeof message.rows === 'number' ? message.rows : 24,
                  )
                }
                return
              case 'interrupt':
                if (sessionId !== undefined) terminal.interrupt(sessionId)
                return
              case 'close':
                if (sessionId !== undefined) terminal.close(sessionId)
                cleanup()
                link.close()
                return
              default:
                return
            }
          })

          link.onClose(() => {
            cleanup()
            if (sessionId !== undefined) terminal.close(sessionId)
          })
        })
        return
      }
      socket.destroy()
      return
    }
    // C-5：下行 WS 的断线续传，与 SSE 用同一套游标契约
    // （`?since=<seq>` + 断档 `event/gap` + 帧上的 `seq`）。
    //
    // 解析规则与 SSE 路由（server.ts:398-423）保持一致：非数字（例如客户端
    // 回传自己的 rpcId）降级为 0，即补发整个缓冲窗口，比断线后完全丢帧好。
    //
    // 但「完全没带 since」与 SSE 不同：SSE 的 since 缺省是 0（补发整个窗口），
    // 而 WS 客户端在 C-5 之前从来不发送 since，若这里也按 0 处理，每次刷新页面
    // 都会把 2000 帧陈旧事件重放一遍。所以缺省 = 不续传（只收实时帧），
    // 新连接的基线仍由 `muxBaseline` 快照负责；只有显式带 `?since=` 才续传。
    const rawSince = new URLSearchParams(search).get('since')
    let since: number | null = null
    if (rawSince !== null && rawSince !== '') {
      const parsed = Number(rawSince)
      since = Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0
    }
    acceptDownlink(req, socket, head, (link: WsDownlink) => {
      // 断档：缓冲窗口已装不下 since 之后的帧（或服务端重启过，seq 回绕）。
      // 这时补发只会给出不连续的 seq，正确做法是让客户端丢弃本地投影并全量
      // 重建：发一帧 `event/gap` 说明水位，然后关链（客户端重连时不再带 since）。
      if (since !== null && eventBus.hasGap(stream, since)) {
        link.send(
          JSON.stringify({
            type: 'server-request',
            rpcId: `event-gap-${Date.now().toString(36)}`,
            method: 'event/gap',
            payload: { since, current: eventBus.currentSeqOf(stream) },
          }),
        )
        link.close()
        return
      }
      // 先重放窗口内 afterSeq 之后的帧，再订阅实时帧。两者之间没有 await，
      // 在同一个 tick 内完成，所以既不会漏帧（订阅后的新帧走实时订阅），
      // 也不会重放已投递的帧（重放只取 seq > since，而 since 就是客户端
      // 最后投递到的那一帧的 seq）。
      if (since !== null) {
        for (const item of eventBus.replay(stream, since)) {
          if (link.closed) return
          // seq 放在帧外壳上（不改 payload）：`session/projection` 的 payload
          // 自带一个语义不同的 seq（投影水位），塞进 payload 会把它覆盖掉。
          // 客户端侧 `serverRequestSchema` 是非严格 zod object（未知键 strip，
          // 不报错），所以多一个外壳字段不会被丢帧。
          link.send(JSON.stringify({ ...item.frame, seq: item.seq }))
        }
      }
      const unsubscribe = eventBus.subscribe(stream, (frame, seq) => {
        if (link.closed) {
          unsubscribe()
          return
        }
        link.send(JSON.stringify({ ...frame, seq }))
      })
      // 基线帧放在重放之后：它是「当前状态」的快照，必须盖过重放里可能存在的
      // 旧快照；同时仍在订阅之后同步推出，不会漏掉订阅后产生的实时事件。
      if (stream === 'mux' && options.muxBaseline !== undefined) {
        for (const item of options.muxBaseline.frames()) {
          if (link.closed) break
          link.send(
            JSON.stringify({
              type: 'server-request',
              rpcId: `mux-base-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
              method: item.method,
              payload: item.payload,
            }),
          )
        }
      }
    })
  })

  return server
}
