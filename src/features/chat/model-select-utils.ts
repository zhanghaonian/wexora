/**
 * 模型选择器的纯函数工具（可直接单测）。
 */

export interface ModelOptionLike {
  id: string
  name?: string
  description?: string
  reasoning?: { defaultEffort?: string }
}

export interface ModelGroupLike {
  id: string
  name: string
  models: ModelOptionLike[]
}

/** 按模型 id / 名称 / 提供方名称过滤分组；无查询时原样返回非空组。 */
export function filterModelGroups(groups: readonly ModelGroupLike[], query: string): ModelGroupLike[] {
  const q = query.trim().toLowerCase()
  const out: ModelGroupLike[] = []
  for (const group of groups) {
    const providerHit = q.length > 0 && (group.id.toLowerCase().includes(q) || group.name.toLowerCase().includes(q))
    const models = q.length === 0 || providerHit
      ? group.models
      : group.models.filter((m) => m.id.toLowerCase().includes(q) || (m.name ?? '').toLowerCase().includes(q))
    if (models.length > 0) out.push({ ...group, models })
  }
  return out
}

/** 把上下文窗口 token 数格式化成易读短文案（如 上下文 1M、上下文 128K）。 */
export function formatContextDescription(contextWindow: unknown): string | undefined {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined
  if (contextWindow >= 1_000_000) {
    const m = contextWindow / 1_000_000
    return `上下文 ${Number.isInteger(m) ? m : m.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}M`
  }
  if (contextWindow >= 1_000) {
    const k = contextWindow / 1_000
    return `上下文 ${Number.isInteger(k) ? k : k.toFixed(1).replace(/\.0$/, '')}K`
  }
  return `上下文 ${contextWindow}`
}

export interface MenuPosition {
  left: number
  width: number
  maxHeight: number
  above: boolean
  /** above 时为相对视口底部的 bottom；below 时为相对视口顶部的 top。 */
  edgeOffset: number
}

/** 按视口可用空间计算 fixed 菜单坐标，上下只取一个方向，绝不同时设置 top 与 bottom。 */
export function computeMenuPosition(
  rect: { left: number; right: number; top: number; bottom: number; width: number },
  viewportWidth = window.innerWidth,
  viewportHeight = window.innerHeight,
): MenuPosition {
  const margin = 12
  const gap = 8
  const width = Math.min(Math.max(320, rect.width), Math.min(420, Math.max(220, viewportWidth - margin * 2)))
  const left = Math.min(Math.max(margin, rect.right - width), Math.max(margin, viewportWidth - width - margin))
  const aboveSpace = rect.top - gap - margin
  const belowSpace = viewportHeight - rect.bottom - gap - margin
  const above = aboveSpace >= 240 || aboveSpace >= belowSpace
  const available = Math.max(120, above ? aboveSpace : belowSpace)
  return {
    left: Math.round(left),
    width: Math.round(width),
    maxHeight: Math.round(Math.min(440, available)),
    above,
    edgeOffset: Math.round(above ? viewportHeight - rect.top + gap : rect.bottom + gap),
  }
}
