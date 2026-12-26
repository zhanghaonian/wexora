import { describe, expect, it } from 'vitest'
import {
  buildPickerScript,
  buildPickerStopScript,
  formatElementFeedbackMarkdown,
  formatRegionFeedbackMarkdown,
  normalizeCropRect,
  parsePickerInboundEvent,
  truncateMiddle,
  type PickedElementInfo,
} from './element-picker'

function sampleEl(overrides: Partial<PickedElementInfo> = {}): PickedElementInfo {
  return {
    selector: 'main > section.card > button.primary',
    tag: 'button',
    id: '',
    classes: ['primary', 'large'],
    text: '立即购买',
    html: '<button class="primary">立即购买</button>',
    styles: { color: 'rgb(255, 255, 255)', 'background-color': 'rgb(65, 118, 230)', 'font-size': '14px' },
    rect: { x: 120, y: 240, width: 132, height: 38 },
    pageUrl: 'http://127.0.0.1:5173/shop',
    pageTitle: '商品页',
    ...overrides,
  }
}

describe('右栏浏览器局部批注纯逻辑', () => {
  it('normalizeCropRect 支持反向拖动并夹紧到容器边界', () => {
    expect(normalizeCropRect(200, 180, 50, 40, 300, 250)).toEqual({ x: 50, y: 40, width: 150, height: 140 })
    expect(normalizeCropRect(-40, -20, 999, 999, 300, 250)).toEqual({ x: 0, y: 0, width: 300, height: 250 })
  })

  it('truncateMiddle 保留首尾且总长受控', () => {
    const s = 'a'.repeat(200) + 'MIDDLE' + 'z'.repeat(200)
    const out = truncateMiddle(s, 101)
    expect(out.length).toBe(101)
    expect(out).toContain('…')
    expect(out.endsWith('zzzzz')).toBe(true)
    expect(truncateMiddle('short', 100)).toBe('short')
  })

  it('formatElementFeedbackMarkdown 带选择器/样式/片段并转义反引号，空要求给提示', () => {
    const md = formatElementFeedbackMarkdown(
      [sampleEl({ html: '<button data-x="`">buy</button>' })],
      'http://localhost:8080/p',
      '把主色改成深绿',
    )
    expect(md).toContain('main > section.card > button.primary')
    expect(md).toContain('宽 132px × 高 38px')
    expect(md).toContain('background-color: rgb(65, 118, 230)')
    expect(md).toContain('我的修改要求：把主色改成深绿')
    expect(md).toContain('http://localhost:8080/p')
    expect(md).toContain('\\`')
  })

  it('formatRegionFeedbackMarkdown 包含尺寸、URL 与附件提示', () => {
    const md = formatRegionFeedbackMarkdown('http://127.0.0.1:9000/', 420, 260, '间距太大')
    expect(md).toContain('420 × 260 px')
    expect(md).toContain('间距太大')
    expect(md).toContain('截图见附件')
  })

  it('parsePickerInboundEvent 只接受目标 iframe 窗口 + 正确 token 的消息', () => {
    const win = {} as MessageEventSource
    const other = {} as MessageEventSource
    const payload = { source: 'wexora-element-picker', token: 't1', type: 'element', element: sampleEl() }
    expect(parsePickerInboundEvent(win, win, payload, 't1')?.kind).toBe('element')
    expect(parsePickerInboundEvent(other, win, payload, 't1')).toBeNull()
    expect(parsePickerInboundEvent(win, win, payload, 't2')).toBeNull()
    expect(parsePickerInboundEvent(win, win, { source: 'evil', token: 't1', type: 'element' }, 't1')).toBeNull()
    expect(
      parsePickerInboundEvent(win, win, { source: 'wexora-element-picker', token: 't1', type: 'cancelled' }, 't1')?.kind,
    ).toBe('cancelled')
  })

  it('注入脚本自包含且无 </script> 字面量，token 被 JSON 转义嵌入', () => {
    const script = buildPickerScript('pt-"quote"-1')
    expect(script).not.toContain('</script')
    expect(script).toContain('"pt-\\"quote\\"-1"')
    expect(buildPickerStopScript()).toContain('__wxPickerCommand')
  })
})
