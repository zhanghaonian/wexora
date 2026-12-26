/**
 * cron 表达式解析与下一次触发时间（P4-2）。
 *
 * 支持标准 5 段：`分 时 日 月 周`。
 *   - 星号：任意
 *   - 星号斜杠 n：每 n 个
 *   - a-b：区间
 *   - a,b,c：枚举
 *   - 周：0 或 7 = 周日，1 = 周一
 *
 * 不支持 `?` / `L` / `W` / `#`（Quartz 扩展）——Wexora 的定时任务不需要
 * 「本月最后一个周五」这类语义，加了只会让解析器变复杂。
 *
 * 时区：按**本机本地时间**（`Date` 的本地时区），与用户预期一致。
 */

export interface CronSpec {
  /** 原始表达式。 */
  expr: string
  minutes: number[]
  hours: number[]
  days: number[]
  months: number[]
  /** 0 = 周日。 */
  weekdays: number[]
}

const FIELD_RANGES: Array<{ name: string; min: number; max: number }> = [
  { name: '分', min: 0, max: 59 },
  { name: '时', min: 0, max: 23 },
  { name: '日', min: 1, max: 31 },
  { name: '月', min: 1, max: 12 },
  { name: '周', min: 0, max: 7 },
]

function parseField(raw: string, min: number, max: number, name: string): number[] {
  const values = new Set<number>()
  for (const part of raw.split(',')) {
    const piece = part.trim()
    if (piece.length === 0) throw new Error(`${name}字段有空项`)
    // 星号：全范围
    if (piece === '*') {
      for (let value = min; value <= max; value += 1) values.add(value)
      continue
    }
    // 星号斜杠 n
    const stepMatch = /^\*\/(\d+)$/.exec(piece)
    if (stepMatch !== null) {
      const step = Number(stepMatch[1])
      if (!Number.isFinite(step) || step <= 0) throw new Error(`${name}字段的步长非法：${piece}`)
      for (let value = min; value <= max; value += step) values.add(value)
      continue
    }
    // `a-b` 或 `a-b/n`
    const rangeMatch = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(piece)
    if (rangeMatch !== null) {
      const from = Number(rangeMatch[1])
      const to = Number(rangeMatch[2])
      const step = rangeMatch[3] === undefined ? 1 : Number(rangeMatch[3])
      if (from > to) throw new Error(`${name}字段的区间起点大于终点：${piece}`)
      if (step <= 0) throw new Error(`${name}字段的步长非法：${piece}`)
      for (let value = from; value <= to; value += step) values.add(value)
      continue
    }
    // 单值
    if (!/^\d+$/.test(piece)) throw new Error(`${name}字段无法解析：${piece}`)
    values.add(Number(piece))
  }
  for (const value of values) {
    if (value < min || value > max) throw new Error(`${name}字段超出范围 ${min}-${max}：${value}`)
  }
  if (values.size === 0) throw new Error(`${name}字段为空`)
  return [...values].sort((a, b) => a - b)
}

/** 解析 cron 表达式；非法时抛错（调用方转成可读错误）。 */
export function parseCron(expr: string): CronSpec {
  const trimmed = String(expr ?? '').trim()
  const parts = trimmed.split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`cron 需要 5 段（分 时 日 月 周），当前 ${parts.length} 段`)
  }
  const [minute, hour, day, month, weekday] = parts as [string, string, string, string, string]
  const weekdays = parseField(weekday, 0, 7, '周').map((value) => (value === 7 ? 0 : value))
  return {
    expr: trimmed,
    minutes: parseField(minute, 0, 59, '分'),
    hours: parseField(hour, 0, 23, '时'),
    days: parseField(day, 1, 31, '日'),
    months: parseField(month, 1, 12, '月'),
    weekdays: [...new Set(weekdays)].sort((a, b) => a - b),
  }
}

/** 从 `after` 之后（不含）的下一次触发时间；找不到返回 undefined。 */
export function nextCronRun(spec: CronSpec, after: number): number | undefined {
  // 从下一分钟开始找，最多找 4 年（覆盖闰年 +  rare 组合）。
  const cursor = new Date(after)
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  const limit = after + 4 * 366 * 24 * 3600_000
  while (cursor.getTime() <= limit) {
    if (
      spec.months.includes(cursor.getMonth() + 1) &&
      spec.days.includes(cursor.getDate()) &&
      spec.weekdays.includes(cursor.getDay()) &&
      spec.hours.includes(cursor.getHours()) &&
      spec.minutes.includes(cursor.getMinutes())
    ) {
      return cursor.getTime()
    }
    cursor.setMinutes(cursor.getMinutes() + 1)
  }
  return undefined
}

/** A-7：按解析后的 CronSpec 判断某时刻是否命中（供带时区的扫描复用同一解析结果）。 */
export function cronSpecMatches(
  spec: CronSpec,
  minute: number,
  hour: number,
  day: number,
  month: number,
  weekday: number,
): boolean {
  return (
    spec.minutes.includes(minute) &&
    spec.hours.includes(hour) &&
    spec.days.includes(day) &&
    spec.months.includes(month) &&
    spec.weekdays.includes(weekday === 7 ? 0 : weekday)
  )
}

/** A-7：严格校验 cron 表达式（非法时抛出「周字段超出范围」等可读错误）。 */
export function validateCronExpression(expr: string): CronSpec {
  return parseCron(expr)
}

/** 人类可读描述（设置面板 / 日志用）。 */
export function describeCron(spec: CronSpec): string {
  const join = (values: number[], full: number[], unit: string): string => {
    if (values.length === full.length) return `每${unit}`
    if (values.length <= 6) return values.join('、')
    return `${values.length} 个${unit}`
  }
  const minutes = join(spec.minutes, Array.from({ length: 60 }, (_, i) => i), '分钟')
  const hours = join(spec.hours, Array.from({ length: 24 }, (_, i) => i), '小时')
  const weekdays = spec.weekdays.length === 7
    ? '每天'
    : spec.weekdays.map((value) => '日一二三四五六'[value] ?? '?').join('、') + '曜日'
  return `${weekdays} ${hours} 的 ${minutes}`
}