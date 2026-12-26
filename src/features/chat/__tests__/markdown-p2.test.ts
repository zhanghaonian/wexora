import { describe, expect, it } from 'vitest'
import {
  WORKSPACE_LINK_PREFIX,
  extractWorkspaceLinkTarget,
  isPrivateOrLocalHost,
  parseCodeInfo,
  rewriteMarkdownSafety,
  splitMarkdownFences,
} from '../markdown-utils'
import { buildDiffRows, diffStats, foldContextRows, toSplitPairs } from '../diff-model'

describe('markdown fence 切分（P2-1 / P2-2）', () => {
  it('切出普通围栏、保留非围栏段落文本', () => {
    const segs = splitMarkdownFences('前文\n\n```mermaid\ngraph TD\nA-->B\n```\n\n后文')
    expect(segs).toHaveLength(3)
    expect(segs[0]).toEqual({ type: 'markdown', text: '前文\n\n' })
    expect(segs[1]).toEqual({ type: 'code', info: 'mermaid', code: 'graph TD\nA-->B' })
    expect(segs[2]).toEqual({ type: 'markdown', text: '\n\n后文' })
  })

  it('支持四反引号围栏内嵌三反引号，不误切', () => {
    const segs = splitMarkdownFences('````markdown\n```ts\nconst a = 1\n```\n````\n尾部')
    expect(segs[0]).toEqual({ type: 'code', info: 'markdown', code: '```ts\nconst a = 1\n```' })
    expect(segs[1]?.type).toBe('markdown')
  })

  it('流式未闭合 fence 不产生半截代码段（原样走 MarkdownText）', () => {
    const segs = splitMarkdownFences('说明\n\n```mermaid\ngraph TD\n  A-->')
    expect(segs.every((s) => s.type === 'markdown')).toBe(true)
  })

  it('parseCodeInfo 解析语言与 {1,3-5} 行高亮区间', () => {
    expect(parseCodeInfo('ts {1,3-5}')).toEqual({ lang: 'ts', highlightLines: [1, 3, 4, 5] })
    expect(parseCodeInfo('python:app.py')).toEqual({ lang: 'python', highlightLines: [] })
  })
})

describe('远程图片防内网探测与相对链接（P2-5）', () => {
  it('识别 localhost / IPv4 私网 / 十进制与十六进制混淆 IP / IPv6 本地地址', () => {
    for (const host of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.1.5', '172.16.0.1', '172.31.255.1', '169.254.1.1', '0.0.0.0', '2130706433', '0x7f000001', '::1', 'foo.local']) {
      expect(isPrivateOrLocalHost(host)).toBe(true)
    }
    for (const host of ['example.com', '8.8.8.8', '172.32.0.1', '192.169.0.1']) {
      expect(isPrivateOrLocalHost(host)).toBe(false)
    }
  })

  it('私网图片改写为 wx-blocked-image 围栏，公网图片保持原样', () => {
    const input = '看 ![内网](http://127.0.0.1:8080/admin) 和 ![公网](https://example.com/a.png)'
    const out = rewriteMarkdownSafety(input)
    expect(out).toContain('```wx-blocked-image\nhttp://127.0.0.1:8080/admin\n```')
    expect(out).toContain('![公网](https://example.com/a.png)')
    expect(splitMarkdownFences(out).some((s) => s.type === 'code' && s.info === 'wx-blocked-image')).toBe(true)
  })

  it('代码围栏内的图片示例绝不改写', () => {
    const input = '```md\n![演示](http://localhost:3000/x.png)\n```'
    expect(rewriteMarkdownSafety(input)).toBe(input)
  })

  it('相对文件链接包装成虚拟 https 地址且可还原，http/锚点链接不改', () => {
    const input = '见 [说明文档](docs/使用说明.md) 与 [外链](https://example.com) 与 [锚点](#fn-1)'
    const out = rewriteMarkdownSafety(input)
    const hrefMatch = /href|\]\(([^)]+)\)/.exec(out)
    void hrefMatch
    const firstLink = /\]\(([^)]+)\)/.exec(out)?.[1] ?? ''
    expect(firstLink.startsWith(WORKSPACE_LINK_PREFIX)).toBe(true)
    expect(extractWorkspaceLinkTarget(firstLink)).toBe('docs/使用说明.md')
    expect(out).toContain('](https://example.com)')
    expect(out).toContain('](#fn-1)')
  })

  it('图片不会被当成相对链接改写', () => {
    const out = rewriteMarkdownSafety('![本地图](./assets/a.png)')
    expect(out).toBe('![本地图](./assets/a.png)')
  })
})

describe('真 Diff 行模型（P2-3）', () => {
  it('交错行、双行号与 +N/-M 统计正确', () => {
    const rows = buildDiffRows('keep\nold-1\nold-2\nend\n', 'keep\nnew-1\nnew-2\nend\n')
    const stats = diffStats(rows)
    expect(stats).toEqual({ added: 2, removed: 2 })
    expect(rows[0]).toMatchObject({ kind: 'context', oldNo: 1, newNo: 1 })
    // 相邻替换行按 del/add 配对交错
    expect(rows[1]!.kind).toBe('del')
    expect(rows[2]!.kind).toBe('add')
    expect(rows[1]!.newNo).toBeNull()
    expect(rows[2]!.oldNo).toBeNull()
  })

  it('未变更长段折叠为 fold 项，展开后还原全部行', () => {
    const many = Array.from({ length: 20 }, (_, i) => `line${i}`).join('\n')
    const rows = buildDiffRows(many, many)
    const folded = foldContextRows(rows, 3, false)
    expect(folded.some((f) => f.type === 'fold')).toBe(true)
    const expanded = foldContextRows(rows, 3, true)
    expect(expanded).toHaveLength(rows.length)
  })

  it('并排视图 del/add 左右对齐且行数不丢', () => {
    const rows = buildDiffRows('a\nb\n', 'c\n')
    const pairs = toSplitPairs(rows)
    expect(pairs).toHaveLength(2)
    expect(pairs[0]!.left?.kind).toBe('del')
    expect(pairs[0]!.right?.kind).toBe('add')
    expect(pairs[1]!.right).toBeNull()
  })
})
