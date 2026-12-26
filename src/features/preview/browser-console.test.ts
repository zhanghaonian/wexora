import { describe, expect, it } from 'vitest'
import {
  buildConsoleClearScript,
  buildConsoleHookScript,
  buildConsoleReadScript,
  filterConsoleLogs,
  formatConsoleFeedbackMarkdown,
  normalizeConsoleSnapshot,
  summarizeConsoleLogs,
} from './browser-console'
import type { ConsoleLogEntry } from './browser-console'

const logs: ConsoleLogEntry[] = [
  { seq: 1, level: 'error', text: 'API 500 /api/pay', time: 1, count: 2 },
  { seq: 2, level: 'warn', text: 'deprecated prop warning', time: 2, count: 1 },
  { seq: 3, level: 'exception', text: 'Uncaught TypeError: Cannot read properties of undefined', time: 3, count: 1 },
  { seq: 4, level: 'rejection', text: 'Unhandled promise rejection: timeout', time: 4, count: 1 },
]

describe('browser-console 纯逻辑', () => {
  it('normalizeConsoleSnapshot 过滤坏项、未知级别归 error、非法输入给默认', () => {
    const snap = normalizeConsoleSnapshot({
      installed: true,
      logs: [
        { seq: 1, level: 'warn', text: 'ok', time: 100, count: 3 },
        { seq: 2, level: 'debug', text: 'other', time: 101 },
        { text: '' },
        null,
      ],
    })
    expect(snap.installed).toBe(true)
    expect(snap.logs).toHaveLength(2)
    expect(snap.logs[1]).toMatchObject({ level: 'error', text: 'other', count: 1 })
    expect(normalizeConsoleSnapshot(undefined)).toEqual({ installed: false, logs: [] })
  })

  it('filter 与 summarize 区分仅错误和全部', () => {
    expect(filterConsoleLogs(logs, 'error')).toHaveLength(3)
    expect(filterConsoleLogs(logs, 'all')).toHaveLength(4)
    expect(summarizeConsoleLogs(logs)).toEqual({ total: 4, errors: 3, warnings: 1 })
  })

  it('formatConsoleFeedbackMarkdown 带围栏日志、去重次数、可选元素与补充说明，并防围栏逃逸', () => {
    const tricky: ConsoleLogEntry[] = [{ seq: 1, level: 'error', text: 'bad ``` fence', time: 0, count: 1 }]
    const md = formatConsoleFeedbackMarkdown({
      pageUrl: 'http://localhost:5173/',
      logs: [...logs, ...tricky],
      note: '优先修支付 500',
      includeElements: true,
      elements: [
        {
          selector: '#buy-btn',
          tag: 'button',
          id: 'buy-btn',
          pageTitle: '支付测试页',
          text: '立即购买',
          classes: [],
          rect: { x: 0, y: 0, width: 100, height: 30 },
          styles: {},
          html: '<button>立即购买</button>',
          pageUrl: '',
        },
      ],
    })
    expect(md).toContain('```text')
    expect(md).toContain('[ERROR] API 500 /api/pay (×2)')
    expect(md).toContain('[WARN] deprecated prop warning')
    expect(md).toContain('[异常]')
    expect(md).toContain('`\\`\\`') // 原始 ``` 被转义，不能提前闭合围栏
    expect(md).toContain('#buy-btn')
    expect(md).toContain('我的修改要求：优先修支付 500')
  })

  it('注入脚本为幂等 IIFE 且只读写独立 window 键，脚本本身语法合法', () => {
    for (const script of [buildConsoleHookScript(), buildConsoleReadScript(), buildConsoleClearScript()]) {
      expect(() => new Function(script)).not.toThrow()
      expect(script.length).toBeLessThan(64_000)
    }
    // 用最小 window / console 模拟环境真实执行注入、写日志与读取清空
    const listeners: Record<string, Array<(ev: unknown) => void>> = {}
    const fakeWin: Record<string, any> = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        ;(listeners[type] ??= []).push(fn)
      },
    }
    const fakeConsole: Record<string, (...args: unknown[]) => unknown> = {
      error: () => undefined,
      warn: () => undefined,
    }
    const exec = (script: string): any =>
      new Function('window', 'console', `return (${script});`)(fakeWin, fakeConsole)

    expect(exec(buildConsoleHookScript())).toEqual({ installed: true, count: 0 })
    fakeConsole.error!('出错了', { code: 500 })
    fakeConsole.error!('出错了', { code: 500 })
    for (const fn of listeners['unhandledrejection'] ?? []) fn({ reason: new Error('网络超时') })

    const snap = normalizeConsoleSnapshot(exec(buildConsoleReadScript()))
    expect(snap.installed).toBe(true)
    expect(snap.logs).toHaveLength(2) // 相同 error 合并为一条 count=2，加一条 rejection
    expect(snap.logs[0]).toMatchObject({ level: 'error', count: 2 })
    expect(snap.logs[1]).toMatchObject({ level: 'rejection' })

    // 二次注入幂等：不重复包装 console.error
    exec(buildConsoleHookScript())
    fakeConsole.error!('第三次')
    const snap2 = normalizeConsoleSnapshot(exec(buildConsoleReadScript()))
    expect(snap2.logs).toHaveLength(3)

    exec(buildConsoleClearScript())
    expect(normalizeConsoleSnapshot(exec(buildConsoleReadScript())).logs).toHaveLength(0)
  })
})
