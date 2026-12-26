/**
 * 进程内事件总线：服务层产生事件，SSE 传输层推给客户端。
 *
 * 客户端开两条下行，帧形状互不兼容（schemastery 严格校验，解析失败即丢弃）：
 *   - `/api/events.mux`：会话面帧（`session/event` / `session/queue` /
 *     `session/projection` / `approval/*` / `question/*` …）；
 *   - `/api/events.host`：host 面帧（`host/session-added` / `host/session-status`
 *     / `host/agent-error` / `host/workspace-*` …）。
 *
 * 因此这里按面分开广播：`publishMux` 只进 mux，`publishHost` 只进 host。
 * 帧外壳统一是 `ServerRequest`（`{ type, rpcId, method, payload }`）。
 */
import type { ServerRequest } from '../rpc/protocol.js'

type Listener = (frame: ServerRequest, seq: number) => void

export type EventStream = 'mux' | 'host'

/** 每条流保留的最近帧数（断线重放窗口；超出即丢最老帧）。 */
const REPLAY_WINDOW = 2_000
type BufferedFrame = { seq: number; frame: ServerRequest }

export class EventBus {
  private readonly listeners: Map<EventStream, Set<Listener>> = new Map([
    ['mux', new Set<Listener>()],
    ['host', new Set<Listener>()],
  ])
  /** 断线续传用的有界帧缓冲（与 listeners 独立，慢客户端不阻塞广播）。 */
  private readonly buffers: Map<EventStream, BufferedFrame[]> = new Map([
    ['mux', []],
    ['host', []],
  ])
  private rpcSeq = 0
  /**
   * 每条流各自独立的单调递增帧序号（C-5）。
   * 原先 mux / host 共用一个全局计数器，两条流交错发布时单流内的 seq 会有空洞，
   * 导致 `hasGap` 把「邻流帧插进来」误判成「本流丢帧」而频繁断链全量重建。
   */
  private readonly frameSeq: Record<EventStream, number> = { mux: 0, host: 0 }

  /** 订阅某一条流；返回退订函数。 */
  subscribe(stream: EventStream, listener: Listener): () => void {
    const set = this.listeners.get(stream) ?? new Set<Listener>()
    this.listeners.set(stream, set)
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  /**
   * 广播一帧到指定流（rpcId 由总线分配；`rpcId` 给必须自带稳定 id 的帧，
   * 例如 `approval/requested` —— 客户端回执要原样带回这个 id）。
   */
  publish(stream: EventStream, method: string, payload: unknown, rpcId?: string): void {
    const id = rpcId ?? this.nextRpcId()
    const frame: ServerRequest = { type: 'server-request', rpcId: id, method, payload }
    this.frameSeq[stream] += 1
    const seq = this.frameSeq[stream]
    const buffer = this.buffers.get(stream)
    if (buffer !== undefined) {
      buffer.push({ seq, frame })
      if (buffer.length > REPLAY_WINDOW) buffer.splice(0, buffer.length - REPLAY_WINDOW)
    }
    const set = this.listeners.get(stream)
    if (set === undefined) return
    for (const listener of [...set]) {
      try {
        listener(frame, seq)
      } catch {
        /* 单个监听者失败不影响其余 */
      }
    }
  }

  /**
   * 从 afterSeq 之后重放缓冲帧（断线续传）。返回值按 seq 升序。
   * 配合 SSE 的 `Last-Event-ID` 使用；超出窗口的帧已被丢弃，客户端需
   * 回退到全量重建（session.history）。
   */
  replay(stream: EventStream, afterSeq: number): BufferedFrame[] {
    const buffer = this.buffers.get(stream)
    if (buffer === undefined) return []
    return buffer.filter((item) => item.seq > afterSeq)
  }

  /**
   * 客户端从 afterSeq 续传时，缓冲窗口是否已经出现断档。
   *
   * 两种情况算断档：
   *   - 缓冲里最早的帧已经比 afterSeq+1 更晚（中间帧被挤出窗口）；
   *   - 服务端重启过，当前 frameSeq 比客户端的 afterSeq 还小（seq 重新从 1 开始）。
   * 这两种情况补发都会让客户端收到「不连续」的 seq，正确做法是让客户端
   * 回退到全量重建（session.history），而不是假装续传成功。
   */
  hasGap(stream: EventStream, afterSeq: number): boolean {
    if (afterSeq <= 0) return false
    if (afterSeq > this.frameSeq[stream]) return true
    const buffer = this.buffers.get(stream)
    if (buffer === undefined || buffer.length === 0) return false
    const next = buffer.find((item) => item.seq > afterSeq)
    return next !== undefined && next.seq > afterSeq + 1
  }

  currentSeqOf(stream: EventStream): number {
    return this.frameSeq[stream]
  }

  get currentSeq(): number {
    return Math.max(this.frameSeq.mux, this.frameSeq.host)
  }

  private nextRpcId(): string {
    this.rpcSeq += 1
    return String(this.rpcSeq)
  }

  /** 会话面帧（mux）。 */
  publishMux(method: string, payload: unknown): void {
    this.publish('mux', method, payload)
  }

  /** host 面帧（host）。 */
  publishHost(method: string, payload: unknown): void {
    this.publish('host', method, payload)
  }

  get subscriberCount(): number {
    let total = 0
    for (const set of this.listeners.values()) total += set.size
    return total
  }
}

/** 全局事件总线（单进程后端足够）。 */
export const eventBus = new EventBus()
