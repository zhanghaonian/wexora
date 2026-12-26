/**
 * 版本更新：electron-updater + GitHub Releases。
 *
 * 能力边界：
 *   - 桌面安装包只走这里（壳主进程）；服务端 `services/updater.ts` 仅服务自定义
 *     `WEXORA_UPDATE_URL` manifest 的 sidecar 场景，不替换 Electron 主程序。
 *   - 单一 60s 启动检查定时器（`main.ts` 不再重复挂一次）+ 每 4h 周期检查 +
 *     系统唤醒后补查；并发检查合并为一个 in-flight Promise，自动检查有冷却窗口。
 *   - 后台检查失败不会把「已下载待安装」状态冲掉；下载支持取消与断点差分重试；
 *   - 安装前确认对话框（避免误杀正在运行的智能体任务）+ 可选静默安装；
 *   - 启动健康追踪区分「正常退出」与「60s 内异常退出」，连续 3 次异常才弹回滚指引。
 */
import fs from 'node:fs'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { autoUpdater, type UpdateInfo } from 'electron-updater'
import { createRequire } from 'node:module'
import {
  DEFAULT_UPDATE_SETTINGS,
  cleanReleaseNotes,
  compareVersions,
  messageOfUpdateError,
  mergeUpdateSettings,
  normalizeUpdateSettings,
  type UpdateSettings,
} from './update-policy'
import type { NotifyPayload } from './notification-policy'

export type UpdatePhase =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export type UpdateCheckSource = 'manual' | 'auto' | 'menu'

export interface UpdateState {
  phase: UpdatePhase
  currentVersion: string
  version?: string
  notes?: string
  releaseDate?: string
  percent?: number
  received?: number
  total?: number
  bytesPerSecond?: number
  error?: string
  /** 后台自动检查失败等非阻断错误（不覆盖当前可用/已下载状态）。 */
  backgroundError?: string
  lastCheckedAt?: number
  settings: UpdateSettings
  rollbackNotice?: { rapidExits: number; previousVersion?: string; releasesUrl: string }
}

export interface UpdaterLogger {
  log(message: string): void
  warn(message: string): void
}

export interface UpdaterHooks {
  /** 发送原生系统通知（由主进程通知中心注入，自动套用免打扰与去重）。 */
  notify?: (payload: NotifyPayload) => boolean
}

const RELEASES_URL = 'https://github.com/zhanghaonian/wexora/releases'
const UNSUPPORTED_MESSAGE = '当前为解包或开发环境，不含更新配置；请使用正式安装包以启用自动更新。'
const STARTUP_CHECK_DELAY_MS = 60_000
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60_000
const AUTO_CHECK_COOLDOWN_MS = 5 * 60_000

let getWindows: () => BrowserWindow[] = () => []
let loggerRef: UpdaterLogger = { log: () => undefined, warn: () => undefined }
let hooks: UpdaterHooks = {}
let state: UpdateState = {
  phase: 'idle',
  currentVersion: app.getVersion(),
  settings: { ...DEFAULT_UPDATE_SETTINGS },
}
let initialized = false

let checkPromise: Promise<UpdateState> | null = null
let checkSource: UpdateCheckSource = 'manual'
let phaseBeforeCheck: UpdatePhase = 'idle'
let lastAutoCheckAt = 0

type DownloadCancellationToken = NonNullable<Parameters<typeof autoUpdater.downloadUpdate>[0]>
// 从 electron-updater 自身位置解析 builder-util-runtime，确保拿到同一个模块实例（嵌套依赖时不会错用顶层副本）。
const CancellationTokenClass = (
  createRequire(require.resolve('electron-updater'))('builder-util-runtime') as {
    CancellationToken: new () => DownloadCancellationToken
  }
).CancellationToken

let downloadPromise: Promise<UpdateState> | null = null
let downloadToken: DownloadCancellationToken | null = null
let installTriggered = false
let lastNotifiedKey: string | undefined

let autoCheckTimer: ReturnType<typeof setTimeout> | undefined
let periodicTimer: ReturnType<typeof setInterval> | undefined
let resumeTimer: ReturnType<typeof setTimeout> | undefined

function broadcast(): void {
  for (const target of getWindows()) {
    if (!target.isDestroyed()) target.webContents.send('wexora:update-state', state)
  }
}

function setState(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch }
  broadcast()
}

