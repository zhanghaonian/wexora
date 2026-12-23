/**
 * 系统通知（P3-8）。
 *
 * 走壳桥 `window.wexora.notify`（主进程 `new Notification`）。浏览器 dev
 * 模式下桥不存在，退化为控制台日志——不静默失败，也不弹网页通知
 * （网页通知需要额外权限，且与「桌面应用」的定位不一致）。
 *
 * 开关存在 localStorage：用户可以在设置里关掉，避免每个回合都弹。
 */

const KEY = 'wexora-notifications'

export function notificationsEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) !== '0'
  } catch {
    return true
  }
}

export function setNotificationsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(KEY, enabled ? '1' : '0')
  } catch {
    /* ignore */
  }
}

export interface NotifyPayload {
  title: string
  body: string
}

/** 发一条系统通知；返回是否真的发出去了。 */
export async function notify(payload: NotifyPayload): Promise<boolean> {
  if (!notificationsEnabled()) return false
  const bridge = (window as unknown as { wexora?: { notify?: (p: NotifyPayload) => Promise<boolean> } }).wexora
  if (bridge?.notify === undefined) {
    console.info(`[wexora:notify] ${payload.title} — ${payload.body}`)
    return false
  }
  try {
    return await bridge.notify(payload)
  } catch {
    return false
  }
}

/**
 * 只在窗口不在前台时通知。
 *
 * 用户正看着应用时弹系统通知是噪音；切到别的应用时才需要被叫回来。
 */
export async function notifyIfBackground(payload: NotifyPayload): Promise<boolean> {
  if (document.visibilityState === 'visible' && document.hasFocus()) return false
  return await notify(payload)
}