import { describe, expect, it } from 'vitest'
import {
  buildTextEditReleaseScript,
  buildTextEditRevertAllScript,
  buildTextEditStartScript,
  buildTextEditStopScript,
  formatTextEditsMarkdown,
  inlineCodeSafe,
  normalizeTextEdits,
  parseTextEditInboundEvent,
  type TextEditEntry,
} from './text-edit'

const sample: TextEditEntry[] = [
  { selector: '#pay-btn', tag: 'button', originalText: '立即支付', currentText: '确认付款 ¥249' },
  { selector: 'h3', tag: 'h3', originalText: '订单详情', currentText: '订单结算详情' },
]

describe('text-edit 纯逻辑与注入脚本', () => {
  it('normalizeTextEdits 剔除未变化/空新文案/非法结构并限制 50 条', () => {
    expect(normalizeTextEdits(null)).toEqual([])
    expect(normalizeTextEdits('x')).toEqual([])
    expect(
      normalizeTextEdits([
        ...sample,
        { selector: '#same', tag: 'p', originalText: '不变', currentText: '不变' },
        { selector: '#empty', tag: 'p', originalText: '旧', currentText: '   ' },
        { selector: 123, tag: 'p', originalText: 'a', currentText: 'b' },
        null,
      ]),
    ).toEqual(sample)
    const many = Array.from({ length: 60 }, (_, i) => ({
      selector: `#t${i}`,
      tag: 'span',
      originalText: 'a',
      currentText: `b${i}`,
    }))
    expect(normalizeTextEdits(many)).toHaveLength(50)
  })

  it('parseTextEditInboundEvent 严格校验来源窗口、token 与消息类型', () => {
    const source = {} as unknown as Window
    const other = {} as unknown as Window
    const goodMsg = { source: 'wexora-text-edit', token: 'tk1', type: 'edits', edits: sample }
    expect(parseTextEditInboundEvent(source, source, goodMsg, 'tk1')).toEqual({ kind: 'edits', edits: sample })
    expect(parseTextEditInboundEvent(other, source, goodMsg, 'tk1')).toBeNull()
    expect(parseTextEditInboundEvent(source, source, goodMsg, 'tk2')).toBeNull()
    expect(parseTextEditInboundEvent(source, null, goodMsg, 'tk1')).toBeNull()
    expect(parseTextEditInboundEvent(source, source, { ...goodMsg, token: 'tk2' }, 'tk1')).toBeNull()
    expect(
      parseTextEditInboundEvent(source, source, { source: 'wexora-text-edit', token: 'tk1', type: 'cancelled' }, 'tk1'),
    ).toEqual({ kind: 'cancelled' })
  })

  it('formatTextEditsMarkdown 包含原文案/新文案/选择器/落源码要求，并安全处理反引号与超长截断', () => {
    const md = formatTextEditsMarkdown(sample, 'http://localhost:3000/checkout', '顺带改成多语言 key')
    expect(md).toContain('http://localhost:3000/checkout')
    expect(md).toContain('共 2 处文案需要修改')
    expect(md).toContain('`#pay-btn`')
    expect(md).toContain('原文案：`立即支付`')
    expect(md).toContain('新文案：`确认付款 ¥249`')
    expect(md).toContain('多语言词条文件')
    expect(md).toContain('顺带改成多语言 key')
    expect(md).toContain('刷新即还原')

    expect(inlineCodeSafe('a`b')).toBe('`` a`b ``')
    expect(inlineCodeSafe('普通文案')).toBe('`普通文案`')

    const longEdits: TextEditEntry[] = Array.from({ length: 50 }, (_, i) => ({
      selector: `#item-${i}`,
      tag: 'p',
      originalText: '长'.repeat(300),
      currentText: '新'.repeat(300),
    }))
    const truncated = formatTextEditsMarkdown(longEdits, 'http://x', 'n'.repeat(20_000))
    expect(truncated.length).toBeLessThanOrEqual(12_020)
    expect(truncated).toContain('（内容过长已截断）')
  })

  it('四个注入脚本字符串都是合法 JS，token 正确序列化', () => {
    const scripts = [
      buildTextEditStartScript('tk-"特殊"'),
      buildTextEditStopScript(),
      buildTextEditRevertAllScript(),
      buildTextEditReleaseScript(),
    ]
    for (const s of scripts) {
      expect(() => new Function(s)).not.toThrow()
    }
    expect(buildTextEditStartScript('tk-"特殊"')).toContain('"tk-\\"特殊\\""')
  })
})