function isZh(): boolean {
  try {
    return app.getLocale().toLowerCase().startsWith('zh')
  } catch {
    return true
  }
}

function text(zh: string, en: string): string {
  return isZh() ? zh : en
}

function hasUpdateConfig(): boolean {
  const resources = app.getAppPath().includes('app.asar')
    ? path.join(path.dirname(app.getAppPath()), 'app-update.yml')
    : path.join(process.resourcesPath, 'app-update.yml')
  if (existsSync(resources)) return true
  return existsSync(resources.replace(/\.yml$/, '.yaml'))
}

function canUpdate(): boolean {
  return app.isPackaged && hasUpdateConfig()
}

function notesOf(info: UpdateInfo): string | undefined {
  const notes = info.releaseNotes
  if (typeof notes === 'string') return cleanReleaseNotes(notes)
  if (Array.isArray(notes) && notes.length > 0) {
    const raw = notes
      .map((note) => (note.version.length > 0 ? `${note.version}\n${note.note ?? ''}` : note.note ?? ''))
      .join('\n\n')
      .trim()
    return cleanReleaseNotes(raw)
  }
  return undefined
}

function applySettingsToAutoUpdater(settings: UpdateSettings): void {
  autoUpdater.autoDownload = settings.autoDownload
  autoUpdater.autoInstallOnAppQuit = settings.autoInstallOnQuit
  autoUpdater.allowPrerelease = settings.channel === 'beta'
  autoUpdater.allowDowngrade = settings.channel === 'beta'
  autoUpdater.fullChangelog = true
  if (settings.autoInstallOnQuit && state.phase === 'downloaded') {
    // electron-updater 只在下载完成且当时 autoInstallOnQuit=true 时自动挂退出钩子；
    // 用户下载后才开启开关时补挂一次。
    (autoUpdater as unknown as { addQuitHandler?: () => void }).addQuitHandler?.()
  }
}

function updatePreferencesFile(): string {
  return path.join(app.getPath('userData'), 'update-settings.json')
}

function loadUpdateSettings(): UpdateSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(updatePreferencesFile(), 'utf8')) as Record<string, unknown>
    if (typeof raw.lastNotifiedKey === 'string') lastNotifiedKey = raw.lastNotifiedKey
    return normalizeUpdateSettings(raw)
  } catch {
    return { ...DEFAULT_UPDATE_SETTINGS }
  }
}

function persistUpdateSettings(settings: UpdateSettings): void {
  const file = updatePreferencesFile()
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify({ ...settings, lastNotifiedKey: lastNotifiedKey ?? null }, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    loggerRef.warn(`[updater] 保存更新设置失败：${String(error)}`)
  }
}

function updateSettings(patch: unknown): UpdateState {
  const next = mergeUpdateSettings(state.settings, patch)
  const previousAutoCheck = state.settings.autoCheck
  state = { ...state, settings: next }
  applySettingsToAutoUpdater(next)
  persistUpdateSettings(next)
  if (next.autoCheck && !previousAutoCheck) scheduleAutoCheckSoon(2_000)
  broadcast()
  return state
}

function notifyOnce(key: string, payload: Omit<NotifyPayload, 'category' | 'key'>): void {
  if (!state.settings.notify || hooks.notify === undefined || lastNotifiedKey === key) return
  lastNotifiedKey = key
  persistUpdateSettings(state.settings)
  hooks.notify({ ...payload, category: 'update', key: `updater:${key}` })
}

export interface UpdaterLoggerInit {
  log(message: string): void
  warn(message: string): void
}

/**
 * 挂载更新器：订阅 electron-updater 事件、注册 IPC 与自动检查调度。
 * 幂等：重复调用只更新窗口提供函数与通知回调，不重复注册监听器。
 */
/** 注入原生系统通知发送器（在 initUpdater 前调用一次即可）。 */
export function setUpdateNotificationSender(notify: (payload: NotifyPayload) => boolean): void {
  hooks = { notify }
}

