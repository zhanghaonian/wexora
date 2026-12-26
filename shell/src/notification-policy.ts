/**
 * 系统通知纯策略：不依赖 Electron / DOM，主进程、渲染进程与单元测试共用。
 *
 * 集中在这里解决三类漂移：
 *   - 开关只存 localStorage（本地服务端口每次随机，重启后 origin 改变导致设置丢失）；
 *   - 窗口焦点、免打扰时段、分类开关、提示音只在某一个入口判断，其它入口绕过；
 *   - 多窗口 / 轮询重复上报同一事件时连弹多条通知。
 */

export const NOTIFICATION_CATEGORIES = ['approval', 'question', 'turnComplete', 'bot', 'update'] as const
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number]

export type NotificationAction =
  | { type: 'session'; sessionId: string }
  | { type: 'bot'; botId: string }
  | { type: 'settings'; section?: string }
  | { type: 'update' }

export interface NotificationSettings {
  /** 总开关。 */
  enabled: boolean
  /** 是否播放系统提示音（false 时 silent=true）。 */
  sound: boolean
  /** 应用窗口正处于前台时是否仍弹通知（默认 false）。 */
  notifyWhenFocused: boolean
  categories: Record<NotificationCategory, boolean>
  quietHoursEnabled: boolean
  /** HH:mm（24 小时制），支持跨午夜区间，如 22:30 → 07:00。 */
  quietHoursStart: string
  quietHoursEnd: string
}

export type NotificationSettingsPatch = Partial<Omit<NotificationSettings, 'categories'>> & {
  categories?: Partial<Record<NotificationCategory, boolean>>
}

export interface NotifyPayload {
  title?: string
  body: string
  category?: NotificationCategory
  /** 跨窗口 / 跨轮询去重键；同键在 TTL 内只投递一次。 */
  key?: string
  sessionId?: string
  action?: NotificationAction
  silent?: boolean
  /** 测试通知等显式用户操作：跳过免打扰、前台抑制与分类开关，但仍尊重总开关。 */
  force?: boolean
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  sound: true,
  notifyWhenFocused: false,
  categories: {
    approval: true,
    question: true,
    turnComplete: true,
    bot: true,
    update: true,
  },
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function normalizeTimeOfDay(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const match = TIME_RE.exec(value.trim())
  if (match === null) return fallback
  return `${match[1]}:${match[2]}`
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function normalizeNotificationSettings(raw: unknown): NotificationSettings {
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const categoriesRaw = record.categories !== null && typeof record.categories === 'object'
    ? (record.categories as Record<string, unknown>)
    : {}
  const categories = { ...DEFAULT_NOTIFICATION_SETTINGS.categories }
  for (const category of NOTIFICATION_CATEGORIES) {
    categories[category] = boolOr(categoriesRaw[category], DEFAULT_NOTIFICATION_SETTINGS.categories[category])
  }
  return {
    enabled: boolOr(record.enabled, DEFAULT_NOTIFICATION_SETTINGS.enabled),
    sound: boolOr(record.sound, DEFAULT_NOTIFICATION_SETTINGS.sound),
    notifyWhenFocused: boolOr(record.notifyWhenFocused, DEFAULT_NOTIFICATION_SETTINGS.notifyWhenFocused),
    categories,
    quietHoursEnabled: boolOr(record.quietHoursEnabled, DEFAULT_NOTIFICATION_SETTINGS.quietHoursEnabled),
    quietHoursStart: normalizeTimeOfDay(record.quietHoursStart, DEFAULT_NOTIFICATION_SETTINGS.quietHoursStart),
    quietHoursEnd: normalizeTimeOfDay(record.quietHoursEnd, DEFAULT_NOTIFICATION_SETTINGS.quietHoursEnd),
  }
}

export function mergeNotificationSettings(current: NotificationSettings, patch: unknown): NotificationSettings {
  const record = patch !== null && typeof patch === 'object' ? (patch as Record<string, unknown>) : {}
  return normalizeNotificationSettings({
    ...current,
    ...record,
    categories: { ...current.categories, ...(record.categories as object | undefined) },
  })
}

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((part) => Number.parseInt(part, 10))
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0)
}

