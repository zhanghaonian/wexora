/**
 * 浏览器自动化（P7-09，最小版）。
 *
 * 目前只支持「用系统默认浏览器打开 URL」；真正的点击/填表需要 Playwright，
 * 不在零依赖范围内。
 *
 * URL 规则与前端地址栏一致：显式 `http://` 保持 http（绝不静默升级 https），
 * 只有裸域名才补协议；本机 / 内网主机补 http，其余补 https。
 */
import { spawn } from 'node:child_process'

/** 本机 / 内网主机：默认 http。 */
function isLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase()
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true
  if (host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (!host.includes('.') && !host.includes(':')) return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true
  const m = host.match(/^172\.(\d+)\./)
  return m !== null && Number(m[1]) >= 16 && Number(m[1]) <= 31
}

/**
 * 归一化要交给系统浏览器的 URL。
 *
 * 返回空串表示不是 http(s)（`javascript:` / `file:` 等一律拒绝）。
 */
export function normalizeBrowserUrl(raw: string): string {
  const value = String(raw ?? '').trim()
  if (value.length === 0) return ''
  // 协议相对地址：`//example.com/x` → `https://example.com/x`。
  if (value.startsWith('//')) return `https:${value}`
  if (/^https?:\/\//i.test(value)) {
    const scheme = value.slice(0, value.indexOf(':')).toLowerCase()
    return `${scheme}${value.slice(value.indexOf(':'))}`
  }
  // 裸主机（含 `host:port`）：冒号后是数字端口，不是协议。
  const schemeMatch = value.match(/^[a-z][a-z0-9+.-]*:/i)
  if (schemeMatch !== null && !/^\d/.test(value.slice(schemeMatch[0].length))) return ''
  const authority = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0] ?? ''
  const host = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':', 1)[0] ?? ''
  const scheme = isLocalHost(hostname) ? 'http' : 'https'
  return `${scheme}://${value}`
}

export function openBrowser(url: string): { ok: boolean; url?: string; error?: string } {
  const target = normalizeBrowserUrl(url)
  if (target.length === 0) {
    return { ok: false, error: 'url must start with http:// or https://' }
  }
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [target], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref()
    }
    return { ok: true, url: target }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}