export function initUpdater(
  target: BrowserWindow | (() => BrowserWindow[]),
  logger: UpdaterLoggerInit,
): void {
  const resolveWindows = (): BrowserWindow[] => (typeof target === 'function' ? target() : [target])
  loggerRef = logger
  if (initialized) {
    getWindows = resolveWindows
    return
  }
  initialized = true
  getWindows = resolveWindows

  const settings = loadUpdateSettings()
  state = { ...state, settings }
  applySettingsToAutoUpdater(settings)

  autoUpdater.logger = {
    info: (message: unknown) => logger.log(`[updater] ${String(message)}`),
    warn: (message: unknown) => logger.warn(`[updater] ${String(message)}`),
    error: (message: unknown) => logger.warn(`[updater][error] ${String(message)}`),
    debug: () => undefined,
  }

  autoUpdater.on('checking-for-update', () => {
    // phase 已由 performCheck 设置，这里仅确保手动检查的错误标记清空。
  })
  autoUpdater.on('update-available', (info: UpdateInfo) => {
    const notes = notesOf(info)
    const releaseDate = typeof info.releaseDate === 'string' ? info.releaseDate : undefined
    setState({
      phase: 'available',
      version: info.version,
      ...(notes === undefined ? {} : { notes }),
      ...(releaseDate === undefined ? {} : { releaseDate }),
      percent: undefined,
      received: undefined,
      total: undefined,
      bytesPerSecond: undefined,
      error: undefined,
      backgroundError: undefined,
      lastCheckedAt: Date.now(),
    })
    // 手动检查（用户在设置页）已有界面反馈；自动检查且窗口不在前台时通知中心会自动投递。
    if (checkSource === 'auto') {
      notifyOnce(`available:${info.version}`, {
        title: text(`发现新版本 ${info.version}`, `Version ${info.version} available`),
        body: text(`当前版本 ${app.getVersion()}。点击通知查看更新说明并下载。`, `You have ${app.getVersion()}. Click to review notes and download.`),
        action: { type: 'update' },
      })
    }
  })
  autoUpdater.on('update-not-available', () => {
    // 已下载更新不应被滞后的无更新结果覆盖。
    if (state.phase === 'downloaded' || state.phase === 'downloading') return
    setState({
      phase: 'not-available',
      version: undefined,
      notes: undefined,
      releaseDate: undefined,
      percent: undefined,
      error: undefined,
      backgroundError: undefined,
      lastCheckedAt: Date.now(),
    })
  })
  autoUpdater.on('download-progress', (progress) => {
    if (downloadToken?.cancelled) return
    setState({
      phase: 'downloading',
      percent: progress.percent,
      received: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond,
      error: undefined,
    })
  })
  autoUpdater.on('update-downloaded', (event) => {
    const version = event.version || state.version
    setState({
      phase: 'downloaded',
      version,
      percent: 100,
      error: undefined,
      backgroundError: undefined,
    })
    notifyOnce(`downloaded:${version ?? 'unknown'}`, {
      title: text('更新已下载，可随时安装', 'Update downloaded and ready'),
      body: text(
        `版本 ${version ?? ''} 已准备就绪。点击通知前往「设置 → 系统」安装并重启。`,
        `Version ${version ?? ''} is ready. Click to install and restart in System settings.`,
      ),
      action: { type: 'update' },
    })
  })
  autoUpdater.on('update-cancelled', (info: UpdateInfo) => {
    if (state.phase === 'installing') return
    setState({
      phase: info.version !== undefined ? 'available' : 'available',
      version: info.version || state.version,
      percent: undefined,
      received: undefined,
      total: undefined,
      bytesPerSecond: undefined,
      error: undefined,
    })
  })
  autoUpdater.on('error', (error: Error) => {
    const friendly = shortRawError(error)
    loggerRef.warn(`[updater] error: ${messageForLog(error)}`)
    // 下载中的错误由 downloadUpdate Promise catch 分支统一处理；安装阶段由界面处理。
    if (state.phase === 'installing') {
      setState({ phase: 'downloaded', error: friendly })
      return
    }
    if (downloadToken?.cancelled || /cancelled|canceled/i.test(error.message)) return
    // 已下载更新保持可安装；自动检查失败仅记 backgroundError，不顶掉用户手头的新版本。
    if (state.phase === 'downloaded') {
      setState({ backgroundError: friendly })
      return
    }
    if (state.phase === 'downloading') return
    if (state.phase === 'checking' && checkSource !== 'auto') {
      setState({ phase: 'error', error: friendly, lastCheckedAt: Date.now() })
      return
    }
    if (state.phase === 'checking') {
      const fallback = phaseBeforeCheck === 'checking' ? 'idle' : phaseBeforeCheck
      setState({ phase: fallback, backgroundError: friendly, error: undefined, lastCheckedAt: Date.now() })
      return
    }
    if (state.phase === 'available' && checkSource === 'auto') {
      setState({ backgroundError: friendly })
      return
    }
    setState({ phase: 'error', error: friendly, lastCheckedAt: Date.now() })
  })

  ipcMain.handle('wexora:app-version', () => app.getVersion())
  ipcMain.handle('wexora:update-state', () => state)
  ipcMain.handle('wexora:update-check', (_event, source?: unknown) =>
    checkForUpdates(source === 'menu' ? 'menu' : 'manual'),
  )
  ipcMain.handle('wexora:update-download', () => startDownload())
  ipcMain.handle('wexora:update-cancel-download', () => cancelDownload())
  ipcMain.handle('wexora:update-settings-set', (_event, patch?: unknown) => updateSettings(patch))
  ipcMain.handle('wexora:update-install', () => installDownloadedUpdate())
  // 兼容旧版 `ipcRenderer.send('wexora:update-install')` 调用。
  ipcMain.on('wexora:update-install', () => {
    void installDownloadedUpdate()
  })
  ipcMain.handle('wexora:update-rollback-info', () => state.rollbackNotice ?? null)
  ipcMain.handle('wexora:update-open-releases', async () => {
    await shell.openExternal(RELEASES_URL)
    return true
  })

  // E-10 / 文档对齐：应用启动 60s 后首次自动检查（未开启自动检查或未打包时内部跳过）。
  autoCheckTimer = setTimeout(() => {
    void checkForUpdates('auto').catch(() => undefined)
  }, 60_000)
  if (typeof autoCheckTimer.unref === 'function') autoCheckTimer.unref()

  periodicTimer = setInterval(() => {
    void checkForUpdates('auto').catch(() => undefined)
  }, PERIODIC_CHECK_INTERVAL_MS)
  if (typeof periodicTimer.unref === 'function') periodicTimer.unref()

  try {
    powerMonitor.on('resume', () => {
      if (state.settings.autoCheck) scheduleAutoCheckSoon(30_000)
    })
  } catch {
    /* 测试或 headless 环境无 powerMonitor */
  }

  void trackStartupHealth().catch(() => undefined)
}

