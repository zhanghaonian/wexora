/**
 * alpha-bridge.ts — 雏形（接口先定，不实现）
 *
 * 目标：把 D:\alpha 的 REST + SSE（`/api/sessions*`）映射成客户端一侧
 * 期望的服务面（cordis 的 `ctx.connection.api` / `ctx.remote.$dispatch` 所能
 * 消费的形状），从而让 `@deepseek-ai/dsh-client-runtime` 的 SessionRuntime /
 * WorkspaceRuntime 在「没有宿主、只有 alpha 后端」时也能拿到数据。
 *
 * 事实来源（只读）：
 *   - D:\alpha\alpha\api\routes_sessions.py
 *   - D:\alpha\alpha\api\routes_chat.py
 *   - D:\alpha\alpha\events.py::EventType
 *   - D:\Wexora\node_modules\@deepseek-ai\dsh-client-connection\lib\types\client\api.d.ts
 *
 * 本文件当前只提供类型契约与 TODO 清单；不要在生产路径调用 `createAlphaBridge`。
 */

// ---------------------------------------------------------------------------
// 0. 通用
// ---------------------------------------------------------------------------

/** alpha 后端根地址；同源部署时留空字符串。 */
export type AlphaBaseUrl = string;

export interface AlphaBridgeOptions {
  /** alpha 服务的 origin，例如 `http://127.0.0.1:8000`。 */
  baseUrl: AlphaBaseUrl;
  /** 可选的 fetch 注入（测试 / Electron 自定义协议用）。 */
  fetch?: typeof fetch;
  /** 收到 SSE 帧时的回调；桥接层会把它们翻译成框架 remote 事件。 */
  onFrame?: (frame: AlphaSseFrame) => void;
}

// ---------------------------------------------------------------------------
// 1. alpha 侧：REST 出入参（按 routes_sessions.py / routes_chat.py）
// ---------------------------------------------------------------------------

export interface AlphaSessionBrief {
  id: string
  title: string
  workspace: string
  created_at: number
  updated_at: number
  summary?: string
  parent_session?: string
  archived?: boolean
}

export interface AlphaToolCall {
  id: string
  name: string
  arguments: string
}

export interface AlphaMessage {
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string | unknown[]
  raw_content?: string | null
  kind?: 'compaction_summary'
  tool_calls?: AlphaToolCall[]
  tool_call_id?: string | null
  name?: string | null
}

export interface AlphaSessionDetail extends AlphaSessionBrief {
  messages: AlphaMessage[]
  metadata: Record<string, unknown>
}

export interface AlphaSessionListResponse {
  records: AlphaSessionBrief[]
  offset: number
  limit: number
}

export interface AlphaCreateSessionRequest {
  title?: string
  workspace?: string | null
  model_id?: string | null
}

export interface AlphaChatImage {
  url: string
  mime?: string
  name?: string
}

/** POST /api/sessions/{id}/chat 的请求体。 */
export interface AlphaChatRequest {
  message: string
  display_input?: string | null
  stream?: boolean
  model_id?: string | null
  attachments?: string[]
  images?: AlphaChatImage[]
  mode?: 'chat' | 'plan'
  template_id?: string
}

