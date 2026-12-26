/**
 * 带断线续传能力的浏览器 API 载体（C-5 客户端半侧）。
 *
 * 官方 `WebApiClient.readWebSocket` 有两个缺口：
 *   1. 重连时不带 `?since=`，断线窗口内的帧全部丢失；
 *   2. 外壳上的 `seq` 会被 serverRequestSchema strip 掉，`event/gap` 的 payload
 *      又没有 `type` 字段、过不了 `muxFrameSchema` / `hostFrameSchema`，于是
 *      断档帧被当成「格式错误的帧」打印一条 console.error 后丢弃——客户端
 *      永远不知道发生了断档，也不会触发全量重建。
 *
 * 这里通过 `window.__DSH_TRANSPORT__.createApiClient()` 挂入官方扩展点：
 *   - unary RPC（`callUnary` / `respond`）与 envelope tap 直接继承官方
 *     `AbstractApiClient`，行为完全不变；
 *   - WS 下行保留官方 `serverRequestSchema` + `muxFrameSchema` / `hostFrameSchema`
 *     双层校验，额外按流维护 `deliveredSeq`（只在帧真正交给上层迭代器时推进），
 *     重连时带 `?since=<deliveredSeq>`，并跳过 `seq <= deliveredSeq` 的重复帧；
 *   - 收到 `method === 'event/gap'` 时清空本流游标并结束当前流，由官方
 *     `ConnectionController` 走既有重连路径——下一次握手不带 `since`，
 *     服务端重新推 `muxBaseline` 快照，客户端据此全量重建投影。
 */
import { AbstractApiClient } from '@deepseek-ai/dsh-host-apiproxy/client'
import { serverRequestSchema , ApiProxy, HostFrame, MuxFrame, RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api'
import { hostFrameSchema, muxFrameSchema } from '@deepseek-ai/dsh-host-apiproxy/api/events.schema'

type StreamKey = 'mux' | 'host'

interface FrameSchema<T> {
  parse(value: unknown): T
}

export class ResumableWebApiClient extends AbstractApiClient {
  /** 每条流最近一次「已交付给上层」的 seq；undefined = 下次连接不带 since。 */
  private readonly deliveredSeq: Record<StreamKey, number | undefined> = {
    mux: undefined,
    host: undefined,
  }
  /** 最近一次断档的摘要（诊断与测试用）。 */
  lastGap: { stream: StreamKey; since: number; current: number } | undefined
  readonly lastUrls: Record<StreamKey, string[]> = { mux: [], host: [] }

  constructor(private readonly baseUrl?: string) {
    super()
  }

  protected resolveBase(): string {
    return this.baseUrl ?? super.resolveBase()
  }

  protected doFetch(input: URL, init?: RequestInit): Promise<Response> {
    return globalThis.fetch(input, init)
  }

  openMux(
    _payload: Parameters<ApiProxy['events']['mux']>[0]['payload'],
    signal: AbortSignal,
    onOpen?: () => void,
  ): AsyncIterable<RpcRequest<MuxFrame>> {
    return this.readWebSocket('mux', '/api/events.mux', muxFrameSchema, signal, onOpen)
  }

  openHost(
    _payload: Parameters<ApiProxy['events']['host']>[0]['payload'],
    signal: AbortSignal,
    onOpen?: () => void,
  ): AsyncIterable<RpcRequest<HostFrame>> {
    return this.readWebSocket('host', '/api/events.host', hostFrameSchema, signal, onOpen)
  }

  private async *readWebSocket<T>(
    stream: StreamKey,
    path: string,
    frameSchema: FrameSchema<T>,
    signal: AbortSignal,
    onOpen?: () => void,
  ): AsyncGenerator<RpcRequest<T>> {
    const base = this.resolveBase().replace(/\/+$/, '')
    const url = new URL(base + path)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const since = this.deliveredSeq[stream]
    if (since !== undefined) url.searchParams.set('since', String(since))
    this.lastUrls[stream].push(url.toString())

    const socket = new WebSocket(url)
    type QueueItem = { kind: 'frame'; envelope: RpcRequest<T>; seq?: number } | { kind: 'end' }
    const inbox: QueueItem[] = []
    let wake: (() => void) | undefined
    let gap = false

    const enqueue = (item: QueueItem): void => {
      inbox.push(item)
      wake?.()
      wake = undefined
    }

    const handleOpen = (): void => {
      onOpen?.()
    }
    const handleMessage = (event: MessageEvent): void => {
      if (typeof event.data !== 'string') return
      let raw: unknown
      try {
        raw = JSON.parse(event.data)
      } catch {
        return
      }
      // C-5：断档帧在 payload schema 校验之前拦截（payload 没有帧 type）。
      if (
        typeof raw === 'object' &&
        raw !== null &&
        (raw as { type?: unknown }).type === 'server-request' &&
        (raw as { method?: unknown }).method === 'event/gap'
      ) {
        gap = true
        this.deliveredSeq[stream] = undefined
        const payload = ((raw as { payload?: unknown }).payload ?? {}) as Record<string, unknown>
        this.lastGap = {
          stream,
          since: typeof payload.since === 'number' ? payload.since : -1,
          current: typeof payload.current === 'number' ? payload.current : -1,
        }
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close()
        }
        enqueue({ kind: 'end' })
        return
      }
      try {
        const rawSeq = (raw as { seq?: unknown } | null)?.seq
        const outerSeq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? rawSeq : undefined
        const cursor = this.deliveredSeq[stream]
        if (outerSeq !== undefined && cursor !== undefined && outerSeq <= cursor) return
        const full = serverRequestSchema.parse(raw)
        const frame = frameSchema.parse(full.payload)
        this.onEnvelope(full)
        enqueue({
          kind: 'frame',
          envelope: { rpcId: full.rpcId, payload: frame },
          ...(outerSeq === undefined ? {} : { seq: outerSeq }),
        })
      } catch (error) {
        console.error(`[resumable-ws] dropping malformed WebSocket frame on ${path}:`, error)
      }
    }
    const handleClose = (): void => {
      enqueue({ kind: 'end' })
    }
    const handleAbort = (): void => {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close()
      }
    }

    socket.addEventListener('open', handleOpen)
    socket.addEventListener('message', handleMessage)
    socket.addEventListener('close', handleClose, { once: true })
    signal.addEventListener('abort', handleAbort, { once: true })
    if (signal.aborted) handleAbort()

    try {
      while (true) {
        while (inbox.length > 0) {
          const item = inbox.shift()!
          if (item.kind === 'end' || gap) return
          // 游标只在帧真正交给上层时推进：「已收到但未消费」的帧重连后会重发。
          if (item.seq !== undefined) this.deliveredSeq[stream] = item.seq
          yield item.envelope
        }
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    } finally {
      socket.removeEventListener('open', handleOpen)
      socket.removeEventListener('message', handleMessage)
      socket.removeEventListener('close', handleClose)
      signal.removeEventListener('abort', handleAbort)
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close()
      }
    }
  }
}