function messageForLog(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortRawError(error: unknown): string {
  const raw = messageOfUpdateError(error)
  return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw
}

function scheduleAutoCheckSoon(delayMs: number): void {
  if (autoCheckTimer !== undefined) clearTimeout(autoCheckTimer)
  autoCheckTimer = setTimeout(() => {
    void checkForUpdates('auto').catch(() => undefined)
  }, delayMs)
  if (typeof autoCheckTimer.unref === 'function') autoCheckTimer.unref()
}

async function performCheck(source: UpdateCheckSource): Promise<UpdateState> {
  const now = Date.now()
  if (source === 'auto') {
    if (!state.settings.autoCheck) return state
    if (now - lastAutoCheckAt < AUTO_CHECK_COOLDOWN_MS) return state
    lastAutoCheckAt = now
    // 正在下载或安装时不要为后台检查切换 phase。
    if (state.phase === 'downloading' || state.phase === 'installing') return state
  }
  if (checkPromise !== null) return checkPromise

  phaseBeforeCheck = state.phase === 'checking' ? phaseBeforeCheck : state.phase
  checkSource = source
  setState({ phase: 'checking', error: undefined, backgroundError: undefined })
  checkPromise = (async () => {
    try {
      const result = await autoUpdater.checkForUpdates()
      if (result === null || state.phase !== 'checking') {
        if (state.phase === 'checking' && phaseBeforeCheck !== 'checking') setState({ phase: phaseBeforeCheck })
        return state
      }
      const info = result.updateInfo
      const notes = notesOf(info)
      if (compareVersions(info.version, app.getVersion()) > 0) {
        setState({
          phase: 'available',
          version: info.version,
          ...(notes === undefined ? {} : { notes }),
          lastCheckedAt: Date.now(),
        })
      } else {
        setState({ phase: 'not-available', lastCheckedAt: Date.now() })
      }
      return state
    } catch (error) {
      const friendly = shortRawError(error)
      if (phaseBeforeCheck === 'downloaded' || phaseBeforeCheck === 'downloading') {
        setState({ phase: phaseBeforeCheck, backgroundError: friendly, error: undefined, lastCheckedAt: Date.now() })
      } else if (phaseBeforeCheck === 'available') {
        // 已有可用更新时，检查失败只提示错误，保留「下载更新」入口供直接重试。
        setState({ phase: 'available', error: friendly, backgroundError: undefined, lastCheckedAt: Date.now() })
      } else if (source === 'auto') {
        const fallback = phaseBeforeCheck === 'checking' ? 'idle' : phaseBeforeCheck
        setState({ phase: fallback, backgroundError: friendly, error: undefined, lastCheckedAt: Date.now() })
      } else {
        setState({ phase: 'error', error: friendly, lastCheckedAt: Date.now() })
      }
      return state
    } finally {
      checkPromise = null
      checkSource = 'manual'
    }
  })()
  return checkPromise
}

async function startDownload(): Promise<UpdateState> {
  if (downloadPromise !== null) return downloadPromise
  if (state.phase !== 'available') return state
  const token = new CancellationTokenClass()
  downloadToken = token
  setState({ phase: 'downloading', percent: 0, received: 0, total: 0, bytesPerSecond: 0, error: undefined })
  downloadPromise = (async () => {
    try {
      await autoUpdater.downloadUpdate(token)
      return state
    } catch (error) {
      if (token.cancelled || (error instanceof Error && error.name === 'CancellationError')) {
        setState({ phase: 'available', percent: undefined, bytesPerSecond: undefined, error: undefined })
      } else {
        // 保留 version 与错误原因，让用户可以直接重试下载（差分块会复用）。
        setState({ phase: 'available', percent: undefined, bytesPerSecond: undefined, error: shortRawError(error) })
      }
      return state
    } finally {
      downloadToken = null
      downloadPromise = null
    }
  })()
  return downloadPromise
}

async function cancelDownload(): Promise<UpdateState> {
  if (downloadToken !== null && !downloadToken.cancelled) {
    downloadToken.cancel()
    setState({ phase: 'available', percent: undefined, bytesPerSecond: undefined })
  }
  return state
}

async function installDownloadedUpdate(): Promise<UpdateState> {
  if (state.phase !== 'downloaded' || installTriggered) return state
  const version = state.version ?? ''
  try {
    const targetWindow = getWindows().find((w) => !w.isDestroyed()) ?? null
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      title: text('安装更新并重启？', 'Install update and restart?'),
      message: version.length > 0 ? text(`即将安装版本 ${version} 并重启 Wexora`, `Wexora ${version} will be installed and restarted`) : text('即将安装更新并重启', 'Install update and restart'),
      detail: text(
        '安装前请确认当前没有正在运行的智能体任务或未保存的终端操作。已下载的安装包已完成 SHA-512 与签名校验。',
        'Make sure no agent tasks or unsaved terminal work are running. The downloaded installer already passed SHA-512 and signature checks.',
      ),
      buttons: [text('立即安装并重启', 'Install and restart now'), text('稍后', 'Later')],
      defaultId: 0,
      cancelId: 1,
    }
    const result = targetWindow !== null
      ? await dialog.showMessageBox(targetWindow, options)
      : await dialog.showMessageBox(options)
    if (result.response !== 0) return state
  } catch {
    /* 对话框不可用时继续安装（用户已点击安装按钮） */
  }

  installTriggered = true
  markCleanExit()
  recordInstallHistory(version)
  setState({ phase: 'installing', error: undefined })
  try {
    autoUpdater.quitAndInstall(state.settings.silentInstall, true)
  } catch (error) {
    installTriggered = false
    setState({ phase: 'downloaded', error: shortRawError(error) })
  }
  // 给调用方一个明确返回值；正常情况下进程随后退出。
  return state
}

