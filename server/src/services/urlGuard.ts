/**
 * URL 安全守卫（SSRF 拦截）。
 *
 * 为什么单独一个文件：`tools/registry.ts` 的 `fetch_url` / `fetch_rendered`
 * 与 `services/browserFetch.ts` 的 `browser.inspect` / `browser.fetch` 必须
 * 共用**同一套**判定。两边各写一份，只要有一份漏了私网判断，就是一条
 * 「工具抓不了内网、内置浏览器却能抓」的绕过路径。
 *
 * 判定项（与搬出前的 `registry.ts` 完全一致，未增删）：
 *   1. 协议必须是 http/https；
 *   2. 字面量 host 是 localhost / 私网 / 环回 / 链路本地（含云元数据
 *      `169.254.169.254`）；
 *   3. DNS 解析出的**全部**地址都要过同一套私网判定，挡「公网域名解析到内网」。
 *
 * 已知局限（搬出时保持原样，未修）：
 *   - 守卫解析 DNS 与随后真正发请求时的解析是两次独立查询（TOCTOU）：恶意 DNS
 *     可以在校验时返回公网地址、请求时返回内网地址；
 *   - `isPrivateIp` 的正则只认点分十进制的 `::ffff:127.0.0.1`，而 WHATWG URL
 *     会把 `http://[::ffff:127.0.0.1]/` 归一化成 `[::ffff:7f00:1]`，所以**字面量**
 *     这一关拦不住这种写法；实际能拦住是靠第 3 项 DNS 查询（Node 会把
 *     `::ffff:7f00:1` 解回 `::ffff:127.0.0.1`）。若哪天去掉 DNS 查询，这条就会漏。
 */
import { lookup } from 'node:dns/promises'

/**
 * 工具级错误：带可识别 code 与 details。
 *
 * 从 `tools/registry.ts` 搬来：守卫必须抛同一个类，`registry.ts` 才能继续用
 * `error instanceof ToolError` 把 `NETWORK_BLOCKED` 转成结构化工具结果；
 * 放回 registry.ts 则会形成 urlGuard ↔ registry 循环依赖。
 */
export class ToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ToolError'
  }
}

/** 是否为 http/https 字面量（只看前缀，不做协议归一化）。 */
export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

/** 是否为回环 / 内网 / 云元数据地址（SSRF 拦截）。 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  return isPrivateIp(h)
}

/** IP 字面量是否落在内网 / 保留段（含 IPv4-mapped IPv6）。 */
export function isPrivateIp(ip: string): boolean {
  const value = ip.toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (value.length === 0) return true
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value)
  if (mapped !== null) return isPrivateIp(mapped[1]!)
  if (value === '::1' || value === '::' || value === '0:0:0:0:0:0:0:1') return true
  if (/^f[cd][0-9a-f]{2}:/.test(value)) return true // fc00::/7 唯一本地
  if (value.startsWith('fe80')) return true // 链路本地
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(value)) return true // CGNAT
  if (/^169\.254\./.test(value)) return true // 链路本地 / 云元数据
  if (/^127\./.test(value)) return true
  if (/^10\./.test(value)) return true
  if (/^192\.168\./.test(value)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(value)) return true
  if (/^0\./.test(value)) return true
  return false
}

/**
 * 抓之前校验目标 URL：协议、字面量内网地址、以及 DNS 解析出的全部地址。
 * 只查字面量会被 `http://2130706433/`、`http://0x7f000001/`、
 * `http://[::ffff:127.0.0.1]/` 这类写法绕过；只查 URL 则会漏掉「公网域名
 * 解析到内网」的 rebinding。
 */
export async function assertPublicUrl(parsed: URL): Promise<void> {
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolError('INVALID_ARGUMENTS', `只支持 http/https：${parsed.toString()}`)
  }
  if (allowPrivateHosts()) return
  if (isPrivateHost(parsed.hostname)) {
    throw new ToolError('NETWORK_BLOCKED', `拒绝访问内网 / 回环地址：${parsed.hostname}`, { host: parsed.hostname })
  }
  try {
    const entries = await lookup(parsed.hostname, { all: true })
    for (const entry of entries) {
      if (isPrivateIp(entry.address)) {
        throw new ToolError('NETWORK_BLOCKED', `拒绝访问内网 / 回环地址：${parsed.hostname}（${entry.address}）`, {
          host: parsed.hostname,
          address: entry.address,
        })
      }
    }
  } catch (error) {
    if (error instanceof ToolError) throw error
    /* DNS 解析失败：交给 fetch 去报错，不在这里误杀 */
  }
}

export function allowPrivateHosts(): boolean {
  return process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS === '1'
}