/**
 * 网络域名 allowlist（P3-09）。
 *
 * 空列表 = 不限制（保持旧行为）；非空时，web_fetch / MCP HTTP / 自定义 HTTP
 * 工具只能访问列表内的域名。匹配规则：精确域名，或其子域名。
 */

let allowlist: string[] = []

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

export function isHostAllowed(hostname: string): boolean {
  if (allowlist.length === 0) return true
  const host = normalize(hostname)
  if (host.length === 0) return false
  return allowlist.some((domain) => host === domain || host.endsWith(`.${domain}`))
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
