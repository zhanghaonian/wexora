/**
 * 信任层级（P0-05）。
 *
 * 对齐 FastPlan 的「本地 / 服务器策略分级」：
 *   - `local`：本机桌面，策略放开且可配置；
 *   - `server`：远程可达的前门，执行与联网默认收紧，且是**硬上限**；
 *   - `auto`：按部署属性推断，推断结果在启动时校验，不允许「配置漏写就
 *     自动变成本地」。
 *
 * 关键判据：**回环地址不能作为「本地」的判据**。是否 server 由部署属性
 * （监听地址 / 显式开关 / 环境变量）决定，而不是由请求来源决定。
 *
 * 本模块是纯函数 + 一个可配置 tier；不依赖 settings，避免与 RPC 层循环。
 */

export type TrustTier = 'local' | 'server' | 'auto'
export type ResolvedTier = 'local' | 'server'
export type AccessMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface TrustPolicy {
  /** 实际生效的层级（auto 已解析）。 */
  tier: ResolvedTier
  /** 用户配置值。 */
  configured: TrustTier
  /** 该层级允许的最高访问模式。 */
  maxAccessMode: AccessMode
  /** 写 / 执行 / 联网是否必须逐次审批。 */
  requireApproval: boolean
  /** 是否允许工具联网（模型 API 不走这条）。 */
  allowNetwork: boolean
  /** 是否允许 shell / 作业执行。 */
  allowShell: boolean
  /** 给人看的判定理由。 */
  reason: string
}

const RANK: Record<AccessMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1'])

let configuredTier: TrustTier = 'auto'

export function setConfiguredTier(tier: TrustTier): void {
  configuredTier = tier
}

export function getConfiguredTier(): TrustTier {
  return configuredTier
}

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase()
  if (value.length === 0) return false
  if (LOOPBACK.has(value)) return true
  return value.startsWith('127.')
}

/**
 * 解析实际层级。
 *
 * 优先级：环境变量强制 > 用户配置 > 部署属性推断。
 * `auto` 下只要监听地址不是回环，就判为 server——宁可误伤本地，也不把
 * 远程前门当成本机。
 */
export function detectTier(configured: TrustTier = configuredTier, env: NodeJS.ProcessEnv = process.env): ResolvedTier {
  const forced = env.WEXORA_TRUST_TIER
  if (forced === 'local' || forced === 'server') return forced
  if (configured === 'local' || configured === 'server') return configured
  const host = env.WEXORA_SERVER_HOST
  if (host !== undefined && host.length > 0 && !isLoopbackHost(host)) return 'server'
  if (env.WEXORA_TRUST_REMOTE === '1') return 'server'
  return 'local'
}

export function resolvePolicy(requested: AccessMode, configured: TrustTier = configuredTier): TrustPolicy {
  const tier = detectTier(configured)
  if (tier === 'server') {
    const maxAccessMode: AccessMode = RANK[requested] > RANK['workspace-write'] ? 'workspace-write' : requested
    return {
      tier,
      configured,
      maxAccessMode,
      requireApproval: true,
      allowNetwork: false,
      allowShell: false,
      reason: 'server 信任层级：远程可达，执行与联网默认收紧，完全权限不可用',
    }
  }
  return {
    tier,
    configured,
    maxAccessMode: requested,
    requireApproval: requested !== 'danger-full-access',
    allowNetwork: true,
    allowShell: true,
    reason:
      requested === 'danger-full-access'
        ? 'local 信任层级：完全权限'
        : 'local 信任层级：按会话档位审批',
  }
}

/** 把请求的档位夹到策略允许的上限。 */
export function clampAccessMode(requested: AccessMode, configured: TrustTier = configuredTier): AccessMode {
  return resolvePolicy(requested, configured).maxAccessMode
}
