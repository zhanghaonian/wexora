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
        const status = code === 'webhook-not-found' || code === 'webhook-signature' ? 401 : 400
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
          current: eventBus.currentSeq,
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

    // 会话导出下载。
    if (pathname === '/api/session.export' && (req.method === 'GET' || req.method === 'HEAD')) {
      sendJson(res, 404, { error: 'not-found', message: 'session export unavailable' })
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
      const result = await dispatch(method, parsed.payload, requestSignal(req))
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
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      socket.destroy()
      return
    }
    const stream: EventStream | undefined =
      pathname === '/api/events.mux' ? 'mux' : pathname === '/api/events.host' ? 'host' : undefined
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
                  link.send(
                    JSON.stringify({
                      type: 'error',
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
    acceptDownlink(req, socket, head, (link: WsDownlink) => {
      const unsubscribe = eventBus.subscribe(stream, (frame) => {
        if (link.closed) {
          unsubscribe()
          return
        }
        link.send(JSON.stringify(frame))
      })
    })
  })

  return server
}
