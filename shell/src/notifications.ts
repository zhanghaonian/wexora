/**
 * 主进程系统通知中心（P3-8 增强）。
 *
 * 负责：
 *   - 持久化通知偏好到 userData/notification-settings.json（不随本地端口变化丢失）；
 *   - 统一执行总开关 / 分类 / 前台抑制 / 免打扰时段 / 静音 / 跨窗口 TTL 去重；
 *   - 点击通知后聚焦窗口并下发 `wexora:notification-action` 深链动作；
 *   - 后台通知闪烁任务栏（聚焦后自动清除）与待办计数桥接。
 */
import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, ipcMain, Notification, shell } from 'electron'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NotificationDeduper,
  evaluateNotification,
  mergeNotificationSettings,
  normalizeNotificationSettings,
  sanitizeNotifyPayload,
  type NotificationAction,
  type NotificationSettings,
  type NotifyPayload,
} from './notification-policy'

export interface NotificationManagerOptions {
  getWindows: () => BrowserWindow[]
  getPreferredWindow: () => BrowserWindow | null
  iconPath?: string
  onAttentionCount?: (count: number) => void
  log?: (message: string) => void
  warn?: (message: string) => void
}

let currentSettings: NotificationSettings = { ...DEFAULT_NOTIFICATION_SETTINGS, categories: { ...DEFAULT_NOTIFICATION_SETTINGS.categories } }
let optionsValue: NotificationManagerOptions | null = null
let initialized = false
let ipcRegistered = false
const deduper = new NotificationDeduper(10 * 60_000, 500)
const hookedWindows = new WeakSet<BrowserWindow>()
const activeNotifications = new Set<Notification>()

function settingsFile(): string {
  return path.join(app.getPath('userData'), 'notification-settings.json')
}

function readPersistedSettings(): NotificationSettings {
  try {
    return normalizeNotificationSettings(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')))
  } catch {
    return normalizeNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS)
  }
}

function persistSettings(settings: NotificationSettings): void {
  const file = settingsFile()
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    optionsValue?.warn?.(`通知设置保存失败：${String(error)}`)
  }
}

function broadcastSettings(): void {
  for (const target of optionsValue?.getWindows() ?? []) {
    if (!target.isDestroyed()) target.webContents.send('wexora:notification-settings', currentSettings)
  }
}

export function getNotificationSettingsSnapshot(): NotificationSettings {
  return normalizeNotificationSettings(currentSettings)
}

export function updateNotificationSettings(patch: unknown): NotificationSettings {
  currentSettings = mergeNotificationSettings(currentSettings, patch)
  persistSettings(currentSettings)
  broadcastSettings()
  return getNotificationSettingsSnapshot()
}

function hasForegroundWindow(): boolean {
  try {
    const focused = BrowserWindow.getFocusedWindow()
    return focused !== null && !focused.isDestroyed() && !focused.isMinimized()
  } catch {
    return false
  }
}

function ensureWindowHooks(target: BrowserWindow): void {
  if (hookedWindows.has(target)) return
  hookedWindows.add(target)
  target.on('focus', () => {
    if (!target.isDestroyed()) target.flashFrame(false)
  })
}

export function focusWindowForNotification(target: BrowserWindow | null): void {
  if (target === null || target.isDestroyed()) return
  ensureWindowHooks(target)
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
  target.flashFrame(false)
}

function deliverAction(target: BrowserWindow, action: NotificationAction): void {
  if (target.isDestroyed()) return
  if (target.webContents.isLoadingMainFrame()) {
    target.webContents.once('did-finish-load', () => {
      if (!target.isDestroyed()) target.webContents.send('wexora:notification-action', action)
    })
  } else {
    target.webContents.send('wexora:notification-action', action)
  }
}

export function sendNativeNotification(rawPayload: NotifyPayload): boolean {
  const opts = optionsValue
  if (opts === null) return false
  let supported = false
  try {
    supported = Notification.isSupported()
  } catch {
    supported = false
  }
  if (!supported) return false

  const payload = sanitizeNotifyPayload(rawPayload)
  if (payload.body.length === 0) return false
  const decision = evaluateNotification(currentSettings, {
    category: payload.category ?? 'turnComplete',
    windowFocused: hasForegroundWindow(),
    force: payload.force,
    silent: payload.silent,
  })
  if (!decision.ok) return false
  if (!deduper.checkAndMark(payload.key)) return false

  try {
    const notification = new Notification({
      title: payload.title,
      body: payload.body,
      silent: decision.silent,
      ...(opts.iconPath !== undefined ? { icon: opts.iconPath } : {}),
      timeoutType: payload.category === 'approval' || payload.category === 'question' ? 'never' : 'default',
    })
    activeNotifications.add(notification)
    const cleanup = (): void => {
      activeNotifications.delete(notification)
    }
    notification.on('close', cleanup)
    notification.on('failed', cleanup)
    notification.on('click', () => {
      cleanup()
      const target = opts.getPreferredWindow() ?? opts.getWindows()[0] ?? null
      if (target === null) return
      focusWindowForNotification(target)
      const action: NotificationAction = payload.action
        ?? (payload.sessionId !== undefined ? { type: 'session', sessionId: payload.sessionId } : { type: 'settings', section: 'system' })
      deliverAction(target, action)
    })
    notification.show()

    // 后台消息给一次温和的任务栏闪烁提醒（测试通知除外），聚焦即清除。
    if (rawPayload.force !== true) {
      for (const target of opts.getWindows()) {
        if (!target.isDestroyed() && !target.isFocused()) {
          ensureWindowHooks(target)
          target.flashFrame(true)
        }
      }
    }
    return true
  } catch (error) {
    opts.warn?.(`发送系统通知失败：${String(error)}`)
    return false
  }
}

export function initNotifications(opts: NotificationManagerOptions): void {
  optionsValue = opts
  currentSettings = readPersistedSettings()
  if (initialized) return
  initialized = true

  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.handle('wexora:notify', (_event, payload?: unknown) => {
    return sendNativeNotification((payload ?? {}) as NotifyPayload)
  })
  ipcMain.handle('wexora:notification-settings', () => getNotificationSettingsSnapshot())
  ipcMain.handle('wexora:notification-settings-set', (_event, patch?: unknown) => updateNotificationSettings(patch))
  ipcMain.handle('wexora:notification-status', () => {
    let supported = false
    try {
      supported = Notification.isSupported()
    } catch {
      supported = false
    }
    return {
      supported,
      canOpenSystemSettings: process.platform === 'win32' || process.platform === 'darwin',
      settings: getNotificationSettingsSnapshot(),
    }
  })
  ipcMain.handle('wexora:notification-open-system-settings', async () => {
    if (process.platform === 'win32') {
      await shell.openExternal('ms-settings:notifications')
      return true
    }
    if (process.platform === 'darwin') {
      await shell.openExternal('x-apple.systempreferences:com.apple.Notifications-Settings.extension')
      return true
    }
    return false
  })
  ipcMain.handle('wexora:set-attention-count', (_event, count: unknown) => {
    const value = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.min(999, Math.round(count))) : 0
    opts.onAttentionCount?.(value)
    return value
  })
}
