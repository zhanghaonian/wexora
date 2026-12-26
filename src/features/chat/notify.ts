/**
 * 系统通知渲染进程入口。
 *
 * 真正的投递、前台抑制、免打扰、分类与 TTL 去重都在主进程通知中心执行；
 * 这里只维护一份内存快照缓存（持久化在壳的 userData JSON，而不是随随机端口
 * 变化的 localStorage origin），并保留旧 localStorage 键的迁移兼容。
 */
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  normalizeNotificationSettings,
  type NotificationSettings,
  type NotificationSettingsPatch,
  type NotifyPayload,
} from '../../../shell/src/notification-policy'

const LEGACY_KEY = 'wexora-notifications'

export type { NotificationCategory, NotificationAction, NotificationSettings, NotificationSettingsPatch, NotifyPayload } from '../../../shell/src/notification-policy'
export { DEFAULT_NOTIFICATION_SETTINGS } from '../../../shell/src/notification-policy'

interface NotificationBridge {
  notify?: (payload: NotifyPayload) => Promise<boolean>
  getNotificationSettings?: () => Promise<NotificationSettings>
  setNotificationSettings?: (patch: NotificationSettingsPatch) => Promise<NotificationSettings>
  onNotificationSettings?: (callback: (settings: NotificationSettings) => void) => () => void
}

function bridge(): NotificationBridge {
  if (typeof window === 'undefined') return {}
  return (window as unknown as { wexora?: NotificationBridge }).wexora ?? {}
}

function initialSettings(): NotificationSettings {
  try {
    if (localStorage.getItem(LEGACY_KEY) === '0') {
      return { ...DEFAULT_NOTIFICATION_SETTINGS, enabled: false, categories: { ...DEFAULT_NOTIFICATION_SETTINGS.categories } }
    }
  } catch {
    /* ignore */
  }
  return normalizeNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS)
}

let cached: NotificationSettings = initialSettings()
let syncStarted = false
const listeners = new Set<() => void>()

function applySnapshot(next: NotificationSettings): void {
  cached = normalizeNotificationSettings(next)
  for (const listener of [...listeners]) listener()
}

/** 拉取壳侧持久化设置并订阅跨窗口广播；幂等。 */
export function ensureNotificationSettingsSync(): void {
  if (syncStarted || typeof window === 'undefined') return
  syncStarted = true
  const b = bridge()
  if (b.getNotificationSettings !== undefined) {
    void b.getNotificationSettings().then(applySnapshot, () => undefined)
  }
  b.onNotificationSettings?.((settings) => applySnapshot(settings))
}

export function getNotificationSettingsSnapshot(): NotificationSettings {
  ensureNotificationSettingsSync()
  return cached
}

export function subscribeNotificationSettings(listener: () => void): () => void {
  ensureNotificationSettingsSync()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notificationsEnabled(): boolean {
  return getNotificationSettingsSnapshot().enabled
}

export function updateNotificationSettings(patch: NotificationSettingsPatch): Promise<NotificationSettings> {
  const optimistic = normalizeNotificationSettings({
    ...cached,
    ...patch,
    categories: { ...cached.categories, ...patch.categories },
  })
  applySnapshot(optimistic)
  const b = bridge()
  if (b.setNotificationSettings === undefined) {
    try {
      if (typeof patch.enabled === 'boolean') localStorage.setItem(LEGACY_KEY, patch.enabled ? '1' : '0')
    } catch {
      /* ignore */
    }
    return Promise.resolve(cached)
  }
  return b.setNotificationSettings(patch).then(
    (saved) => {
      applySnapshot(saved)
      return cached
    },
    () => cached,
  )
}

export function setNotificationsEnabled(enabled: boolean): void {
  void updateNotificationSettings({ enabled })
}

/** 发一条系统通知；返回是否真的发出去了。 */
export async function notify(payload: NotifyPayload): Promise<boolean> {
  if (!notificationsEnabled()) return false
  const b = bridge()
  if (b.notify === undefined) {
    console.info(`[wexora:notify] ${payload.title ?? 'Wexora'} — ${payload.body}`)
    return false
  }
  try {
    return await b.notify(payload)
  } catch {
    return false
  }
}

/**
 * 后台事件提醒：主进程会按窗口前台状态与「前台也通知」设置统一判定；
 * 浏览器 dev（无壳桥）下额外避免在前台打印噪音日志。
 */
export async function notifyIfBackground(payload: NotifyPayload): Promise<boolean> {
  if (typeof window !== 'undefined' && bridge().notify === undefined) {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus()) return false
  }
  return await notify(payload)
}
