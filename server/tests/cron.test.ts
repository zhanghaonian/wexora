import { describe, expect, it } from 'vitest'
import { describeCron, nextCronRun, parseCron, validateCronExpression, cronSpecMatches } from '../src/services/cron.js'
import { describeTrigger, parseTriggerDescriptor } from '../src/services/triggerDescriptor.js'

describe('cron 解析', () => {
  it('解析标准 5 段表达式', () => {
    const spec = parseCron('0 9 * * 1-5')
    expect(spec.minutes).toEqual([0])
    expect(spec.hours).toEqual([9])
    expect(spec.days).toHaveLength(31)
    expect(spec.months).toHaveLength(12)
    expect(spec.weekdays).toEqual([1, 2, 3, 4, 5])
  })

  it('周日的两种写法等价（0 与 7）', () => {
    expect(parseCron('0 0 * * 0').weekdays).toEqual([0])
    expect(parseCron('0 0 * * 7').weekdays).toEqual([0])
  })

  it('支持步长', () => {
    expect(parseCron('*/15 * * * *').minutes).toEqual([0, 15, 30, 45])
    expect(parseCron('0 */6 * * *').hours).toEqual([0, 6, 12, 18])
  })

  it('支持区间带步长', () => {
    expect(parseCron('0 9-17/2 * * *').hours).toEqual([9, 11, 13, 15, 17])
  })

  it('支持枚举', () => {
    expect(parseCron('0 0 1,15 * *').days).toEqual([1, 15])
  })

  it('拒绝段数不对的表达式', () => {
    expect(() => parseCron('* * *')).toThrow(/5 段/)
    expect(() => parseCron('* * * * * *')).toThrow(/5 段/)
  })

  it('拒绝越界值', () => {
    expect(() => parseCron('60 * * * *')).toThrow(/超出范围/)
    expect(() => parseCron('* 24 * * *')).toThrow(/超出范围/)
    expect(() => parseCron('* * 0 * *')).toThrow(/超出范围/)
  })

  it('拒绝无法解析的字段', () => {
    expect(() => parseCron('abc * * * *')).toThrow(/无法解析/)
  })

  it('拒绝起点大于终点的区间', () => {
    expect(() => parseCron('* * 10-1 * *')).toThrow(/起点大于终点/)
  })

  it('A-7 周字段超出范围报「周字段超出范围」，cronSpecMatches / validateCronExpression 一致', () => {
    expect(() => parseCron('0 9 * * 8')).toThrow(/周字段超出范围/)
    expect(() => validateCronExpression('0 9 * * 8')).toThrow(/周字段超出范围/)
    const spec = validateCronExpression('0 9 * * 1-5')
    expect(cronSpecMatches(spec, 0, 9, 15, 6, 1)).toBe(true)
    expect(cronSpecMatches(spec, 0, 9, 15, 6, 6)).toBe(false)
  })

  it('A-7 统一触发描述符 parse / describe 共用严格 cron 解析', () => {
    expect(() => parseTriggerDescriptor({ kind: 'cron', expr: '0 9 * * 8' })).toThrow(/周字段超出范围/)
    const d = parseTriggerDescriptor({ kind: 'cron', expr: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' })
    expect(describeTrigger(d)).toContain('Asia/Shanghai')
    expect(parseTriggerDescriptor({ kind: 'interval', expr: '30m' }).kind).toBe('interval')
  })
})

describe('cron 下一次触发', () => {
  it('落在未来', () => {
    const spec = parseCron('0 9 * * 1-5')
    const next = nextCronRun(spec, Date.now())
    expect(next).toBeTypeOf('number')
    expect(next as number).toBeGreaterThan(Date.now())
  })

  it('工作日表达式不会落在周末', () => {
    const spec = parseCron('0 9 * * 1-5')
    let cursor = Date.now()
    for (let index = 0; index < 10; index += 1) {
      const next = nextCronRun(spec, cursor)
      expect(next).toBeTypeOf('number')
      const day = new Date(next as number).getDay()
      expect(day).toBeGreaterThanOrEqual(1)
      expect(day).toBeLessThanOrEqual(5)
      cursor = next as number
    }
  })

  it('分钟级表达式每次前进至少 1 分钟', () => {
    const spec = parseCron('* * * * *')
    const base = Date.now()
    const next = nextCronRun(spec, base) as number
    // 从「下一分钟整」开始找，所以至少前进 1 分钟（可能更多，取决于当前秒数）。
    expect(next).toBeGreaterThan(base)
    expect(next % 60_000).toBe(0)
  })
})

describe('cron 描述', () => {
  it('每天表达式描述可读', () => {
    expect(describeCron(parseCron('0 9 * * *'))).toContain('每天')
  })

  it('工作日表达式列出星期', () => {
    const text = describeCron(parseCron('0 9 * * 1-5'))
    expect(text).toContain('一')
    expect(text).toContain('五')
  })
})