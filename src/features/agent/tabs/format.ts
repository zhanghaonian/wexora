/**
 * 日期 / 数字本地化（P5-6）。
 *
 * 之前所有时间戳都直接 `toLocaleString()`，跟随浏览器默认语言，与界面语言
 * 不一致（界面切到 English，时间还是「2026/12/23 10:00:00」）。
 *
 * 这里统一走 `Intl`，按当前界面语言格式化。
 */

/** 当前界面语言（与 `document.documentElement.lang` 同步）。 */
export function activeLocale(): string {
  if (typeof document === 'undefined') return 'zh-CN'
  const lang = document.documentElement.lang
  if (lang.length === 0) return 'zh-CN'
  // `zh` → `zh-CN`；`en` → `en-US`。Intl 两者都认，但区域设置更稳。
  if (lang === 'zh') return 'zh-CN'
  if (lang === 'en') return 'en-US'
  return lang
}

/** 日期时间（含秒）。 */
export function formatDateTime(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat(activeLocale(), {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(timestamp))
  } catch {
    return new Date(timestamp).toLocaleString()
  }
}

/** 日期（不含时间）。 */
export function formatDate(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat(activeLocale(), {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(timestamp))
  } catch {
    return new Date(timestamp).toLocaleDateString()
  }
}

/** 相对时间（「3 分钟前」）。 */
export function formatRelative(timestamp: number, now = Date.now()): string {
  const diff = now - timestamp
  const abs = Math.abs(diff)
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 365 * 24 * 3600_000],
    ['month', 30 * 24 * 3600_000],
    ['day', 24 * 3600_000],
    ['hour', 3600_000],
    ['minute', 60_000],
    ['second', 1_000],
  ]
  try {
    const formatter = new Intl.RelativeTimeFormat(activeLocale(), { numeric: 'auto' })
    for (const [unit, ms] of units) {
      if (abs >= ms) return formatter.format(Math.round(diff / ms), unit)
    }
    return formatter.format(0, 'second')
  } catch {
    return formatDateTime(timestamp)
  }
}

/** 数字（千分位）。 */
export function formatNumber(value: number): string {
  try {
    return new Intl.NumberFormat(activeLocale()).format(value)
  } catch {
    return String(value)
  }
}

/** 字节数（1.2 KB / 3.4 MB）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}