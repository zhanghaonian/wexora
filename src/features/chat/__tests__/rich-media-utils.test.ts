import { describe, expect, it } from 'vitest'
import {
  buildSandboxCsp,
  buildSandboxedHtmlDoc,
  extractHtmlTitle,
  parseEChartsOption,
  sanitizeSvgMarkup,
} from '../rich-media-utils'

describe('ECharts 配置安全解析（零代码执行）', () => {
  it('标准 JSON 原样解析', () => {
    const { option, warnings } = parseEChartsOption('{"series":[{"type":"bar","data":[1,2]}]}')
    expect(warnings).toEqual([])
    expect((option.series as Array<{ data: number[] }>)[0]?.data).toEqual([1, 2])
  })

  it('无引号键 + 单引号 + 注释 + 尾逗号 + 模板纯文本 + 十六进制颜色全部解析', () => {
    const src = `
      const option = {
        // 标题配置
        title: { text: '月度销量', subtext: "https://example.com/a?x=1/*不是注释*/", },
        /* 多行
           注释 */
        tooltip: { trigger: \`axis\`, },
        color: ['#5470c6', 0x91cc75],
        series: [
          { name: '华东', type: 'bar', data: [120, 200, 150,], },
        ],
      };
    `
    const { option, warnings } = parseEChartsOption(src)
    expect(warnings).toEqual([])
    const title = option.title as { text: string; subtext: string }
    expect(title.text).toBe('月度销量')
    expect(title.subtext).toBe('https://example.com/a?x=1/*不是注释*/')
    expect(option.color).toEqual(['#5470c6', 0x91cc75])
    expect((option.series as Array<{ data: number[] }>)[0]?.data).toEqual([120, 200, 150])
  })

  it('箭头与普通 function 回调被安全跳过并给警告，函数体内的赋值代码绝不执行', () => {
    const g = globalThis as Record<string, unknown>
    delete g.__wxPwned
    const src = `{
      xAxis: { type: 'category', data: ['A', 'B'] },
      yAxis: { axisLabel: { formatter: function(v) { globalThis.__wxPwned = 1; return v + '%' } } },
      series: [{ type: 'bar', data: [1, 2] }],
      tooltip: { formatter: (p) => p.name },
      visualMap: { pieces: [{ when: (x) => x > 1 }] },
    }`
    const { option, warnings } = parseEChartsOption(src)
    expect((globalThis as Record<string, unknown>).__wxPwned).toBeUndefined()
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain('已省略 3 个函数回调')
    expect((option.yAxis as { axisLabel?: unknown }).axisLabel).toEqual({})
    expect(option.tooltip).toEqual({})
    expect(option.series).toEqual([{ type: 'bar', data: [1, 2] }])
  })

  it('IIFE / eval / 变量引用 / 模板插值等非纯数据语法直接拒绝且不执行', () => {
    const g = globalThis as Record<string, unknown>
    delete g.__wxPwned
    expect(() => parseEChartsOption(`{ a: (function(){ globalThis.__wxPwned = 2 })() }`)).toThrow()
    expect(() => parseEChartsOption(`{ a: alert(1) }`)).toThrow()
    expect(() => parseEChartsOption('{ a: `hi ${1+1}` }')).toThrow()
    expect(g.__wxPwned).toBeUndefined()
  })
})

describe('HTML 沙箱 CSP 与文档构造', () => {
  it('默认 CSP 允许内联脚本/样式但禁一切外网与 iframe/表单/worker；剥除恶意 CSP meta 与 base 标签', () => {
    const evil = `<html><head><base href="https://evil.example/"><meta http-equiv="Content-Security-Policy" content="default-src *; script-src *"><title>看板 Demo</title></head><body><script>console.log(1)</script></body></html>`
    const doc = buildSandboxedHtmlDoc(evil)
    expect(doc).toContain("connect-src 'none'")
    expect(doc).toContain("frame-src 'none'")
    expect(doc).toContain("base-uri 'none'")
    expect(doc).not.toContain('default-src *')
    expect(doc).not.toContain('<base ')
    expect(doc).toContain('name="viewport"')
    expect(extractHtmlTitle(evil)).toBe('看板 Demo')
    expect(buildSandboxCsp(true)).toContain('connect-src https:')
    expect(buildSandboxCsp(false)).toContain("connect-src 'none'")
  })

  it('片段 HTML（无 html/head 标签）被包装成带 head 的完整文档；已有 head 时 CSP 紧跟 head 首位', () => {
    const frag = '<div style="color:red">Hello</div>'
    const wrapped = buildSandboxedHtmlDoc(frag)
    expect(wrapped.startsWith('<!doctype html><html><head>')).toBe(true)
    expect(wrapped).toContain(frag)
    const full = buildSandboxedHtmlDoc('<!doctype html><html><head><title>T</title></head><body>ok</body></html>')
    expect(full.indexOf('Content-Security-Policy')).toBeLessThan(full.indexOf('<title>'))
  })
})

describe('SVG 消毒', () => {
  it('剥 script / iframe / foreignObject / 事件属性（含无引号）与外链/javascript href，保留内部 # 引用', () => {
    const dirty = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" onload=alert(1)>
      <defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>
      <script>alert(1)</script>
      <foreignObject width="100"><div>html</div></foreignObject>
      <iframe src="https://evil.example"></iframe>
      <rect width="10" height="10" fill="url(#g)" onclick="alert(2)" style="fill:url(https://evil.example/x)"/>
      <a href="javascript:alert(3)"><text>bad</text></a>
      <a xlink:href="#node-1"><use href="#node-1"/></a>
    </svg>`
    const clean = sanitizeSvgMarkup(dirty)
    expect(clean).not.toMatch(/<script|<iframe|foreignObject|onload|onclick|javascript:/i)
    expect(clean).not.toContain('evil.example')
    expect(clean).toContain('url(#g)')
    expect(clean).toContain('xlink:href="#node-1"')
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"')
  })

  it('非 SVG 输入返回空串', () => {
    expect(sanitizeSvgMarkup('hello world')).toBe('')
    expect(sanitizeSvgMarkup('')).toBe('')
  })
})
