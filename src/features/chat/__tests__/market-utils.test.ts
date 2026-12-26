import { describe, expect, it } from 'vitest'
import { cleanMarketDescription, formatMarketCount } from '../../mcp-skills/market-utils'

describe('market-utils', () => {
  it('清洗单行裸 frontmatter 时回退为空字符串', () => {
    expect(cleanMarketDescription('--- license: mit')).toBe('')
    expect(cleanMarketDescription('---\nlicense: apache-2.0')).toBe('')
  })

  it('剥离多行 frontmatter 块保留正文描述并折叠换行', () => {
    expect(cleanMarketDescription('---\nlicense: mit\nauthor: foo\n---\n网页\n抓取工具')).toBe('网页 抓取工具')
  })

  it('正常中文描述原样保留', () => {
    expect(cleanMarketDescription('帮你挑选最符合业务场景的模型。')).toBe('帮你挑选最符合业务场景的模型。')
  })

  it('大数字紧凑格式化', () => {
    expect(formatMarketCount(344856727)).toBe('344.9M')
    expect(formatMarketCount(873004)).toBe('873K')
    expect(formatMarketCount(1714)).toBe('1714')
    expect(formatMarketCount(0)).toBe('0')
    expect(formatMarketCount(2_000_000)).toBe('2M')
  })
})
