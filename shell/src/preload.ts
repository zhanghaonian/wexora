/**
 * 渲染进程侧的壳桥：窗口控制 + 后端信息。
 *
 * contextIsolation 打开、nodeIntegration 关闭，渲染进程只能通过 `window.wexora`
 * 调用这里暴露的少量能力；浏览器 dev 模式下该对象不存在，前端按无壳处理。
 */
import { contextBridge, ipcRenderer } from 'electron'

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
}

const api = {
  minimize: () => ipcRenderer.send('wexora:minimize'),
  toggleMaximize: () => ipcRenderer.send('wexora:toggle-maximize'),
  close: () => ipcRenderer.send('wexora:close'),
  isMaximized: () => ipcRenderer.invoke('wexora:is-maximized') as Promise<boolean>,
  serverInfo: () => ipcRenderer.invoke('wexora:server-info') as Promise<WexoraServerInfo>,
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
  /**
   * 顶部应用栏：请求主进程在 (x, y) 弹原生菜单。
   * @param name 'application'（应用）或 'edit'（编辑）
   * @param x/y 按钮左下角坐标（CSS px，主进程会按 DPI 换算）
   */
  openMenu: (name: 'application' | 'edit', x: number, y: number) =>
    ipcRenderer.invoke('wexora:menu', name, x, y) as Promise<void>,
  /** 顶部应用栏命令：settings / reload / restart。 */
  command: (command: 'settings' | 'reload' | 'restart') =>
    ipcRenderer.invoke('wexora:command', command) as Promise<void>,
  /**
   * 把当前主题的实际计算色回报给主进程，用来设置窗口背景与 Windows caption
   * 按钮色。色值由渲染进程从 `--wx-*`（桥接框架的 `--dsw-*`）读取，主进程不
   * 硬编码颜色，保证单一来源。
   */
  setThemeMode: (mode: { background: string; foreground: string }) =>
    ipcRenderer.send('wexora:theme-mode', mode),
  /** 主进程请求前端打开设置面板（顶部菜单「打开设置…」）。 */
  onOpenSettings: (callback: () => void): (() => void) => {
    const listener = (): void => callback()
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
  /** 插件市场账本（存主进程 userData，静态端口变化不丢）。 */
  getMarketState: (): Promise<unknown> => ipcRenderer.invoke('wexora:market-state'),
  setMarketState: (state: unknown): void => ipcRenderer.send('wexora:market-state-set', state),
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
}

contextBridge.exposeInMainWorld('wexora', api)

declare global {
  interface Window {
    wexora?: typeof api
  }
}
