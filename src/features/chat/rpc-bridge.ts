/**
 * 渲染进程 -> 后端 RPC 的桥（P3-2 / P3-3 / P3-6 / P3-14）。
 *
 * 命令面板、外观控件这些组件挂在 `ChatDomain` 下，**不在** cordis 的
 * slot 树里，拿不到 `ctx.connection`。而渲染进程又不能直接 fetch 后端
 * （静态服务与后端不同端口，后端没开 CORS）。
 *
 * 做法：框架插件（`chrome.ts`）在装配时把 `connection.rpc.call` 存到
 * 这个模块级变量里，其它组件从这里取。模块级变量在同一个 chunk 里是
 * 单例；拆包后可能有多份实例，所以同时挂到 `window` 上兜底。
 */

export type RpcCall = (endpoint: string, payload: unknown) => Promise<unknown>

interface GlobalRef {
  __wexoraRpc?: RpcCall
  __wexoraOpenSession?: OpenSession
  __wexoraSetLocale?: SetLocale
  __wexoraResyncSession?: (sessionId: string) => Promise<void>
  __wexoraSetTheme?: (mode: 'light' | 'dark' | 'system') => void
}

function globalRef(): GlobalRef {
  return window as unknown as GlobalRef
}

export function setRpcBridge(call: RpcCall): void {
  globalRef().__wexoraRpc = call
}

export function getRpcBridge(): RpcCall | undefined {
  return globalRef().__wexoraRpc
}

/** 切换当前会话（框架的 `sessions.open`，不在 RPC 面上）。 */
export type OpenSession = (sessionId: string) => void

export function setOpenSessionBridge(open: OpenSession): void {
  globalRef().__wexoraOpenSession = open
}

export function getOpenSessionBridge(): OpenSession | undefined {
  return globalRef().__wexoraOpenSession
}

export function openSessionById(sessionId: string): boolean {
  const open = globalRef().__wexoraOpenSession
  if (open === undefined) return false
  open(sessionId)
  return true
}

/**
 * P5-6：运行时切换语言。
 *
 * 框架的 locale 服务支持 `setLocale(id)`（它自己的设置页就是这么做的），
 * 之前 Wexora 的外观控件直接 `location.reload()`——能work，但会丢当前
 * 会话的滚动位置与输入草稿。
 */
export type SetLocale = (id: string) => void

export function setLocaleBridge(fn: SetLocale): void {
  globalRef().__wexoraSetLocale = fn
}

export function changeLocale(id: string): boolean {
  const fn = globalRef().__wexoraSetLocale
  if (fn === undefined) return false
  fn(id)
  return true
}

/** 回滚 / 编辑重发 / 重新生成截断事件流后，让客户端会话窗口丢弃旧缓存并重新拉取。 */
export function setResyncSessionBridge(fn: (sessionId: string) => Promise<void>): void {
  globalRef().__wexoraResyncSession = fn
}

export async function resyncSession(sessionId: string): Promise<void> {
  const fn = globalRef().__wexoraResyncSession
  if (fn === undefined) return
  await fn(sessionId)
}

/** 明 / 暗 / 跟随系统切换交给官方 `theme` 服务，由其统一维护 `data-ds-dark-theme` 与 token。 */
export function setThemeBridge(fn: (mode: 'light' | 'dark' | 'system') => void): void {
  globalRef().__wexoraSetTheme = fn
}

export function changeTheme(mode: 'light' | 'dark' | 'system'): boolean {
  const fn = globalRef().__wexoraSetTheme
  if (fn === undefined) return false
  try {
    fn(mode)
    return true
  } catch {
    return false
  }
}

/** 调用后端 RPC；桥未就绪或业务失败时抛可读错误。统一解包 `{ ok, value }` 外壳。 */
export async function callRpc(endpoint: string, payload: unknown): Promise<unknown> {
  const call = getRpcBridge()
  if (call === undefined) throw new Error('RPC 桥尚未就绪（对话域还在装配）')
  const raw = await call(endpoint, payload)
  // connection.rpc.call 返回完整 RpcResult（{ ok: true, value } | { ok: false, error }），
  // 调用方消费的是业务字段（result.text / result.items / result.checkpoints …）。
  // 之前原样透传导致所有读取拿到 undefined（导出空文件、分享报错、搜索恒空等）。
  if (raw !== null && typeof raw === 'object' && 'ok' in (raw as Record<string, unknown>)) {
    const result = raw as { ok: unknown; value?: unknown; error?: { code?: string; message?: string } }
    if (result.ok === false) {
      throw new Error(result.error?.message ?? `RPC ${endpoint} 调用失败（${result.error?.code ?? 'unknown'}）`)
    }
    return result.value
  }
  return raw
}