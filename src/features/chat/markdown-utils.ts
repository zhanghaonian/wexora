/**
 * Markdown 预处理与 fence 切分纯函数（P2-1 / P2-2 / P2-5）。
 *
 * 设计要点：
 *   - 只切 ```` ``` ````（或更多反引号）围栏代码块，非围栏段落原样交给官方 `MarkdownText`
 *     渲染（保留 KaTeX 数学、CJK 加粗扩展、列表与流式增量缓存）；
 *   - 私网 / localhost 图片在交给官方渲染器**之前**改写成特殊 `wx-blocked-image` 围栏，
 *     因此不会生成会自动发起请求的 `<img>`，杜绝提示词注入内网探测；
 *   - 相对路径链接改写成虚拟 https origin，官方正常渲染成 `<a>`，点击时由 React
 *     `onClickCapture` 拦截并交给 `openFile` 在右栏打开，绝不发起真实网络请求。
 */

export const WORKSPACE_LINK_ORIGIN = 'https://wexora-workspace.invalid'
export const WORKSPACE_LINK_PREFIX = `${WORKSPACE_LINK_ORIGIN}/__file__/`

export type MarkdownSegment =
  | { type: 'markdown'; text: string }
  | { type: 'code'; info: string; code: string }

const FENCE_RE = /^(`{3,})([^\n`]*)\r?\n([\s\S]*?)\r?\n^\1[ \t]*$/gm

export function splitMarkdownFences(text: string): MarkdownSegment[] {
  const out: MarkdownSegment[] = []
  let last = 0
  for (const match of text.matchAll(FENCE_RE)) {
    const start = match.index ?? 0
    const before = text.slice(last, start)
    if (before.trim().length > 0) out.push({ type: 'markdown', text: before })
    out.push({ type: 'code', info: (match[2] ?? '').trim(), code: match[3] ?? '' })
    last = start + match[0].length
  }
  const tail = text.slice(last)
  if (tail.trim().length > 0) out.push({ type: 'markdown', text: tail })
  return out
}

export interface ParsedCodeInfo {
  lang: string
  highlightLines: number[]
}

/** 解析 fence info：`ts {1,3-5}`、`python:main.py` 等。 */
export function parseCodeInfo(info: string): ParsedCodeInfo {
  const raw = (info ?? '').trim()
  if (raw.length === 0) return { lang: '', highlightLines: [] }
  const firstToken = raw.split(/\s+/)[0] ?? ''
  const lang = firstToken.replace(/:.*$/, '').toLowerCase()
  const brace = /\{([\d,\s-]+)\}/.exec(raw)
  const highlightLines: number[] = []
  if (brace !== null) {
    for (const part of brace[1]!.split(',')) {
      const piece = part.trim()
      if (piece.length === 0) continue
      const range = /^(\d+)\s*-\s*(\d+)$/.exec(piece)
      if (range !== null) {
        const from = Number(range[1])
        const to = Number(range[2])
        const lo = Math.min(from, to)
        const hi = Math.min(Math.max(from, to), 20_000)
        for (let n = lo; n <= hi && n <= 20_000; n += 1) highlightLines.push(n)
      } else if (/^\d+$/.test(piece)) {
        const n = Number(piece)
        if (n >= 1 && n <= 20_000) highlightLines.push(n)
      }
    }
  }
  return { lang, highlightLines: [...new Set(highlightLines)].sort((a, b) => a - b) }
}

/** 把 IPv4 十进制整数 / 0x 十六进制 / 点分字符串解析成 4 段八位数组，失败返回 null。 */
function parseIpv4(host: string): [number, number, number, number] | null {
  if (/^\d+$/.test(host) && host.length <= 10) {
    const n = Number(host)
    if (n >= 0 && n <= 0xffffffff) {
      return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
    }
    return null
  }
  if (/^0x[0-9a-f]+$/i.test(host)) {
    const n = Number(host)
    if (n >= 0 && n <= 0xffffffff) {
      return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
    }
    return null
  }
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return nums as [number, number, number, number]
}

export function isPrivateOrLocalHost(hostnameRaw: string): boolean {
  const host = hostnameRaw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true
  }
  const ipv4 = parseIpv4(host)
  if (ipv4 === null) return false
  const [a, b] = ipv4
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

export function isPrivateOrLocalImageUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return isPrivateOrLocalHost(u.hostname)
  } catch {
    return false
  }
}

function rewriteSegmentOutsideFence(segment: string): string {
  // 私网 / localhost 图片改写成围栏卡，避免官方直接渲染 <img> 触发内网请求。
  const withBlockedImages = segment.replace(
    /!\[([^\]]*)\]\(\s*(https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\s*\)/gi,
    (full, _alt: string, url: string) => {
      if (!isPrivateOrLocalImageUrl(url)) return full
      return `\n\n\`\`\`wx-blocked-image\n${url}\n\`\`\`\n\n`
    },
  )

  // 相对文件链接（非图片、无 scheme、非 # 锚点）包装成虚拟 https URL。
  return withBlockedImages.replace(
    /(?<!!)\[([^\]\n]+)\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g,
    (full, label: string, anglePath: string | undefined, barePath: string | undefined) => {
      const target = (anglePath ?? barePath ?? '').trim()
      if (target.length === 0 || target.startsWith('#')) return full
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return full
      if (target.includes('://')) return full
      const encoded = encodeURIComponent(target.replace(/\\/g, '/'))
      return `[${label}](${WORKSPACE_LINK_PREFIX}${encoded})`
    },
  )
}

/** 按围栏行状态机切分文本块：只对非围栏文本应用链接/图片改写。 */
export function rewriteMarkdownSafety(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  let buffer: string[] = []
  let fenceChars: string | null = null

  const flushBuffer = (): void => {
    if (buffer.length > 0) {
      out.push(rewriteSegmentOutsideFence(buffer.join('\n')))
      buffer = []
    }
  }

  for (const line of lines) {
    const fenceMatch = /^(`{3,})[ \t]*([^`]*)$/.exec(line)
    if (fenceMatch !== null) {
      const marks = fenceMatch[1]!
      if (fenceChars === null) {
        flushBuffer()
        fenceChars = marks
        out.push(line)
        continue
      }
      if (marks.length >= fenceChars.length && (fenceMatch[2] ?? '').trim().length === 0) {
        out.push(line)
        fenceChars = null
        continue
      }
    }
    if (fenceChars !== null) out.push(line)
    else buffer.push(line)
  }
  flushBuffer()
  return out.join('\n')
}

export function extractWorkspaceLinkTarget(href: string): string | null {
  if (!href.startsWith(WORKSPACE_LINK_PREFIX)) return null
  try {
    return decodeURIComponent(href.slice(WORKSPACE_LINK_PREFIX.length))
  } catch {
    return null
  }
}
