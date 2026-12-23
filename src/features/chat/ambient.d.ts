/**
 * 临时 ambient 声明（仅类型）。
 *
 * A1 安装下列依赖之前，`npx tsc --noEmit` 需要这些通配声明才能解析对话域名册里
 * 的 `./client` 子路径与两个静态 UI 库。安装后 TypeScript 会优先命中真实类型，
 * 本文件即可删除。
 *
 * 不要在这里声明 host 侧包（`dsh-api-*` / `dsh-typert-registry` 等）——它们有
 * 自己的 `dsh.client` 名，且 `./client` 是 loader 入口，通配声明只服务对话域名册。
 */

declare module '@deepseek-ai/dsh-client-ui-slots' {
  const mod: any
  export = mod
}

declare module '@deepseek-ai/dsh-client-ui-primitives' {
  const mod: any
  export = mod
}

/** 对话域名册里的浏览器 loader 入口（`window.__ModuleLoader__.load` 的导出面）。 */
declare module '@deepseek-ai/*/client' {
  const mod: {
    apply: (ctx: any, config?: any) => any
    inject?: readonly string[]
    [key: string]: any
  }
  export = mod
}

/**
 * `js-yaml` 的最小类型面（包未自带类型，项目也未装 `@types/js-yaml`）。
 * 只声明实际用到的 `load` / `dump`，其余保持 `any` 以免误用。
 */
declare module 'js-yaml' {
  export interface DumpOptions {
    noRefs?: boolean
    lineWidth?: number
    indent?: number
    noCompatMode?: boolean
    condenseFlow?: boolean
    quotingType?: '"' | "'"
    forceQuotes?: boolean
  }
  export interface LoadOptions {
    filename?: string
    schema?: unknown
    json?: boolean
    onWarning?: (warning: Error) => void
  }
  export function load(input: string, options?: LoadOptions): unknown
  export function loadAll(input: string, iterator?: (doc: unknown) => void, options?: LoadOptions): unknown[]
  export function dump(input: unknown, options?: DumpOptions): string
  const mod: {
    load: typeof load
    loadAll: typeof loadAll
    dump: typeof dump
  }
  export default mod
}

/** 壳桥（`shell/src/preload.ts` 暴露的 `window.wexora`）。浏览器 dev 模式下不存在。 */
interface WexoraServerBridgeInfo {
  baseUrl: string
  kind: 'dsh-web' | 'alpha' | 'none' | string
  /** 后端解析是否已完成（成功或离线）。 */
  resolved: boolean
  port: number
  localPort: number
  managed: boolean
  /** 内置浏览器反向代理端口；0 表示未启动。 */
  browserProxyPort?: number
}

interface WexoraServerBridge {
  minimize(): void
  toggleMaximize(): void
  close(): void
  isMaximized(): Promise<boolean>
  serverInfo(): Promise<WexoraServerBridgeInfo>
  /** 后端就绪时回调一次，返回取消函数。 */
  onBackendReady(callback: (info: WexoraServerBridgeInfo) => void): () => void
  /** 要求主进程重新解析后端。 */
  retryBackend(): void
  /** 顶部应用栏：弹原生菜单。 */
  openMenu(name: 'application' | 'edit', x: number, y: number): Promise<void>
  /** 顶部应用栏命令。 */
  command(command: 'settings' | 'reload' | 'restart' | 'check-update'): Promise<void>
  /**
   * 回报当前主题的实际计算色（窗口背景 / Windows caption 按钮色）。
   * 色值来自渲染进程的 `--wx-*` 计算值，主进程据此套用，不硬编码。
   */
  setThemeMode(mode: { background: string; foreground: string }): void
  /** 主进程请求打开设置面板（可带分区名，如「系统」）。 */
  onOpenSettings(callback: (section?: string) => void): () => void
  /** 首次运行引导是否已看过。 */
  getOnboardingSeen(): Promise<boolean>
  setOnboardingSeen(): void
  /** 重置「已看过」标记，下次启动重新显示引导。 */
  resetOnboardingSeen(): Promise<void>
  /** 插件市场账本（主进程 userData，静态端口变化不丢）。 */
  getMarketState(): Promise<unknown>
  setMarketState(state: unknown): void
  /**
   * 原生文件夹选择器。`title` 自定义标题，`multiSelections` 允许多选，
   * `defaultPath` 指定初始目录。返回 `{ canceled, paths }`（绝对路径）。
   */
  pickDirectory(options?: {
    title?: string
    defaultPath?: string
    multiSelections?: boolean
  }): Promise<{ canceled: boolean; paths: string[] }>
  /** P3-9：当前安装版本。 */
  appVersion(): Promise<string>
  /** P3-9：当前更新状态（面板首次渲染时取）。 */
  getUpdateState(): Promise<WexoraUpdateState>
  /** P3-9：检查更新（GitHub Releases）。 */
  checkUpdate(): Promise<WexoraUpdateState>
  /** P3-9：下载更新（进度经 onUpdateState 推送）。 */
  downloadUpdate(): Promise<WexoraUpdateState>
  /** P3-9：退出并安装（已下载完成）。 */
  installUpdate(): void
  /** P3-9：更新状态推送。 */
  onUpdateState(callback: (state: WexoraUpdateState) => void): () => void
}

/** 更新状态（与 `shell/src/preload.ts` 的 `UpdateState` 同形）。 */
interface WexoraUpdateState {
  phase:
    | 'idle'
    | 'unsupported'
    | 'checking'
    | 'available'
    | 'not-available'
    | 'downloading'
    | 'downloaded'
    | 'error'
  currentVersion: string
  version?: string
  notes?: string
  percent?: number
  received?: number
  total?: number
  error?: string
}

/** `index.html` 内联启动页的句柄。 */
interface WexoraSplashHandle {
  setStatus(text: string): void
  hide(): void
}

interface Window {
  wexora?: WexoraServerBridge
  __wexoraSplash?: WexoraSplashHandle
  /**
   * 框架 `layout` 服务的最小面（由 chat/chrome 插件在 apply 时写入）。
   * 供 SidebarNav 的纯 DOM 注入（blank 头部 corner）调用 `toggleSidebar`。
   */
  __wexoraLayout?: { toggleSidebar(): void }
  /**
   * 右侧面板（「开始」）store 的最小面（由 `preview/right-panel-store` 写入）。
   * 供 SidebarNav 的纯 DOM 注入（blank 头部 corner）读开合态并打开面板。
   */
  __wexoraRightPanel?: {
    open?(): void
    close?(): void
    toggle?(): void
    getSnapshot?(): { open: boolean }
  }
}
