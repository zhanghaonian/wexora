/**
 * 渲染进程侧的壳桥：窗口控制 + 后端信息。
 *
 * contextIsolation 打开、nodeIntegration 关闭，渲染进程只能通过 `window.wexora`
 * 调用这里暴露的少量能力；浏览器 dev 模式下该对象不存在，前端按无壳处理。
 */
import { contextBridge, ipcRenderer } from 'electron'
import type {
  NotificationAction,
  NotificationSettings,
  NotificationSettingsPatch,
  NotifyPayload,
} from './notification-policy'
import type { UpdateSettings, UpdateSettingsPatch } from './update-policy'

export interface NotificationStatus {
  supported: boolean
  canOpenSystemSettings: boolean
  settings: NotificationSettings
}

export interface WexoraServerInfo {
  /** 后端基址（含端口）；空串表示当前离线。 */
  baseUrl: string
  /** 后端种类。 */
  kind: 'wexora' | 'dsh-web' | 'alpha' | 'none'
  /** 后端解析是否已完成（成功或离线）。 */
  resolved: boolean
  /** 后端端口；0 表示离线。 */
  port: number
  /** 内置静态服务端口。 */
  localPort: number
  /** 后端是不是本进程拉起的（true 时退出应回收）。 */
  managed: boolean
  /** 内置浏览器反向代理端口；0 表示未启动。 */
  browserProxyPort: number
}

/** 更新状态（与 `shell/src/updater.ts` 的 `UpdateState` 同形）。 */
export interface UpdateState {
  phase:
    | 'idle'
    | 'unsupported'
    | 'checking'
    | 'available'
    | 'not-available'
    | 'downloading'
    | 'downloaded'
    | 'installing'
    | 'error'
  currentVersion: string
  version?: string
  notes?: string
  releaseDate?: string
  percent?: number
  received?: number
  total?: number
  bytesPerSecond?: number
  error?: string
  backgroundError?: string
  lastCheckedAt?: number
  settings?: UpdateSettings
  rollbackNotice?: { rapidExits: number; previousVersion?: string; releasesUrl: string }
}

