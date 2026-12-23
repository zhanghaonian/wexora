/**
 * 市场首屏缓存。
 *
 * 目标：应用启动时就把「全部来源 / 魔搭」首屏拉进内存，用户点进
 * 「MCP 与技能」时直接渲染，不再先看到一片骨架屏。
 *
 * 数据来源有两层：
 *   - 后端启动预热 + `market-cache.json` 落盘（`server/src/services/marketCatalog.ts`）；
 *   - 本模块的启动预热（`primeMarket`），把后端缓存搬进前端内存。
 *
 * 页面打开后仍会后台刷新一次（SWR），所以这里的数据可能稍旧，
 * 但比空白等待更符合「打开就能看」的预期。
 */
import type {
  MarketMcpEntry,
  MarketPage,
  MarketSkillEntry,
  McpSkillsHost,
} from './host'

const mcpPages = new Map<string, MarketPage<MarketMcpEntry>>()
const skillPages = new Map<string, MarketPage<MarketSkillEntry>>()

function key(source: string, query: string): string {
  return `${source}|${query}`
}

export function getMcpPage(source: string, query = ''): MarketPage<MarketMcpEntry> | undefined {
  return mcpPages.get(key(source, query))
}

export function getSkillPage(source: string, query = ''): MarketPage<MarketSkillEntry> | undefined {
  return skillPages.get(key(source, query))
}

export function setMcpPage(source: string, query: string, page: MarketPage<MarketMcpEntry>): void {
  mcpPages.set(key(source, query), page)
}

export function setSkillPage(source: string, query: string, page: MarketPage<MarketSkillEntry>): void {
  skillPages.set(key(source, query), page)
}

let primeHost: McpSkillsHost | undefined
let primeStarted = false

/**
 * 启动预热。幂等；换 host（重连后端）时清空旧数据重来。
 *
 * 只预热默认视图与魔搭来源：HF 慢，交给后端预热 / 用户切换时再拉。
 */
export function primeMarket(host: McpSkillsHost): void {
  if (primeHost !== undefined && primeHost !== host) {
    mcpPages.clear()
    skillPages.clear()
    primeStarted = false
  }
  primeHost = host
  if (primeStarted) return
  primeStarted = true

  const load = (kind: 'mcp' | 'skill', source: string): void => {
    const input = { source, query: '', page: 1, pageSize: 20 }
    // 先读后端缓存（启动预热 / 上次落盘），命中就立刻进 store。
    const peek = kind === 'mcp' ? host.peekMcpMarket(input) : host.peekSkillMarket(input)
    void peek
      .then((page) => {
        if (page === undefined) return
        // 后台刷新可能已经先把新数据写进来了，别让慢一点的 peek 覆盖它。
        const existing = kind === 'mcp' ? getMcpPage(source, '') : getSkillPage(source, '')
        if (existing !== undefined) return
        if (kind === 'mcp') setMcpPage(source, '', page as MarketPage<MarketMcpEntry>)
        else setSkillPage(source, '', page as MarketPage<MarketSkillEntry>)
      })
      .catch(() => undefined)
    // 再后台刷新，保证数据不过期。
    const fetch = kind === 'mcp' ? host.listMcpMarket(input) : host.listSkillMarket(input)
    void fetch
      .then((page) => {
        if (kind === 'mcp') setMcpPage(source, '', page as MarketPage<MarketMcpEntry>)
        else setSkillPage(source, '', page as MarketPage<MarketSkillEntry>)
      })
      .catch(() => undefined)
  }

  for (const source of ['all', 'modelscope']) {
    load('mcp', source)
    load('skill', source)
  }
}