const RELEASES_URL_VALUE = RELEASES_URL

function updateHistoryFile(): string {
  return path.join(app.getPath('userData'), 'update-history.json')
}

function bootHealthFile(): string {
  return path.join(app.getPath('userData'), 'boot-health.json')
}

function recordInstallHistory(targetVersion?: string): void {
  try {
    fs.writeFileSync(
      updateHistoryFile(),
      JSON.stringify({ fromVersion: app.getVersion(), targetVersion: targetVersion ?? null, installedAt: Date.now() }, null, 2),
      'utf8',
    )
  } catch {
    /* 记录失败不阻断安装 */
  }
}

interface BootHealthRecord {
  version?: string
  unconfirmedSince?: number
  confirmedAt?: number
  cleanExit?: boolean
  rapidExits?: number
}

function writeBootHealth(record: BootHealthRecord): void {
  const file = bootHealthFile()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    /* ignore */
  }
}

/**
 * 标记本次退出为用户/系统主动正常退出（安装、重启、正常关闭均算）。
 * 这样用户在启动 60s 内正常关闭应用不会被误判为「新版本崩溃」。
 */
export function markCleanExit(): void {
  try {
    const current: BootHealthRecord = JSON.parse(fs.readFileSync(bootHealthFile(), 'utf8')) as BootHealthRecord
    writeBootHealth({ ...current, version: current.version ?? app.getVersion(), cleanExit: true })
  } catch {
    writeBootHealth({ version: app.getVersion(), cleanExit: true, rapidExits: 0 })
  }
}

