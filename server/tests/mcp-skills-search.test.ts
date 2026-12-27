import { describe, expect, it } from 'vitest'
import {
  analyzeQuery,
  buildAiSystemPrompt,
  buildSearchCatalog,
  localSearch,
  mergeAiResults,
  parseAiSearchReply,
  summarizeLocal,
  tokenize,
  type McpSkillsSearchItem,
} from '../src/services/mcpSkillsSearch.js'

function mcp(overrides: Partial<McpSkillsSearchItem> = {}): McpSkillsSearchItem {
  return {
    kind: 'mcp',
    id: 'mcp-github',
    name: 'github',
    description: '操作 GitHub 仓库、Issue 与 Pull Request',
    note: '',
    category: '开发',
    tags: ['transport:stdio', 'git'],
    tools: ['search_code', 'create_issue', 'list_pull_requests'],
    toolText: 'search_code 在 GitHub 仓库中搜索代码 create_issue 创建 Issue',
    target: 'npx -y @modelcontextprotocol/server-github',
    enabled: true,
    status: 'ready',
    toolCount: 3,
    ...overrides,
  }
}

function skill(overrides: Partial<McpSkillsSearchItem> = {}): McpSkillsSearchItem {
  return {
    kind: 'skill',
    id: '/skills/pdf-tools/SKILL.md',
    name: 'pdf-tools',
    description: '拆分、合并、提取 PDF 文本并生成摘要',
    note: '',
    category: 'SKILL.md',
    tags: [],
    tools: [],
    toolText: '',
    target: '/skills/pdf-tools/SKILL.md',
    enabled: true,
    status: 'ready',
    toolCount: 0,
    source: 'directory',
    path: '/skills/pdf-tools/SKILL.md',
    ...overrides,
  }
}

describe('MCP 与技能智能搜索 · 分词', () => {
  it('英文按串拆词，复合标识符再拆段', () => {
    expect(tokenize('Search_Code in GitHub-repo')).toEqual(
      expect.arrayContaining(['search_code', 'search', 'code', 'github-repo', 'github', 'repo', 'in']),
    )
  })

  it('中文按 bigram 切分', () => {
    const tokens = tokenize('帮我搜索代码')
    expect(tokens).toEqual(expect.arrayContaining(['帮我', '我搜', '搜索', '索代', '代码']))
  })
})

describe('MCP 与技能智能搜索 · 查询理解', () => {
  it('中文自然语言会触发同义联想与意图概念', () => {
    const analysis = analyzeQuery('帮我找能搜索 GitHub 代码的工具', 'zh')
    expect(analysis.tokens).toEqual(expect.arrayContaining(['github', '搜索', '代码']))
    expect(analysis.expanded).toEqual(expect.arrayContaining(['repo', 'repository', 'commit']))
    expect(analysis.concepts.map((item) => item.label)).toContain('代码托管')
  })

  it('停用词不进入直接词', () => {
    const analysis = analyzeQuery('帮我找一个可以用的工具', 'zh')
    expect(analysis.tokens).not.toContain('一个')
    expect(analysis.tokens).not.toContain('工具')
  })
})

describe('MCP 与技能智能搜索 · 本地排序', () => {
  const items = [
    mcp(),
    skill(),
    mcp({
      id: 'mcp-browser',
      name: 'browser',
      description: '浏览器自动化、网页抓取与截图',
      tools: ['navigate', 'screenshot'],
      toolText: 'navigate 打开网页 screenshot 截图',
      target: 'npx browser-mcp',
      category: '网页',
    }),
  ]

  it('名称精确命中排第一', () => {
    const result = localSearch(items, 'github', { locale: 'zh' })
    expect(result.hits[0]?.id).toBe('mcp-github')
    expect(result.nameExact).toContain('mcp-github')
    expect(result.hits[0]?.score).toBeGreaterThan(0.9)
  })

  it('中文同义联想能命中 GitHub', () => {
    const result = localSearch(items, '有没有能托管代码仓库的工具', { locale: 'zh' })
    expect(result.hits.map((hit) => hit.id)).toContain('mcp-github')
    expect(result.concepts).toContain('代码托管')
  })

  it('英文拼写错误可以模糊命中', () => {
    const result = localSearch(items, 'githbu', { locale: 'en' })
    expect(result.hits[0]?.id).toBe('mcp-github')
    expect(result.hits[0]?.reasons.join(' ')).toMatch(/fuzzy/)
  })

  it('工具说明参与匹配', () => {
    const result = localSearch(items, 'search code inside repository', { locale: 'en' })
    expect(result.hits[0]?.id).toBe('mcp-github')
  })

  it('技能描述命中 PDF 需求', () => {
    const result = localSearch(items, '帮我提取 PDF 文本做摘要', { locale: 'zh' })
    expect(result.hits[0]?.kind).toBe('skill')
    expect(result.hits[0]?.id).toBe('/skills/pdf-tools/SKILL.md')
  })

  it('已停用的条目降权但不算没命中', () => {
    const enabled = localSearch([mcp()], 'github', { locale: 'zh' }).hits[0]
    const disabled = localSearch([mcp({ enabled: false })], 'github', { locale: 'zh' }).hits[0]
    expect(disabled).toBeDefined()
    expect(disabled!.score).toBeLessThan(enabled!.score)
    expect(disabled!.reasons.join(' ')).toMatch(/已停用/)
  })

  it('无关查询返回空结果', () => {
    const result = localSearch(items, '订一张去上海的机票', { locale: 'zh' })
    expect(result.hits).toHaveLength(0)
  })
})