/** 判断当前时刻是否落在免打扰时段内；开始等于结束视为关闭（0 分钟区间）。 */
export function isQuietHoursActive(settings: Pick<NotificationSettings, 'quietHoursStart' | 'quietHoursEnd'>, now = new Date()): boolean {
  const start = minutesOf(normalizeTimeOfDay(settings.quietHoursStart, DEFAULT_NOTIFICATION_SETTINGS.quietHoursStart))
  const end = minutesOf(normalizeTimeOfDay(settings.quietHoursEnd, DEFAULT_NOTIFICATION_SETTINGS.quietHoursEnd))
  if (start === end) return false
  const current = now.getHours() * 60 + now.getMinutes()
  if (start > end) return current >= start || current < end
  return current >= start && current < end
}

export type NotificationSuppressionReason = 'disabled' | 'category-disabled' | 'window-focused' | 'quiet-hours'

export function evaluateNotification(
  settings: NotificationSettings,
  options: { category: NotificationCategory; windowFocused?: boolean; force?: boolean; silent?: boolean; now?: Date },
): { ok: true; silent: boolean } | { ok: false; reason: NotificationSuppressionReason } {
  if (!settings.enabled) return { ok: false, reason: 'disabled' }
  const force = options.force === true
  if (!force && settings.categories[options.category] !== true) return { ok: false, reason: 'category-disabled' }
  if (!force && options.windowFocused === true && !settings.notifyWhenFocused) {
    return { ok: false, reason: 'window-focused' }
  }
  if (!force && settings.quietHoursEnabled && isQuietHoursActive(settings, options.now)) {
    return { ok: false, reason: 'quiet-hours' }
  }
  return { ok: true, silent: settings.sound === false || options.silent === true }
}

/** 去除控制字符与多余换行，限制长度，避免 Toast 标题/正文溢出或截断在奇怪位置。 */
export function sanitizeNotificationText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLength) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLength - 1))}…`
}

export function sanitizeNotifyPayload(payload: NotifyPayload): NotifyPayload & { title: string } {
  const title = sanitizeNotificationText(payload.title, 80) || 'Wexora'
  const body = sanitizeNotificationText(payload.body, 220)
  const category: NotificationCategory = NOTIFICATION_CATEGORIES.includes(payload.category as NotificationCategory)
    ? (payload.category as NotificationCategory)
    : 'turnComplete'
  const key = typeof payload.key === 'string' ? payload.key.slice(0, 160) : undefined
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.slice(0, 120) : undefined
  const action = sanitizeAction(payload.action)
  return {
    title,
    body,
    category,
    ...(key === undefined ? {} : { key }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(action === undefined ? {} : { action }),
    ...(payload.silent === true ? { silent: true } : {}),
    ...(payload.force === true ? { force: true } : {}),
  }
}

function sanitizeAction(action: NotificationAction | undefined): NotificationAction | undefined {
  if (action === null || typeof action !== 'object') return undefined
  if (action.type === 'session' && typeof action.sessionId === 'string' && action.sessionId.trim().length > 0) {
    return { type: 'session', sessionId: action.sessionId.slice(0, 120) }
  }
  if (action.type === 'bot' && typeof action.botId === 'string' && action.botId.trim().length > 0) {
    return { type: 'bot', botId: action.botId.slice(0, 120) }
  }
  if (action.type === 'settings') {
    return { type: 'settings', ...(typeof action.section === 'string' ? { section: action.section.slice(0, 40) } : {}) }
  }
  if (action.type === 'update') return { type: 'update' }
  return undefined
}

/** 有界 TTL 去重器：多窗口同时收到同一帧时只弹一次。 */
export class NotificationDeduper {
  private readonly entries = new Map<string, number>()

  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly maxEntries = 500,
  ) {}

  checkAndMark(key: string | undefined, now = Date.now()): boolean {
    this.prune(now)
    if (typeof key !== 'string' || key.length === 0) return true
    const seenAt = this.entries.get(key)
    if (seenAt !== undefined && now - seenAt < this.ttlMs) return false
    this.entries.delete(key)
    this.entries.set(key, now)
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    return true
  }

  private prune(now: number): void {
    for (const [key, at] of this.entries) {
      if (now - at >= this.ttlMs) this.entries.delete(key)
    }
  }
}