export interface AlphaChatSyncResponse {
  /** chat_sync 的一次性返回；字段由 alpha 决定，先留出扩展位。 */
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// 2. alpha 侧：SSE 帧
// ---------------------------------------------------------------------------

/**
 * alpha 的端点：
 *   POST /api/sessions/{id}/chat           -> text/event-stream
 *   GET  /api/sessions/{id}/events         -> 回放（带 `id: <seq>`）
 *   GET  /api/sessions/{id}/stream         -> 只订阅
 *
 * 帧格式：`event: <type>\ndata: <json>\n\n`（routes_chat.py::_sse / _replay_sse）。
 */
export interface AlphaSseFrame {
  /** `id:` 字段（回放时是持久事件 seq）。 */
  id?: number
  /** `event:` 字段。 */
  event: AlphaEventType | (string & {})
  data: Record<string, unknown>
}

/** 来自 D:\alpha\alpha\events.py::EventType 以及 chat handler 的终结帧。 */
export type AlphaEventType =
  | 'session.created'
  | 'session.resumed'
  | 'session.state.changed'
  | 'capabilities.updated'
  | 'capability.resolved'
  | 'capability.dispatched'
  | 'user.question'
  | 'user.answered'
  | 'user_input.requested'
  | 'user_input.resolved'
  | 'file.delivered'
  | 'turn.started'
  | 'turn.finished'
  | 'llm.started'
  | 'llm.delta'
  | 'llm.message'
  | 'llm.thinking'
  | 'model.degraded'
  | 'run.completed'
  | 'run.error'
  | 'run.cancelled'
  | 'command.result'

// ---------------------------------------------------------------------------
// 3. 客户端侧：目标服务面（与 dsh-client-runtime / connection 对齐的子集）
// ---------------------------------------------------------------------------

/**
 * 目标：实现 connection 暴露的 `SessionsApi` 子集。
 * 方法名沿用框架的 typert RPC 命名（`session.*`），这样 SessionRuntime 可以
 * 把本对象当作 `connection.api.sessions` 的替身使用，无需改运行时。
 */
export interface WexoraSessionsApiFacade {
  sessionList(params: { limit?: number; offset?: number; include?: string[] }): Promise<AlphaSessionListResponse>
  sessionCreate(params: AlphaCreateSessionRequest): Promise<AlphaSessionBrief>
  sessionGet(params: { sessionId: string }): Promise<AlphaSessionDetail>
  sessionRename(params: { sessionId: string; title: string }): Promise<AlphaSessionBrief>
  sessionFork(params: { sessionId: string }): Promise<AlphaSessionBrief>
  sessionDelete(params: { sessionId: string }): Promise<void>
  sessionCancel(params: { sessionId: string }): Promise<void>
  sessionPrompt(params: { sessionId: string } & AlphaChatRequest): Promise<AlphaChatSyncResponse>
}

/**
 * 目标：把 alpha SSE 帧翻译成框架的 `MuxFrame` / `HostFrame` 后，经
 * `ctx.remote.$dispatch('host/remote-event', frame)` 交给运行时。
 */
export interface WexoraRemoteEventSink {
  dispatch(event: 'host/remote-event', frame: unknown): void
}

// ---------------------------------------------------------------------------
// 4. 桥接器接口
// ---------------------------------------------------------------------------

export interface AlphaBridge {
  readonly sessions: WexoraSessionsApiFacade
  /** 订阅一个会话的事件流；返回取消订阅函数。 */
  subscribe(sessionId: string, afterSeq?: number): () => void
  dispose(): void
}

// ---------------------------------------------------------------------------
// 5. 映射 TODO（尚未实现）
// ---------------------------------------------------------------------------

/**
 * TODO: 由 alpha REST + SSE 构造一个客户端服务替身。
 *
 * 待办明细：
 *  - [ ] REST 清单 -> `sessionList` / `sessionCreate` / `sessionGet` 等，
 *        字段改名：`id -> sessionId`、`workspace -> workspace.path`、
 *        `created_at/updated_at` 由秒转框架需要的精度（见 api.d.ts 的 SessionSummary）。
 *  - [ ] `GET /api/sessions/search` -> `session.search`（runtime 的 SessionRuntime.search）。
 *  - [ ] `POST /api/sessions/{id}/chat` SSE -> 框架 `ConversationSnapshot` 的
 *        turn / assistant / tool 节点；`llm.delta` 累积、`run.completed` 定稿。
 *  - [ ] alpha `user.question` / `user_input.requested` -> 框架的
 *        approval / question pending 帧（SessionSummary.pendingInteraction）。
 *  - [ ] `session.state.changed` -> `session/projection` 帧的 `todos` 域（useProjection）。
 *  - [ ] `EventType` 枚举 -> 框架 `SessionEvent` 判别联合（见 connection client/api.d.ts）。
 *  - [ ] `?fixture` 模式与框架 connection 的 `FixtureApiClient` 二选一：
 *        本桥接器走真 alpha HTTP，不应与 `?fixture` 同时启用。
 *  - [ ] 断线重连：用 `Last-Event-ID` / `after_seq` 续传（routes_chat.py::_resolve_after_seq）。
 *
 * 故意不实现：调用它会立刻抛错，避免被误当作可用服务。
 */
export function createAlphaBridge(_options: AlphaBridgeOptions): AlphaBridge {
  throw new Error('alpha-bridge: TODO — REST/SSE -> 客户端服务映射尚未实现')
}
