/**
 * 子智能体能力交集（P1-8）。
 *
 * 对齐 FastPlan 的 `agent_caps`：
 *   - allow 取交（子智能体不能比父更宽）；
 *   - 数值取小（轮次 / 并发）；
 *   - 写范围取严；
 *   - 沙箱取严。
 *
 * 声明超出父能力时**降级并提示**，不是报错：子智能体是作者声明的意图，
 * 父能力是运行时的硬边界，边界优先。
 */

export type SandboxLevel = 'none' | 'workspace' | 'full'

export interface SubagentCapabilities {
  /** 允许的工具名；undefined 表示不限制（仅在父也未限制时成立）。 */
  tools?: string[]
  /** 最大工具循环轮次。 */
  maxTurns?: number
  /** 允许写入的目录（绝对路径或相对工作区）。 */
  writeScope?: string[]
  /** 沙箱级别。 */
  sandbox?: SandboxLevel
}

const SANDBOX_RANK: Record<SandboxLevel, number> = { none: 0, workspace: 1, full: 2 }

function intersectList(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined {
  if (a === undefined) return b === undefined ? undefined : [...b]
  if (b === undefined) return [...a]
  const set = new Set(b)
  return a.filter((item) => set.has(item))
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.min(a, b)
}

function stricterSandbox(a: SandboxLevel | undefined, b: SandboxLevel | undefined): SandboxLevel | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return SANDBOX_RANK[a] <= SANDBOX_RANK[b] ? a : b
}

/**
 * 父能力 ∩ 子声明。
 *
 * @param parent 父智能体（或会话）的能力
 * @param declared 子智能体模板 / 角色文件里声明的能力
 */
export function intersectCapabilities(
  parent: SubagentCapabilities,
  declared: SubagentCapabilities,
): SubagentCapabilities {
  const out: SubagentCapabilities = {}
  const tools = intersectList(parent.tools, declared.tools)
  if (tools !== undefined) out.tools = tools
  const maxTurns = minDefined(parent.maxTurns, declared.maxTurns)
  if (maxTurns !== undefined) out.maxTurns = maxTurns
  const writeScope = intersectList(parent.writeScope, declared.writeScope)
  if (writeScope !== undefined) out.writeScope = writeScope
  const sandbox = stricterSandbox(parent.sandbox, declared.sandbox)
  if (sandbox !== undefined) out.sandbox = sandbox
  return out
}

/** 声明是否被父能力收窄（用于日志 / 提示）。 */
export function isNarrowed(parent: SubagentCapabilities, declared: SubagentCapabilities): boolean {
  const merged = intersectCapabilities(parent, declared)
  if (declared.tools !== undefined && (merged.tools === undefined || merged.tools.length < declared.tools.length)) return true
  if (declared.maxTurns !== undefined && merged.maxTurns !== undefined && merged.maxTurns < declared.maxTurns) return true
  if (declared.writeScope !== undefined && (merged.writeScope === undefined || merged.writeScope.length < declared.writeScope.length)) return true
  if (declared.sandbox !== undefined && merged.sandbox !== undefined && merged.sandbox !== declared.sandbox) return true
  return false
}
