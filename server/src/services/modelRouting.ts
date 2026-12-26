/**
 * L-8：按任务类型分派辅助模型（标题 / 摘要 / eval / 子智能体 / 思考预算档位）。
 *
 * 纯函数、零 IO，供 `index.ts` 与 `SessionService` 复用，便于离线验证。
 * settings 命名空间：`agent-model-routing`。
 */

export interface ModelRoutingConfig {
  /** `'provider/model'` 字符串或 `{ provider, model }` 对象。 */
  title?: string | { provider?: string; model?: string }
  summary?: string | { provider?: string; model?: string }
  eval?: string | { provider?: string; model?: string }
  /** 按角色名（explorer / worker / reviewer…）分派模型。 */
  subagent?: Record<string, string | { provider?: string; model?: string; reasoningEffort?: string }>
  /** 按任务档位配置思考预算：数字（统一值）或 `{ default, code, chat }`。 */
  thinkingBudget?: number | { default?: number; code?: number; chat?: number }
}

export interface ModelRef {
  provider: string
  model: string
  reasoningEffort?: string
}

/** 解析 `'provider/model'` 或 `{ provider, model }`；非法返回 undefined。 */
export function parseModelRoute(spec: unknown): ModelRef | undefined {
  if (typeof spec === 'string') {
    const trimmed = spec.trim()
    const slash = trimmed.indexOf('/')
    if (slash <= 0 || slash === trimmed.length - 1) return undefined
    const provider = trimmed.slice(0, slash).trim()
    const model = trimmed.slice(slash + 1).trim()
    return provider.length > 0 && model.length > 0 ? { provider, model } : undefined
  }
  if (spec !== null && typeof spec === 'object') {
    const obj = spec as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    if (typeof obj.provider === 'string' && obj.provider.trim().length > 0 && typeof obj.model === 'string' && obj.model.trim().length > 0) {
      return {
        provider: obj.provider.trim(),
        model: obj.model.trim(),
        ...(typeof obj.reasoningEffort === 'string' ? { reasoningEffort: obj.reasoningEffort } : {}),
      }
    }
  }
  return undefined
}

/** 标题模型路由：配置为空时回落会话主模型。 */
export function resolveTitleRoute(config: ModelRoutingConfig | undefined, fallback: ModelRef): ModelRef {
  return parseModelRoute(config?.title) ?? fallback
}

/**
 * 子智能体模型解析顺序：
 * `args.model` → `template.model` → 路由表 `subagent[role]` → 父会话 selection。
 */
export function resolveSubagentModel(input: {
  argModel?: unknown
  templateModel?: unknown
  role?: string
  templateName?: string
  config?: ModelRoutingConfig
  parentSelection?: ModelRef
}): ModelRef | undefined {
  const fromArg = parseModelRoute(input.argModel)
  if (fromArg !== undefined) return fromArg
  const fromTemplate = parseModelRoute(input.templateModel)
  if (fromTemplate !== undefined) return fromTemplate
  const routes = input.config?.subagent
  if (routes !== undefined && typeof routes === 'object') {
    const keys = [input.role?.trim(), input.templateName?.trim()].filter((k): k is string => k !== undefined && k.length > 0)
    for (const key of keys) {
      const hit = parseModelRoute(routes[key]) ?? parseModelRoute(routes[key.toLowerCase()])
      if (hit !== undefined) return hit
    }
  }
  return input.parentSelection !== undefined ? { ...input.parentSelection } : undefined
}

/** 思考预算档位解析：显式档位 → default → fallback（返回 >0 的预算，0 表示关闭思考返回 undefined）。 */
export function resolveThinkingBudgetFromRouting(
  config: ModelRoutingConfig | undefined,
  kind = 'default',
  fallback?: number,
): number | undefined {
  const tb = config?.thinkingBudget
  const pick = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? (v > 0 ? Math.floor(v) : undefined) : undefined
  if (typeof tb === 'number') return pick(tb) ?? (fallback !== undefined && fallback > 0 ? fallback : undefined)
  if (tb !== undefined && typeof tb === 'object') {
    const map = tb as Record<string, unknown>
    if (typeof map[kind] === 'number') return pick(map[kind])
    if (typeof map.default === 'number') return pick(map.default)
  }
  return fallback !== undefined && fallback > 0 ? Math.floor(fallback) : undefined
}