async function trackStartupHealth(): Promise<void> {
  const file = bootHealthFile()
  let prev: BootHealthRecord = {}
  try {
    prev = JSON.parse(fs.readFileSync(file, 'utf8')) as BootHealthRecord
  } catch {
    prev = {}
  }
  let rapidExits = 0
  const now = Date.now()
  if (
    prev.version === app.getVersion() &&
    prev.cleanExit !== true &&
    typeof prev.unconfirmedSince === 'number' &&
    now - prev.unconfirmedSince < 60_000
  ) {
    rapidExits = (prev.rapidExits ?? 0) + 1
  }
  let history: { fromVersion?: string } = {}
  try {
    history = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'update-history.json'), 'utf8')) as { fromVersion?: string }
  } catch {
    history = {}
  }
  writeBootHealth({ version: app.getVersion(), unconfirmedSince: now, cleanExit: false, rapidExits })

  const timer = setTimeout(() => {
    rapidExits = 0
    writeBootHealth({ version: app.getVersion(), confirmedAt: Date.now(), cleanExit: false, rapidExits: 0 })
  }, 60_000)
  if (typeof timer.unref === 'function') timer.unref()

  if (rapidExits >= 3) {
    const previousVersion = typeof history.fromVersion === 'string' ? history.fromVersion : undefined
    setState({
      rollbackNotice: {
        rapidExits,
        ...(previousVersion === undefined ? {} : { previousVersion }),
        releasesUrl: RELEASES_URL_VALUE,
      },
    })
    try {
      const result = await dialog.showMessageBox({
        type: 'warning',
        title: text('检测到连续启动异常', 'Repeated startup exits detected'),
        message: text(
          `当前版本（${app.getVersion()}）连续 ${rapidExits} 次在启动后 60 秒内异常退出。`,
          `Version ${app.getVersion()} exited within 60s of startup ${rapidExits} times in a row.`,
        ),
        detail: text(
          previousVersion !== undefined
            ? `上一版本为 ${previousVersion}。建议前往 Releases 下载上一稳定版安装包回退（不会删除用户数据）。`
            : '建议前往 Releases 下载上一稳定版安装包回退（不会删除用户数据）。',
          previousVersion !== undefined
            ? `Previous version: ${previousVersion}. Download the last stable build from Releases to roll back (user data is kept).`
            : 'Download the last stable build from Releases to roll back (user data is kept).',
        ),
        buttons: [text('打开历史版本下载页', 'Open releases page'), text('继续使用当前版本', 'Keep current version')],
        defaultId: 1,
        cancelId: 1,
      })
      if (result.response === 0) await shell.openExternal(RELEASES_URL_VALUE)
    } catch {
      /* 对话框不可用时仍保留 state.rollbackNotice 供 UI 展示 */
    }
  }
}

/** 当前状态（菜单 / 测试用）。 */
export function getUpdateState(): UpdateState {
  return state
}

/** 主动检查一次（菜单「检查更新」传 source='menu'，手动按钮传 'manual'）。 */
export async function checkForUpdates(source: UpdateCheckSource = 'manual'): Promise<UpdateState> {
  if (!canUpdate()) {
    if (source !== 'auto') {
      setState({ phase: 'unsupported', error: UNSUPPORTED_MESSAGE })
    }
    return state
  }
  // 用户手动点击时若已有在途自动检查，合并到该 Promise，但将其标记为用户主动来源（不弹后台更新通知、错误可见）。
  if (checkPromise !== null && source !== 'auto') checkSource = source
  return performCheck(source)
}
