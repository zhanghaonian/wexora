/**
 * 市场数据源与加载。
 *
 * 桌面版的目录协议（见 `~/.dsh/dsh-market/`）：
 *   - 目录上游 `https://awesome-dsh-plugin.com/plugins.json`；
 *   - 客户端按 region 拉取，缓存到 `~/.dsh/dsh-market/catalog-served/v1/<keyHash>.json`；
 *   - 每个 profile 的启用/分组/region 记在 `~/.dsh/profiles/<p>/.dsh-market/state.json`。
 *
 * Wexora 的渲染进程没有 fs / 不能跑 CLI，因此这里提供三类源：
 *   - `official`：运行时 fetch 上游 JSON（受网络与 CORS 限制，失败会如实报错）；
 *   - `snapshot`：内置离线快照（本机缓存的裁取，保证无网也能看到目录）；
 *   - `custom`：自定义 URL（用户贴一个 catalog-served/v1 JSON 地址）。
 */

import { parseMarketCatalog, type MarketCatalog } from './catalog'
import { catalogSnapshot } from './catalog-snapshot'

export type MarketSourceId = 'official' | 'snapshot' | 'custom'

export interface MarketSource {
  id: MarketSourceId
  /** 界面显示名（locale key，由 UI 层翻译）。 */
  labelKey: 'sourceOfficial' | 'sourceSnapshot' | 'sourceCustom'
  /** 远程源的默认 URL（custom 由用户输入）。 */
  url?: string
}

export const MARKET_SOURCES: readonly MarketSource[] = [
  { id: 'official', labelKey: 'sourceOfficial', url: 'https://awesome-dsh-plugin.com/plugins.json' },
  { id: 'snapshot', labelKey: 'sourceSnapshot' },
  { id: 'custom', labelKey: 'sourceCustom' },
]

export const DEFAULT_MARKET_SOURCE: MarketSourceId = 'snapshot'

/** 快照只解析一次：309KB 的 JSON 每次切页都 parse 一遍会明显掉帧。 */
let snapshotCache: MarketCatalog | null = null

function loadSnapshot(): MarketCatalog {
  if (snapshotCache === null) snapshotCache = parseMarketCatalog(catalogSnapshot)
  return snapshotCache
}

export interface LoadedMarketCatalog {
  catalog: MarketCatalog
  /** 实际数据来源说明（用于 UI 标注新鲜度与出处）。 */
  origin: {
    sourceId: MarketSourceId
    url?: string
    /** 快照时间（仅 snapshot）。 */
    capturedAt?: string
  }
}

/** fetch 一个 URL 并解析为目录；带超时，失败抛可读错误。 */
async function fetchCatalog(url: string, timeoutMs: number): Promise<MarketCatalog> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
      cache: 'no-store',
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const raw: unknown = await response.json()
    return parseMarketCatalog(raw)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`加载超时（${timeoutMs / 1000}s）`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 加载目录。`custom` 必须给 `customUrl`，否则抛错。
 * 快照走 `parseMarketCatalog` 同一套校验，保证两条来源形状一致。
 */
export async function loadMarketCatalog(
  sourceId: MarketSourceId,
  customUrl?: string,
  timeoutMs = 15_000,
): Promise<LoadedMarketCatalog> {
  if (sourceId === 'snapshot') {
    return {
      catalog: loadSnapshot(),
      origin: {
        sourceId,
        capturedAt:
          (catalogSnapshot as { capturedAt?: string }).capturedAt ?? undefined,
      },
    }
  }
  const url =
    sourceId === 'custom'
      ? (customUrl ?? '').trim()
      : (MARKET_SOURCES.find((row) => row.id === sourceId)?.url ?? '')
  if (url.length === 0) {
    throw new Error(
      sourceId === 'custom' ? '请先填写自定义目录 URL' : '该来源没有配置 URL',
    )
  }
  // 自定义地址只允许 http(s)：`javascript:` / `file:` 既不是目录，也不该被 fetch。
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('自定义目录 URL 必须是 http(s) 地址')
  }
  const catalog = await fetchCatalog(url, timeoutMs)
  return { catalog, origin: { sourceId, url } }
}
