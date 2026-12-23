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
    setState({ phase: 'error', error: messageOf(error) })
  })

  ipcMain.handle('wexora:app-version', () => app.getVersion())
  ipcMain.handle('wexora:update-state', () => state)

  ipcMain.handle('wexora:update-check', async () => {
    if (!app.isPackaged) {
      setState({ phase: 'unsupported', error: '开发模式不支持自动更新（打包后可用）' })
      return state
    }
    setState({ phase: 'checking', error: undefined })
    try {
      const result = await autoUpdater.checkForUpdates()
      const notes = result === null ? undefined : notesOf(result.updateInfo)
      if (notes !== undefined) setState({ notes })
      return state
    } catch (error) {
      setState({ phase: 'error', error: messageOf(error) })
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
      setState({ phase: 'available', error: messageOf(error) })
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
  if (!app.isPackaged) {
    setState({ phase: 'unsupported', error: '开发模式不支持自动更新（打包后可用）' })
    return state
  }
  setState({ phase: 'checking', error: undefined })
  try {
    const result = await autoUpdater.checkForUpdates()
    const notes = result === null ? undefined : notesOf(result.updateInfo)
    if (notes !== undefined) setState({ notes })
  } catch (error) {
    setState({ phase: 'error', error: messageOf(error) })
  }
  return state
}