const api = {
  minimize: () => ipcRenderer.send('wexora:minimize'),
  toggleMaximize: () => ipcRenderer.send('wexora:toggle-maximize'),
  close: () => ipcRenderer.send('wexora:close'),
  isMaximized: () => ipcRenderer.invoke('wexora:is-maximized') as Promise<boolean>,
  serverInfo: () => ipcRenderer.invoke('wexora:server-info') as Promise<WexoraServerInfo>,
  /** 首次打开内嵌浏览器时再启动反向代理，避免拖慢冷启动。 */
  ensureBrowserProxy: () => ipcRenderer.invoke('wexora:ensure-browser-proxy') as Promise<number>,
  /**
   * 后端（外部宿主 / alpha）就绪时回调一次。
   *
   * 窗口比后端先起来（缩短点击到可见的时间），前端据此把启动页切换成主界面。
   * 返回取消函数。
   */
  onBackendReady: (callback: (info: WexoraServerInfo) => void): (() => void) => {
    const listener = (_event: unknown, info: WexoraServerInfo): void => callback(info)
    ipcRenderer.on('wexora:backend-ready', listener)
    return () => {
      ipcRenderer.removeListener('wexora:backend-ready', listener)
    }
  },
  /** 手动要求主进程重新解析后端（启动失败时给用户使用）。 */
  retryBackend: () => ipcRenderer.send('wexora:retry-backend'),
  /** 内嵌浏览器（跨源 iframe）内执行选取脚本，仅主进程允许直接子 frame。 */
  browserFrameEval: (payload: { frameUrl?: string; script: string }) =>
    ipcRenderer.invoke('wexora:browser-frame-eval', payload) as Promise<{ ok: boolean; result?: unknown; error?: string }>,
  /** 截取主窗口指定矩形区域（DIP 像素），返回 PNG dataURL。 */
  captureRegion: (rect: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke('wexora:capture-region', rect) as Promise<{
      ok: boolean
      dataUrl?: string
      size?: { width: number; height: number }
      error?: string
    }>,
  /**
   * 顶部应用栏：请求主进程在 (x, y) 弹原生菜单。
   * @param name 'application'（应用）或 'edit'（编辑）
   * @param x/y 按钮左下角坐标（CSS px，主进程会按 DPI 换算）
   */
  openMenu: (name: 'application' | 'edit', x: number, y: number) =>
    ipcRenderer.invoke('wexora:menu', name, x, y) as Promise<void>,
  /** 顶部应用栏命令。 */
  command: (command: 'settings' | 'reload' | 'restart' | 'check-update') =>
    ipcRenderer.invoke('wexora:command', command) as Promise<void>,
  /**
   * 把当前主题的实际计算色回报给主进程，用来设置窗口背景与 Windows caption
   * 按钮色。色值由渲染进程从 `--wx-*`（桥接框架的 `--dsw-*`）读取，主进程不
   * 硬编码颜色，保证单一来源。
   */
  setThemeMode: (mode: { background: string; foreground: string }) =>
    ipcRenderer.send('wexora:theme-mode', mode),
  /** 主进程请求前端打开设置面板（可带分区名，如「系统」）。 */
  onOpenSettings: (callback: (section?: string) => void): (() => void) => {
    const listener = (_event: unknown, section?: string): void => callback(section)
    ipcRenderer.on('wexora:open-settings', listener)
    return () => {
      ipcRenderer.removeListener('wexora:open-settings', listener)
    }
  },
  /** 首次运行引导是否已看过（存主进程 userData，端口变化不影响）。 */
  getOnboardingSeen: () => ipcRenderer.invoke('wexora:onboarding-seen') as Promise<boolean>,
  setOnboardingSeen: () => ipcRenderer.send('wexora:onboarding-seen-set'),
  /** 重置「已看过」标记，下次启动重新显示引导（设置页「重新运行引导」用）。 */
  resetOnboardingSeen: () => ipcRenderer.invoke('wexora:onboarding-seen-reset') as Promise<void>,
  /**
   * 原生文件夹选择器。`title` 自定义标题，`multiSelections` 允许多选，
   * `defaultPath` 指定初始目录。返回 `{ canceled, paths }`（绝对路径）。
   */
  pickDirectory: (options?: { title?: string; defaultPath?: string; multiSelections?: boolean }) =>
    ipcRenderer.invoke('wexora:pick-directory', options) as Promise<{ canceled: boolean; paths: string[] }>,
  /** 选择要导入的技能 ZIP（可多选）。 */
  pickZipFile: (): Promise<{ canceled: boolean; paths: string[] }> =>
    ipcRenderer.invoke('wexora:pick-zip') as Promise<{ canceled: boolean; paths: string[] }>,
  /** 在系统文件管理器里打开一个路径（技能目录）。成功返回 true。 */
  openPath: (target: string): Promise<boolean> =>
    ipcRenderer.invoke('wexora:open-path', target) as Promise<boolean>,
  /** 系统通知：主进程统一执行持久化开关 / 分类 / 免打扰 / 前台抑制 / 去重，并支持点击深链动作。 */
  notify: (payload: NotifyPayload): Promise<boolean> =>
    ipcRenderer.invoke('wexora:notify', payload) as Promise<boolean>,
  getNotificationSettings: (): Promise<NotificationSettings> =>
    ipcRenderer.invoke('wexora:notification-settings') as Promise<NotificationSettings>,
  setNotificationSettings: (patch: NotificationSettingsPatch): Promise<NotificationSettings> =>
    ipcRenderer.invoke('wexora:notification-settings-set', patch) as Promise<NotificationSettings>,
  getNotificationStatus: (): Promise<NotificationStatus> =>
    ipcRenderer.invoke('wexora:notification-status') as Promise<NotificationStatus>,
  openSystemNotificationSettings: (): Promise<boolean> =>
    ipcRenderer.invoke('wexora:notification-open-system-settings') as Promise<boolean>,
  onNotificationSettings: (callback: (settings: NotificationSettings) => void): (() => void) => {
    const listener = (_event: unknown, settings: NotificationSettings): void => callback(settings)
    ipcRenderer.on('wexora:notification-settings', listener)
    return () => {
      ipcRenderer.removeListener('wexora:notification-settings', listener)
    }
  },
  setAttentionCount: (count: number): Promise<number> =>
    ipcRenderer.invoke('wexora:set-attention-count', count) as Promise<number>,
  onNotificationAction: (callback: (action: NotificationAction) => void): (() => void) => {
    const listener = (_event: unknown, action: NotificationAction): void => callback(action)
    ipcRenderer.on('wexora:notification-action', listener)
    return () => {
      ipcRenderer.removeListener('wexora:notification-action', listener)
    }
  },
  /** 在当前窗口直接打开设置面板（可指定分区，如 'system'）。 */
  openSettings: (section?: string): Promise<void> =>
    ipcRenderer.invoke('wexora:open-settings', section) as Promise<void>,
  /** P3-10：开机自启当前是否开启。 */
  getLoginItem: (): Promise<boolean> => ipcRenderer.invoke('wexora:login-item') as Promise<boolean>,
  /** P3-10：设置开机自启。 */
  setLoginItem: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke('wexora:login-item-set', enabled) as Promise<boolean>,
  /** P3-9：当前安装版本（打包后 = package.json 的 version）。 */
  appVersion: (): Promise<string> => ipcRenderer.invoke('wexora:app-version') as Promise<string>,
  /** P3-9：当前更新状态（面板首次渲染时取，避免错过推送）。 */
  getUpdateState: (): Promise<UpdateState> => ipcRenderer.invoke('wexora:update-state') as Promise<UpdateState>,
  /** P3-9：检查更新（GitHub Releases；源在打包期写入 app-update.yml）。 */
  checkUpdate: (): Promise<UpdateState> => ipcRenderer.invoke('wexora:update-check') as Promise<UpdateState>,
  /** P3-9：下载更新（检查到新版本后；进度经 onUpdateState 推送）。 */
  downloadUpdate: (): Promise<UpdateState> =>
    ipcRenderer.invoke('wexora:update-download') as Promise<UpdateState>,
  /** 取消正在进行的更新下载（保留已下载块以便重试）。 */
  cancelUpdateDownload: (): Promise<UpdateState> =>
    ipcRenderer.invoke('wexora:update-cancel-download') as Promise<UpdateState>,
  /** 更新偏好（自动检查 / 自动下载 / 退出时安装 / 静默安装 / 通道 / 更新通知）。 */
  setUpdateSettings: (patch: UpdateSettingsPatch): Promise<UpdateState> =>
    ipcRenderer.invoke('wexora:update-settings-set', patch) as Promise<UpdateState>,
  /** P3-9：确认后退出并安装（已下载完成）。 */
  installUpdate: (): Promise<UpdateState> =>
    ipcRenderer.invoke('wexora:update-install') as Promise<UpdateState>,
  /** P3-9：更新状态推送（检查 / 下载进度 / 完成 / 错误）。 */
  onUpdateState: (callback: (state: UpdateState) => void): (() => void) => {
    const listener = (_event: unknown, state: UpdateState): void => callback(state)
    ipcRenderer.on('wexora:update-state', listener)
    return () => {
      ipcRenderer.removeListener('wexora:update-state', listener)
    }
  },
  /** P3-11：在新窗口打开（可指定会话）。 */
  openWindow: (sessionId?: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('wexora:open-window', sessionId) as Promise<{ ok: boolean }>,
  /** P3-12：读主进程日志尾部。 */
  logs: (limit?: number): Promise<{ ok: boolean; path: string; lines: string[]; total: number; error?: string }> =>
    ipcRenderer.invoke('wexora:logs', limit) as Promise<{ ok: boolean; path: string; lines: string[]; total: number; error?: string }>,
}

contextBridge.exposeInMainWorld('wexora', api)

declare global {
  interface Window {
    wexora?: typeof api
  }
}
