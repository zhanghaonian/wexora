/**
 * 地址栏 URL 归一化（纯函数，便于单测 / 复用）。
 *
 * 规则（与 Chromium 地址栏一致）：
 *   - 用户显式写了 `http://` 就**永远**保持 http，绝不静默升级成 https；
 *   - 只有「裸域名」（`example.com`）才默认补 https；
 *   - 本机 / 内网主机（localhost、127.0.0.1、192.168.*、`.local`、单段主机名）
 *     默认补 http —— 这类地址几乎都是本地开发服务，补 https 只会得到证书错误；
 *   - 只允许 http(s) / file / about；`javascript:`、`data:` 等一律拒绝（返回空串），
 *     避免把可执行协议塞进 iframe。
 */

/** 形如 `host:port` 的裸主机（不是 URL scheme）：localhost:8899、example.com:8080。 */
const HOST_PORT_RE = /^[a-z0-9][a-z0-9.-]*(?::\d+)?(?:[/?#]|$)/i

/** 真正的 scheme：`http:`、`about:`、`javascript:` …（要求后面不是数字端口）。 */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

/** 本机 / 内网主机：默认走 http。 */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (host.length === 0) return false
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true
  if (host.endsWith('.localhost') || host.endsWith('.local')) return true
  // 单段主机名（无点）通常是内网机器名，如 `devbox`。
  if (!host.includes('.') && !host.includes(':')) return true
  if (/^127\./.test(host)) return true
  if (/^10\./.test(host)) return true
  if (/^192\.168\./.test(host)) return true
  const m = host.match(/^172\.(\d+)\./)
  if (m !== null) {
    const second = Number(m[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

/** 从 `host[:port][/path]` 里取出主机名部分。 */
function hostnameOf(value: string): string {
  const withoutScheme = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? ''
  const at = authority.lastIndexOf('@')
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']')
    return end > 0 ? hostPort.slice(0, end + 1) : hostPort
  }
  return hostPort.split(':', 1)[0] ?? ''
}

/**
 * 归一化地址栏输入。
 *
 * 返回空串表示无法识别 / 不允许的协议。
 */
export function normalizeUrl(raw: string): string {
  const value = raw.trim()
  if (value.length === 0) return ''

  // 协议相对地址：`//example.com/x` → `https://example.com/x`。
  if (value.startsWith('//')) return `https:${value}`

  // 显式 scheme：只保留 http(s) / file / about，其余（javascript:、data: …）拒绝。
  // 注意 `localhost:8899` 也会匹配 SCHEME_RE（scheme = "localhost"），要靠
  // 「冒号后是不是端口数字」区分：是数字就当裸主机，不是才当协议。
  if (/^https?:\/\//i.test(value)) {
    // 保留用户显式选择的 scheme，只把 scheme 本身小写。
    const scheme = value.slice(0, value.indexOf(':')).toLowerCase()
    return `${scheme}${value.slice(value.indexOf(':'))}`
  }
  if (/^file:\/\//i.test(value)) return value
  if (/^about:/i.test(value)) return value
  const schemeMatch = value.match(SCHEME_RE)
  if (schemeMatch !== null) {
    const rest = value.slice(schemeMatch[0].length)
    if (!/^\d/.test(rest)) return ''
  }

  // 裸主机（可能带端口 / 路径）：本机默认 http，其余默认 https。
  if (HOST_PORT_RE.test(value)) {
    const scheme = isLocalHost(hostnameOf(value)) ? 'http' : 'https'
    return `${scheme}://${value}`
  }

  // 其它（如 `example` 这种单段词）也按裸主机处理。
  return `https://${value}`
}
