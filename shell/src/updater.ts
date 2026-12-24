/**
 * 版本更新（P3-9）：electron-updater + GitHub Releases。
 *
 * 更新源在打包期由 electron-builder 写进 `resources/app-update.yml`
 * （`package.json` 的 `build.publish`），运行期不需要用户填地址：
 *
 *   检查 → 差分下载（带进度）→ 校验 sha512 / 签名 → 退出时静默安装并重启。
 *
 * 渲染进程通过 preload 的 `checkUpdate` / `downloadUpdate` / `installUpdate`
 * 驱动，状态经 `wexora:update-state` 推送；`getUpdateState` 供面板首次渲染
 * 时取当前状态（面板可能晚于检查完成才打开）。
 *
 * 开发模式（`app.isPackaged === false`）没有 `app-update.yml`，直接给出
 * `unsupported`，不调用 electron-updater，避免它抛「找不到更新配置」。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, ipcMain } from 'electron'
import { autoUpdater, type UpdateInfo } from 'electron-updater'

export type UpdatePhase =
  | 'idle'
  /** 开发模式 / 未打包，无更新源。 */
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateState {
  phase: UpdatePhase
  /** 当前安装版本（`app.getVersion()`）。 */
  currentVersion: string
  /** 远端版本（available / downloading / downloaded 时有值）。 */
  version?: string
  /** 发行说明（GitHub Release body）。 */
  notes?: string
  /** 下载百分比 0-100。 */
  percent?: number
  /** 已下载字节。 */
  received?: number
  /** 总字节（0 表示未知）。 */
  total?: number
  error?: string
}

/** 渲染进程窗口（状态推送目标）。 */
let window: BrowserWindow | null = null
let state: UpdateState = { phase: 'idle', currentVersion: app.getVersion() }
let initialized = false

function broadcast(): void {
  if (window === null || window.isDestroyed()) return
  window.webContents.send('wexora:update-state', state)
}

function setState(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch }
  broadcast()
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 是否存在更新源配置文件。
 *
 * `app.isPackaged === true` 只表示从 asar 运行——`electron-builder --dir` 产出的
 * `win-unpacked/Wexora.exe` 也让 `app.isPackaged` 为真，但那种解包目录里根本没有
 * `resources/app-update.yml`（只有 NSIS 安装包才写入）。若直接调 electron-updater，
 * 会抛出难看的 `ENOENT: ... app-update.yml`。这里在调用前先探测，给出友好降级。
 */
function hasUpdateConfig(): boolean {
  const resources = app.getAppPath().includes('app.asar')
    ? path.join(path.dirname(app.getAppPath()), 'app-update.yml')
    : path.join(process.resourcesPath, 'app-update.yml')
  if (existsSync(resources)) return true
  return existsSync(resources.replace(/\.yml$/, '.yaml'))
}

/** 把底层报错转成用户可读文案，避免把 ENOENT 长路径直接丢到设置页。 */
function friendlyError(error: unknown): string {
  const raw = messageOf(error)
  if (/ENOENT|app-update\.ya?ml|Could not find|no such file/i.test(raw)) {
    return '当前为解包或开发环境，不含更新配置；请使用正式安装包以启用自动更新。'
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|getaddrinfo|network|socket/i.test(raw)) {
    return '无法连接更新服务器，请检查网络后重试。'
  }
  if (/404|Not Found/i.test(raw)) {
    return '远端暂未找到发行包，请稍后再试或直接访问 GitHub Releases。'
  }
  return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw
}

/** 是否具备自动更新条件（打包 + 存在 app-update.yml）。 */
function canUpdate(): boolean {
  return app.isPackaged && hasUpdateConfig()
}

/** `releaseNotes` 可能是 string / ReleaseNoteInfo[] / null，统一成文本。 */
function notesOf(info: UpdateInfo): string | undefined {
  const notes = info.releaseNotes
  if (typeof notes === 'string' && notes.length > 0) return notes
  if (Array.isArray(notes) && notes.length > 0) {
    return notes
      .map((note) => (note.version.length > 0 ? `${note.version}\n${note.note ?? ''}` : note.note ?? ''))
      .join('\n\n')
      .trim()
  }
  return undefined
}

