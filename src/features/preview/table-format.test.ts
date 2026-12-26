import { describe, expect, it } from 'vitest'
import { columnLetter, compareTableValues, toCsv, toMarkdownTable } from './table-format'

describe('表格格式化（P2-4）', () => {
  it('CSV 引号 / 逗号 / 换行按 RFC 4180 转义', () => {
    const csv = toCsv([
      ['名称', '备注'],
      ['甲,乙', '含"引号"\n换行'],
    ])
    expect(csv).toBe('名称,备注\r\n"甲,乙","含""引号""\n换行"')
  })

  it('导出 CSV 支持 BOM 防 Excel 中文乱码', () => {
    expect(toCsv([['中文']], true).charCodeAt(0)).toBe(0xfeff)
  })

  it('Markdown 表格转义管道符与换行，空表头自动补列号', () => {
    const md = toMarkdownTable([], [['a|b', 'line1\nline2']])
    expect(md).toContain('| 列 1 | 列 2 |')
    expect(md).toContain('a\\|b')
    expect(md).toContain('line1<br>line2')
  })

  it('数值感知排序（去千分位与百分号）优于字符串字典序', () => {
    expect(compareTableValues('9', '10')).toBeLessThan(0)
    expect(compareTableValues('1,200', '99')).toBeGreaterThan(0)
    expect(compareTableValues('12%', '8%')).toBeGreaterThan(0)
  })

  it('Excel 列字母生成正确', () => {
    expect(columnLetter(0)).toBe('A')
    expect(columnLetter(25)).toBe('Z')
    expect(columnLetter(26)).toBe('AA')
  })
})
