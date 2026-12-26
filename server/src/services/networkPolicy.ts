/**
 * 网络域名 allowlist（P3-09）。
 *
 * 空列表 = 不限制（保持旧行为）；非空时，web_fetch / MCP HTTP / 自定义 HTTP
 * 工具只能访问列表内的域名。匹配规则：精确域名，或其子域名。
 */

import { currentToolSession } from './toolPermissions.js'
import { assertPublicUrl, ToolError } from './urlGuard.js'

let allowlist: string[] = []

/** C-9：预设 permissions.network → 会话维度的网络策略（取「全局 ∩ 会话」）。 */
export type SessionNetworkPolicy = string | string[]
const sessionPolicies = new Map<string, SessionNetworkPolicy>()

export function setSessionNetworkPolicy(sessionId: string, policy: SessionNetworkPolicy): void {
  if (sessionId.length === 0) return
  sessionPolicies.set(sessionId, Array.isArray(policy) ? [...policy] : policy)
}

export function clearSessionNetworkPolicy(sessionId: string): void {
  sessionPolicies.delete(sessionId)
}

export function getSessionNetworkPolicy(sessionId: string): SessionNetworkPolicy | undefined {
  const found = sessionPolicies.get(sessionId)
  return Array.isArray(found) ? [...found] : found
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || h.startsWith('127.')
}

function matchesDomains(host: string, domains: readonly string[]): boolean {
  const normalized = domains.map(normalize).filter((d) => d.length > 0)
  if (normalized.length === 0) return false
  return normalized.some((domain) => host === domain || host.endsWith('.' + domain))
}

function normalize(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
}

export function setNetworkAllowlist(domains: readonly string[]): string[] {
  allowlist = [...new Set(domains.map(normalize).filter((domain) => domain.length > 0))]
  return [...allowlist]
}

export function getNetworkAllowlist(): string[] {
  return [...allowlist]
}

export function isHostAllowed(hostname: string, sessionId?: string): boolean {
  const host = normalize(hostname)
  if (host.length === 0) return false
  if (allowlist.length > 0 && !matchesDomains(host, allowlist)) return false
  const sid = sessionId ?? currentToolSession()
  const policy = sid === undefined ? undefined : sessionPolicies.get(sid)
  if (policy === undefined) return true
  const entries = Array.isArray(policy) ? policy : [policy]
  const lower = entries.map((item) => item.trim().toLowerCase()).filter((item) => item.length > 0)
  if (lower.length === 0) return true
  if (lower.includes('none') || lower.includes('block') || lower.includes('offline')) return false
  if (lower.includes('all') || lower.includes('*')) return true
  const loopbackOnly = lower.includes('loopback')
  if (loopbackOnly && !isLoopbackHost(host)) return false
  const domains = entries.filter((entry) => {
    const value = entry.trim().toLowerCase()
    return value !== 'loopback' && value !== 'all' && value !== '*' && value.length > 0
  })
  if (domains.length === 0) return true
  return matchesDomains(host, domains)
}

/**
 * T-11：工具出网统一出口（allowlist + SSRF 私网守卫）。
 *
 * - URL 解析失败 / 非 http(s) 协议 → `NETWORK_BLOCKED`；
 * - `isHostAllowed` 不过（含全局 / 会话 allowlist）→ `NETWORK_NOT_ALLOWED`；
 * - 默认再过 `assertPublicUrl` 拒绝内网 / 回环 / 云元数据地址；
 *   `opts.allowPrivate === true` 或 `WEXORA_TOOL_ALLOW_PRIVATE_HOSTS=1` 时允许内网
 *   （仍受 `isHostAllowed` 约束）。显式传 `allowPrivate: false` 可覆盖环境变量。
 */
export async function assertToolNetworkTarget(
  rawUrl: string | URL,
  opts?: { allowPrivate?: boolean; allowLoopback?: boolean; sessionId?: string },
): Promise<URL> {
  let u: URL
  try {
    u = new URL(String(rawUrl))
  } catch {
    throw new ToolError('NETWORK_BLOCKED', `无效的工具请求 URL：${String(rawUrl)}`, { url: String(rawUrl) })
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ToolError('NETWORK_BLOCKED', `工具请求只允许 http/https 协议：${u.protocol}`, { url: u.toString() })
  }
  if (!isHostAllowed(u.hostname, opts?.sessionId)) {
    throw new ToolError('NETWORK_NOT_ALLOWED', `域名不在 allowlist 内：${u.hostname}`, { host: u.hostname })
  }
  const allowPrivate = opts?.allowPrivate ?? process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS === '1'
  if (!allowPrivate) {
    // allowLoopback（IM 本地桥接 webhook 用）：仅豁免回环地址的私网拦截，云元数据 / 内网网段仍拒绝，且仍受 isHostAllowed 约束。
    const loopbackOk = opts?.allowLoopback === true && isLoopbackHost(u.hostname)
    if (!loopbackOk) await assertPublicUrl(u)
  } else if (u.hostname.length === 0) {
    throw new ToolError('NETWORK_BLOCKED', `主机名为空：${u.toString()}`, { url: u.toString() })
  }
  return u
}

/** T-11：`ssh_tunnel` 等非 URL 主机的策略校验（allowlist + 参数注入防护）。 */
export function assertToolNetworkHost(host: string, sessionId?: string): void {
  const value = host.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/.test(value)) {
    throw new ToolError('NETWORK_BLOCKED', `非法的 SSH 主机名：${host}`, { host })
  }
  if (!isHostAllowed(value, sessionId)) {
    throw new ToolError('NETWORK_NOT_ALLOWED', `SSH 目标不在 allowlist 内：${value}`, { host: value })
  }
}

/** 序列化（methods/tools.ts 落盘用）。 */
export function serializeNetworkPolicy(): string {
  return JSON.stringify({ allowlist }, null, 2)
}

/** 从持久化 JSON 恢复；坏 JSON 按空列表。 */
export function restoreNetworkPolicy(raw: string): void {
  try {
    const parsed = JSON.parse(raw) as { allowlist?: unknown }
    allowlist = Array.isArray(parsed.allowlist)
      ? [...new Set(parsed.allowlist.filter((item): item is string => typeof item === 'string').map(normalize))]
      : []
  } catch {
    allowlist = []
  }
}