export interface UpdaterLogger {
  log(message: string): void
  warn(message: string): void
}

/**
 * 挂载更新器：订阅 electron-updater 事件、注册 IPC。
 *
 * 幂等：重复调用只生效一次（`bindIpc` 与 `whenReady` 各调一次的场景）。
 */
export function initUpdater(win: BrowserWindow, logger: UpdaterLogger): void {
  if (initialized) {
    window = win
    return
  }
  initialized = true
  window = win

  // 手动下载 / 手动安装：用户点「下载」「安装并重启」才走下一步。
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease = false
  autoUpdater.logger = {
    info: (message: unknown) => logger.log(`[updater] ${String(message)}`),
    warn: (message: unknown) => logger.warn(`[updater] ${String(message)}`),
    error: (message: unknown) => logger.warn(`[updater][error] ${String(message)}`),
    debug: () => undefined,
  }

  autoUpdater.on('checking-for-update', () => {
    setState({ phase: 'checking', error: undefined })
  })
  autoUpdater.on('update-available', (info: UpdateInfo) => {
    setState({
      phase: 'available',
      version: info.version,
      error: undefined,
      ...(notesOf(info) === undefined ? {} : { notes: notesOf(info) }),
    })
  })
  autoUpdater.on('update-not-available', () => {
    setState({ phase: 'not-available', version: undefined, notes: undefined, error: undefined })
  })
  autoUpdater.on('download-progress', (progress) => {
    setState({
      phase: 'downloading',
      percent: progress.percent,
      received: progress.transferred,
      total: progress.total,
    })
  })
  autoUpdater.on('update-downloaded', () => {
    setState({ phase: 'downloaded', percent: 100 })
  })
  autoUpdater.on('error', (error) => {
    setState({ phase: 'error', error: friendlyError(error) })
  })

  ipcMain.handle('wexora:app-version', () => app.getVersion())
  ipcMain.handle('wexora:update-state', () => state)

  ipcMain.handle('wexora:update-check', async () => {
    if (!canUpdate()) {
      setState({ phase: 'unsupported', error: '当前为解包或开发环境，不含更新配置；请使用正式安装包以启用自动更新。' })
      return state
    }
    setState({ phase: 'checking', error: undefined })
    try {
      const result = await autoUpdater.checkForUpdates()
      const notes = result === null ? undefined : notesOf(result.updateInfo)
      if (notes !== undefined) setState({ notes })
      return state
    } catch (error) {
      setState({ phase: 'error', error: friendlyError(error) })
      return state
    }
  })

  ipcMain.handle('wexora:update-download', async () => {
    if (state.phase !== 'available' && state.phase !== 'error') return state
    setState({ phase: 'downloading', percent: 0, received: 0, total: 0, error: undefined })
    try {
      await autoUpdater.downloadUpdate()
    } catch (error) {
      // 回到 available，让「下载更新」按钮可重试；错误文本照常展示。
      setState({ phase: 'available', error: friendlyError(error) })
    }
    return state
  })

  ipcMain.on('wexora:update-install', () => {
    if (state.phase !== 'downloaded') return
    // 非静默（安装器可见）+ 装完自动重启。
    autoUpdater.quitAndInstall(false, true)
  })
}

/** 当前状态（菜单 / 测试用）。 */
export function getUpdateState(): UpdateState {
  return state
}

/** 主动检查一次（菜单「检查更新」用）。 */
export async function checkForUpdates(): Promise<UpdateState> {
  if (!canUpdate()) {
    setState({ phase: 'unsupported', error: '当前为解包或开发环境，不含更新配置；请使用正式安装包以启用自动更新。' })
    return state
  }
  setState({ phase: 'checking', error: undefined })
  try {
    const result = await autoUpdater.checkForUpdates()
    const notes = result === null ? undefined : notesOf(result.updateInfo)
    if (notes !== undefined) setState({ notes })
  } catch (error) {
    setState({ phase: 'error', error: friendlyError(error) })
  }
  return state
}