describe('MCP 与技能智能搜索 · 模型结果合并', () => {
  const items = [
    mcp(),
    mcp({
      id: 'mcp-browser',
      name: 'browser',
      description: '浏览器自动化、网页抓取与截图',
      tools: ['navigate', 'screenshot'],
      toolText: 'navigate 打开网页 screenshot 截图',
      target: 'npx browser-mcp',
    }),
  ]
  const local = localSearch(items, 'github', { locale: 'zh' })

  it('模型按候选清单下标重排，而不是 local.hits 下标', () => {
    // catalog[1] 是 browser（本地未命中），模型选中它；如果实现误用 local.hits
    // 下标，这条会被丢掉。
    const reply = {
      intent: '网页',
      summary: '选 browser',
      hits: [{ index: 1, score: 0.9, reason: '网页抓取' }],
      related: ['browser 怎么用'],
    }
    const merged = mergeAiResults(local, reply, { locale: 'zh', catalog: local.catalog })
    const browser = merged.results.find((hit) => hit.id === 'mcp-browser')
    expect(browser?.rankSource).toBe('ai')
    expect(browser?.reasons[0]).toMatch(/AI 推荐/)
    expect(merged.results.map((hit) => hit.id)).toContain('mcp-github')
  })

  it('模型返回越界下标会被丢弃', () => {
    const reply = {
      intent: '',
      summary: '',
      hits: [{ index: 99, score: 1, reason: 'x' }],
      related: [],
    }
    const merged = mergeAiResults(local, reply, { locale: 'zh', catalog: local.catalog })
    expect(merged.results[0]?.id).toBe('mcp-github')
    expect(merged.aiApplied).toBe(false)
  })

  it('英文语气下 AI 理由前缀本地化', () => {
    const english = localSearch(items, 'browser', { locale: 'en' })
    const merged = mergeAiResults(english, {
      intent: 'browser',
      summary: '',
      hits: [{ index: 0, score: 0.9, reason: 'web automation' }],
      related: [],
    }, { locale: 'en', catalog: english.catalog })
    expect(merged.results[0]?.reasons[0]).toContain('AI pick:')
  })

  it('精确命中始终置顶', () => {
    const exact = localSearch(items, 'browser', { locale: 'zh' })
    const reply = {
      intent: 'github',
      summary: '',
      hits: [{ index: 0, score: 0.99, reason: 'github' }],
      related: [],
    }
    const merged = mergeAiResults(exact, reply, { locale: 'zh', catalog: exact.catalog })
    expect(merged.results[0]?.id).toBe('mcp-browser')
  })
})

describe('MCP 与技能智能搜索 · 模型回复解析', () => {
  it('容忍 markdown 围栏与前后解释', () => {
    const parsed = parseAiSearchReply(
      '好的：\n```json\n{"intent":"代码搜索","summary":"推荐 github","results":[{"id":"0","score":93,"reason":"代码搜索"}],"related":["github 工具"]}\n```\n以上。',
    )
    expect(parsed?.intent).toBe('代码搜索')
    expect(parsed?.hits[0]).toEqual({ index: 0, score: 0.93, reason: '代码搜索' })
    expect(parsed?.related).toEqual(['github 工具'])
  })

  it('非法 JSON 返回 null', () => {
    expect(parseAiSearchReply('不是 JSON')).toBeNull()
    expect(parseAiSearchReply('{broken')).toBeNull()
  })

  it('空结果 + summary 仍然有效', () => {
    const parsed = parseAiSearchReply('{"summary":"没有匹配项","results":[]}')
    expect(parsed?.summary).toBe('没有匹配项')
    expect(parsed?.hits).toHaveLength(0)
  })
})

describe('MCP 与技能智能搜索 · 辅助输出', () => {
  it('候选清单包含工具与目标', () => {
    const items = [mcp()]
    const catalog = buildSearchCatalog(items, 'zh')
    expect(catalog).toContain('#0')
    expect(catalog).toContain('search_code')
    expect(catalog).toContain('npx -y')
  })

  it('系统提示词声明候选清单为不可信数据', () => {
    expect(buildAiSystemPrompt('zh')).toContain('不可信数据')
  })

  it('本地总结包含结果数量', () => {
    const local = localSearch([mcp()], 'github', { locale: 'zh' })
    const summary = summarizeLocal(local, 'zh')
    expect(summary).toContain('1 个相关结果')
    expect(summary).toContain('MCP 1')
  })
})
