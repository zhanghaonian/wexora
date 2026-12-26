/**
 * 对话内嵌富媒体卡纯逻辑（与 DOM / React 解耦，可直接在 Vitest node 环境单测）：
 *   - `sanitizeSvgMarkup`：优先 DOMParser 遍历清洗（剥 script/iframe/object/embed/foreignObject、
 *     所有 on* 事件属性、非 # 的 href/xlink:href、含 url() 外链或 expression 的 style），
 *     node 环境回退正则清洗；保留内部 `#id` 引用（clipPath / gradient / marker / <use>）。
 *   - `buildSandboxedHtmlDoc`：生成用于 `sandbox="allow-scripts"` iframe `srcDoc` 的完整 HTML，
 *     注入严格 CSP（默认禁一切外网请求、禁子 iframe / 表单 / worker / object / base-uri）与 viewport，
 *     剥除作者自带的宽松 CSP `<meta>` 和 `<base>` 防绕过。
 *   - `parseEChartsOption`：**绝不执行任何 JS 代码**（无 eval / Function）的 ECharts 配置解析：
 *     支持标准 JSON、无引号键、单引号/模板字符串、行/块注释、尾逗号、十六进制数；
 *     遇到函数回调（`function(){}` / `() => ...`）安全跳过并计入 `warnings` 提示用户。
 */

export const SANDBOX_IFRAME_ATTR = 'allow-scripts'

const CSP_BASE_DIRECTIVES = [
  'default-src \'none\'',
  'style-src \'unsafe-inline\'',
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  'frame-src \'none\'',
  'child-src \'none\'',
  'worker-src \'none\'',
  'form-action \'none\'',
  'base-uri \'none\'',
  'object-src \'none\'',
]

export function buildSandboxCsp(allowNetwork: boolean): string {
  if (allowNetwork) {
    return [
      'default-src \'none\'',
      'script-src \'unsafe-inline\' https:',
      'style-src \'unsafe-inline\' https:',
      'img-src data: blob: https:',
      'font-src data: https:',
      'media-src data: blob: https:',
      'connect-src https:',
      'frame-src \'none\'',
      'child-src \'none\'',
      'worker-src \'none\'',
      'form-action \'none\'',
      'base-uri \'none\'',
      'object-src \'none\'',
    ].join('; ')
  }
  return [
    'default-src \'none\'',
    'script-src \'unsafe-inline\'',
    ...CSP_BASE_DIRECTIVES.slice(1),
    'connect-src \'none\'',
  ].join('; ')
}

export function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (match === null) return undefined
  const text = match[1]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  if (text.length === 0) return undefined
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

export function buildSandboxedHtmlDoc(rawHtml: string, opts: { allowNetwork?: boolean } = {}): string {
  const csp = buildSandboxCsp(opts.allowNetwork === true)
  const metaCsp = `<meta http-equiv="Content-Security-Policy" content="${csp.replace(/"/g, '&quot;')}">`
  const metaViewport = '<meta name="viewport" content="width=device-width, initial-scale=1">'
  // 剥除作者自带 CSP meta 与 <base>（CSP 已含 base-uri 'none'，双保险）。
  let cleaned = rawHtml
    .replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi, '')
    .replace(/<meta\b[^>]*content\s*=\s*["'][^"']*content-security-policy[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')

  if (/<head\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<head\b[^>]*>/i, (m) => `${m}${metaCsp}${/<meta\b[^>]*name=["']viewport["']/i.test(cleaned) ? '' : metaViewport}`)
  }
  if (/<html\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${metaCsp}${metaViewport}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${metaCsp}${metaViewport}</head><body>${cleaned}</body></html>`
}

// ------------------------------------------------------------------ SVG 消毒

const DROP_SVG_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'foreignobject', 'frame', 'frameset'])
const SAFE_STYLE_URL = /^url\(\s*['"]?#/

function safeSvgStyleValue(value: string): string {
  const lower = value.toLowerCase()
  if (lower.includes('expression') || lower.includes('@import') || lower.includes('javascript:')) return ''
  const urlMatches = value.match(/url\([^)]*\)/gi) ?? []
  if (urlMatches.some((u) => !SAFE_STYLE_URL.test(u.trim()))) return ''
  return value
}

export function sanitizeSvgMarkup(svg: string): string {
  const trimmed = svg.trim()
  if (trimmed.length === 0) return ''

  const DOMParserCtor = (globalThis as { DOMParser?: new () => { parseFromString: (s: string, t: string) => Document } }).DOMParser
  if (DOMParserCtor !== undefined) {
    try {
      const doc = new DOMParserCtor().parseFromString(trimmed, 'image/svg+xml')
      const root = doc.documentElement
      if (root === null || root.tagName.toLowerCase() !== 'svg' || doc.querySelector('parsererror') !== null) {
        return regexSanitizeSvg(trimmed)
      }
      const all = Array.from(root.querySelectorAll('*'))
      for (const el of all) {
        const tag = el.tagName.toLowerCase()
        if (DROP_SVG_TAGS.has(tag)) {
          el.parentNode?.removeChild(el)
          continue
        }
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase()
          const value = attr.value.trim()
          if (name.startsWith('on') || name === 'srcdoc') {
            el.removeAttribute(attr.name)
          } else if (name === 'href' || name === 'xlink:href') {
            if (!value.startsWith('#')) el.removeAttribute(attr.name)
          } else if (name === 'style') {
            const safe = safeSvgStyleValue(value)
            if (safe.length === 0) el.removeAttribute(attr.name)
            else if (safe !== value) el.setAttribute(attr.name, safe)
          }
        }
      }
      // 根节点自身属性也过一遍。
      for (const attr of Array.from(root.attributes)) {
        const name = attr.name.toLowerCase()
        const value = attr.value.trim()
        if (name.startsWith('on') || name === 'srcdoc') root.removeAttribute(attr.name)
        else if ((name === 'href' || name === 'xlink:href') && !value.startsWith('#')) root.removeAttribute(attr.name)
      }
      let out = root.outerHTML
      if (!/^<svg\b[^>]*\bxmlns=/.test(out)) out = out.replace(/^<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"')
      return out
    } catch {
      return regexSanitizeSvg(trimmed)
    }
  }
  return regexSanitizeSvg(trimmed)
}

function regexSanitizeSvg(svg: string): string {
  let out = svg
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
  for (const tag of ['script', 'iframe', 'object', 'embed', 'foreignObject']) {
    const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi')
    out = out.replace(paired, '')
  }
  out = out
    .replace(/<\/?(?:script|iframe|object|embed|foreignObject)\b[^>]*>/gi, '')
    // 去 on* 事件属性（双引号 / 单引号 / 无引号三种形式）。
    .replace(/\son[a-z0-9_-]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z0-9_-]+\s*=\s*'[^']*'/gi, '')
    .replace(/\son[a-z0-9_-]+\s*=\s*[^\s"'=<>`]+/gi, '')
    .replace(/\ssrcdoc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  // href / xlink:href 只保留内部 # 引用。
  out = out.replace(/\s(xlink:)?href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (full, _ns, _raw, dq, sq, uq) => {
    const val = String(dq ?? sq ?? uq ?? '').trim()
    return val.startsWith('#') ? full : ''
  })
  // style 属性剥除含外链 url() / expression / @import 的值。
  out = out.replace(/\sstyle\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (full, _raw, dq, sq, uq) => {
    const val = String(dq ?? sq ?? uq ?? '')
    const safe = safeSvgStyleValue(val)
    return safe.length > 0 ? full : ''
  })
  if (!/^<svg\b/i.test(out.trim())) return ''
  if (!/\bxmlns\s*=/.test(out.slice(0, 200))) out = out.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  return out
}

// ------------------------------------------------------------------ ECharts 安全解析

const OMIT_FN_SENTINEL = '__wx_echarts_omitted_function__'

export interface ParsedEChartsOption {
  option: Record<string, unknown>
  warnings: string[]
}

/**
 * 不执行任何 JS 代码的 ECharts option 解析器。
 * 支持：标准 JSON + JS 对象字面量风格（无引号 key、单引号字符串、反引号纯文本、
 * // 与 块注释、尾逗号、undefined/NaN/Infinity 置 null）；函数值跳过并给出提示。
 */
export function parseEChartsOption(input: string): ParsedEChartsOption {
  const source = input.trim().replace(/^(?:const|let|var)\s+option\s*=\s*/, '').replace(/;\s*$/, '').trim()
  if (source.length === 0) throw new Error('ECharts 配置为空')

  try {
    const direct = JSON.parse(source) as unknown
    if (direct !== null && typeof direct === 'object' && !Array.isArray(direct)) {
      return { option: stripSentinel(direct as Record<string, unknown>, 0).obj, warnings: [] }
    }
  } catch {
    /* 走安全字面量扫描器 */
  }

  const cur = new CursorState(source)
  cur.skipSpace()
  if (cur.text[cur.pos] !== '{') throw new Error('ECharts 配置必须以 { 开始（对象字面量）')
  cur.parseObject()
  cur.skipSpace()
  if (cur.pos < cur.len && cur.text[cur.pos] !== ';') throw new Error(`配置结尾有多余内容（位置 ${cur.pos}）`)

  let parsed: unknown
  try {
    parsed = JSON.parse(cur.out)
  } catch (err) {
    throw new Error(`ECharts 配置解析失败：${err instanceof Error ? err.message.slice(0, 120) : '语法错误'}（支持 JSON 或对象字面量）`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ECharts 配置必须是对象（例如 { xAxis: ..., series: [...] }）')
  }
  const cleaned = stripSentinel(parsed as Record<string, unknown>, 0)
  const warnings: string[] = []
  const omittedTotal = Math.max(cleaned.removed, cur.omittedFns)
  if (omittedTotal > 0) {
    warnings.push(`已省略 ${omittedTotal} 个函数回调（安全策略不执行 JS 函数），其余配置已渲染；提示文字可改用字符串模板如 '{b}: {c}'`)
  }
  return { option: cleaned.obj, warnings }
}

class CursorState {
  out = ''
  pos = 0
  len: number
  omittedFns = 0
  constructor(public text: string) {
    this.len = text.length
  }
  peekNonSpace(): { ch: string; pos: number } {
    let p = this.pos
    while (p < this.len) {
      const c = this.text[p]!
      if (/\s/.test(c)) {
        p += 1
        continue
      }
      if (c === '/' && this.text[p + 1] === '/') {
        while (p < this.len && this.text[p] !== '\n') p += 1
        continue
      }
      if (c === '/' && this.text[p + 1] === '*') {
        p += 2
        while (p < this.len && !(this.text[p] === '*' && this.text[p + 1] === '/')) p += 1
        p += 2
        continue
      }
      return { ch: c, pos: p }
    }
    return { ch: '', pos: p }
  }
  skipSpace(): void {
    const p = this.peekNonSpace().pos
    this.pos = p
  }
  write(text: string): void {
    this.out += text
  }
  expect(c: string): void {
    this.skipSpace()
    if (this.text[this.pos] !== c) throw new Error(`期望字符 '${c}'，位置 ${this.pos}`)
    this.pos += 1
    this.write(c)
  }

  parseValue(): void {
    this.skipSpace()
    const c = this.text[this.pos]
    if (c === '{') return this.parseObject()
    if (c === '[') return this.parseArray()
    if (c === '"' || c === "'" || c === '`') return this.parseString()
    if (c === '-' || c === '+' || c === '.' || (c !== undefined && c >= '0' && c <= '9')) return this.parseNumberOrSpecial()
    if (c !== undefined && /[A-Za-z_$]/.test(c)) {
      const word = this.readIdent()
      if (word === 'true' || word === 'false' || word === 'null') {
        this.write(word)
        return
      }
      if (word === 'undefined' || word === 'NaN' || word === 'Infinity') {
        this.skipSpace()
        this.write('null')
        return
      }
      if (word === 'function') {
        this.skipFunctionRemainder()
        this.omittedFns += 1
        this.write(JSON.stringify(OMIT_FN_SENTINEL))
        return
      }
      // 其它标识符值（如变量引用）不执行：尝试安全标识符解析失败给明确报错。
      throw new Error(`配置值包含变量或函数标识符「${word}」（仅支持纯数据字面量）`)
    }
    if (this.text.startsWith('...', this.pos)) throw new Error('不支持展开运算符 ...，请直接写全字段')
    throw new Error(`无法识别的值字符「${c ?? ''}」`)
  }

  parseKey(): void {
    this.skipSpace()
    const c = this.text[this.pos]
    if (c === '"' || c === "'" || c === '`') {
      const decoded = this.readStringLiteral()
      this.write(JSON.stringify(decoded))
      return
    }
    if (c !== undefined && /[A-Za-z_$]/.test(c)) {
      const ident = this.readIdent()
      this.write(JSON.stringify(ident))
      return
    }
    if (c !== undefined && c >= '0' && c <= '9') {
      const num = this.readRawNumber()
      this.write(JSON.stringify(num))
      return
    }
    throw new Error(`非法的对象键字符「${c ?? ''}」（位置 ${this.pos}）`)
  }

  parseObject(): void {
    this.pos += 1 // {
    this.write('{')
    this.skipSpace()
    if (this.text[this.pos] === '}') {
      this.pos += 1
      this.write('}')
      return
    }
    for (;;) {
      this.skipSpace()
      if (this.text[this.pos] === '}') {
        // 允许空对象/尾逗号收尾（逗号在上一轮已决定跳过）
        this.pos += 1
        this.write('}')
        return
      }
      // 检测键后是否箭头函数等异常情况由 parseValue 处理
      this.parseKey()
      this.skipSpace()
      if (this.text[this.pos] !== ':') throw new Error(`键后缺少冒号（位置 ${this.pos}）`)
      this.pos += 1
      this.write(':')
      this.skipSpace()
      // 值位置遇箭头函数：(() => ...) / p => ...
      if (this.startsArrowFunction()) {
        this.skipArrowRemainder()
        this.omittedFns += 1
        this.write(JSON.stringify(OMIT_FN_SENTINEL))
      } else if (this.text[this.pos] === 'f' && this.text.slice(this.pos, this.pos + 8) === 'function') {
        this.pos += 8
        this.skipFunctionRemainder()
        this.omittedFns += 1
        this.write(JSON.stringify(OMIT_FN_SENTINEL))
      } else {
        this.parseValue()
      }
      this.skipSpace()
      if (this.text[this.pos] === ',') {
        this.pos += 1
        this.skipSpace()
        if (this.text[this.pos] === '}') {
          this.pos += 1
          this.write('}')
          return
        }
        this.write(',')
        continue
      }
      if (this.text[this.pos] === '}') {
        this.pos += 1
        this.write('}')
        return
      }
      throw new Error(`对象项之间缺少逗号（位置 ${this.pos}）`)
    }
  }

  parseArray(): void {
    this.pos += 1 // [
    this.write('[')
    for (;;) {
      this.skipSpace()
      if (this.text[this.pos] === ']') {
        this.pos += 1
        this.write(']')
        return
      }
      if (this.startsArrowFunction()) {
        this.skipArrowRemainder()
        this.omittedFns += 1
        this.write(JSON.stringify(OMIT_FN_SENTINEL))
      } else if (this.text[this.pos] === 'f' && this.text.slice(this.pos, this.pos + 8) === 'function') {
        this.pos += 8
        this.skipFunctionRemainder()
        this.omittedFns += 1
        this.write(JSON.stringify(OMIT_FN_SENTINEL))
      } else {
        this.parseValue()
      }
      this.skipSpace()
      if (this.text[this.pos] === ',') {
        this.pos += 1
        this.skipSpace()
        if (this.text[this.pos] === ']') {
          this.pos += 1
          this.write(']')
          return
        }
        this.write(',')
        continue
      }
      if (this.text[this.pos] === ']') {
        this.pos += 1
        this.write(']')
        return
      }
      throw new Error(`数组项之间缺少逗号（位置 ${this.pos}）`)
    }
  }

  parseString(): void {
    const decoded = this.readStringLiteral()
    this.write(JSON.stringify(decoded))
  }

  parseNumberOrSpecial(): void {
    const raw = this.readRawNumber()
    this.write(raw)
  }

  readIdent(): string {
    const start = this.pos
    while (this.pos < this.len && /[\w$-]/.test(this.text[this.pos]!)) this.pos += 1
    return this.text.slice(start, this.pos)
  }

  readRawNumber(): string {
    const rest = this.text.slice(this.pos)
    const hex = /^0[xX][0-9a-fA-F]+/.exec(rest)
    if (hex !== null) {
      this.pos += hex[0].length
      return String(parseInt(hex[0], 16))
    }
    const dec = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)
    if (dec === null) {
      const special = /^(?:Infinity|NaN)/.exec(rest)
      if (special !== null) {
        this.pos += special[0].length
        return 'null'
      }
      throw new Error(`非法数字字面量（位置 ${this.pos}）`)
    }
    this.pos += dec[0].length
    const num = Number(dec[0])
    return Number.isFinite(num) ? String(num) : 'null'
  }

  readStringLiteral(): string {
    const quote = this.text[this.pos]!
    this.pos += 1
    let value = ''
    while (this.pos < this.len) {
      const c = this.text[this.pos]!
      if (c === quote) {
        this.pos += 1
        return value
      }
      if (c === '\\') {
        this.pos += 1
        if (this.pos >= this.len) break
        const esc = this.text[this.pos]!
        this.pos += 1
        if (esc === 'n') value += '\n'
        else if (esc === 'r') value += '\r'
        else if (esc === 't') value += '\t'
        else if (esc === 'b') value += '\b'
        else if (esc === 'f') value += '\f'
        else if (esc === 'u') {
          const hex = this.text.slice(this.pos, this.pos + 4)
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            value += String.fromCharCode(parseInt(hex, 16))
            this.pos += 4
          }
        } else if (esc === 'x') {
          const hex = this.text.slice(this.pos, this.pos + 2)
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            value += String.fromCharCode(parseInt(hex, 16))
            this.pos += 2
          }
        } else if (esc === '\n') {
          // 行续接：忽略
        } else {
          value += esc
        }
        continue
      }
      if (quote === '`' && c === '$' && this.text[this.pos + 1] === '{') {
        throw new Error('模板字符串暂不支持 ${...} 插值表达式，请改为纯字符串字面量')
      }
      value += c
      this.pos += 1
    }
    throw new Error('字符串未闭合')
  }

  startsArrowFunction(): boolean {
    const before = this.pos
    const isParen = this.text[this.pos] === '('
    if (!isParen) {
      // 单参数无括号箭头：ident => 或 async ...
      const m = /^[\w$]+\s*=>/.exec(this.text.slice(this.pos))
      if (m !== null) return true
      this.pos = before
      return false
    }
    // 括号匹配到闭合 ')' 后紧跟 '=>'（忽略括号内字符串）
    let depth = 0
    let p = this.pos
    while (p < this.len) {
      const c = this.text[p]!
      if (c === '(') depth += 1
      else if (c === ')') {
        depth -= 1
        if (depth === 0) {
          p += 1
          break
        }
      } else if (c === '"' || c === "'") {
        p += 1
        while (p < this.len && this.text[p] !== c) {
          if (this.text[p] === '\\') p += 1
          p += 1
        }
      }
      p += 1
    }
    while (p < this.len && /\s/.test(this.text[p]!)) p += 1
    return this.text[p] === '=' && this.text[p + 1] === '>'
  }

  /** 跳过 function 参数列表 + 函数体（以及可选箭头 body）。 */
  skipFunctionRemainder(): void {
    this.skipSpace()
    // 可选函数名
    if (/[A-Za-z_$]/.test(this.text[this.pos] ?? '')) this.readIdent()
    this.skipBalanced('(', ')')
    this.skipSpace()
    if (this.text[this.pos] === '{') this.skipBalanced('{', '}')
  }

  skipArrowRemainder(): void {
    this.skipSpace()
    if (this.text[this.pos] === '(') this.skipBalanced('(', ')')
    else this.readIdent()
    this.skipSpace()
    if (this.text.slice(this.pos, this.pos + 2) === '=>') {
      this.pos += 2
      this.skipSpace()
      if (this.text[this.pos] === '{') this.skipBalanced('{', '}')
      else {
        // 表达式体：跳到当前层级逗号或对象/数组闭合符
        this.skipExpressionBody()
      }
    }
  }

  skipBalanced(open: string, close: string): void {
    this.skipSpace()
    if (this.text[this.pos] !== open) throw new Error(`期望 ${open}（位置 ${this.pos}）`)
    let depth = 0
    while (this.pos < this.len) {
      const c = this.text[this.pos]!
      if (c === '"' || c === "'" || c === '`') {
        this.readStringLiteral()
        continue
      }
      if (c === '/' && this.text[this.pos + 1] === '/') {
        while (this.pos < this.len && this.text[this.pos] !== '\n') this.pos += 1
        continue
      }
      if (c === '/' && this.text[this.pos + 1] === '*') {
        this.pos += 2
        while (this.pos < this.len && !(this.text[this.pos] === '*' && this.text[this.pos + 1] === '/')) this.pos += 1
        this.pos += 2
        continue
      }
      if (c === open) depth += 1
      else if (c === close) {
        depth -= 1
        this.pos += 1
        if (depth === 0) return
        continue
      }
      this.pos += 1
    }
    throw new Error('函数括号未闭合')
  }

  skipExpressionBody(): void {
    let paren = 0
    let bracket = 0
    while (this.pos < this.len) {
      const c = this.text[this.pos]!
      if (c === '"' || c === "'") {
        this.readStringLiteral()
        continue
      }
      if (c === '(') paren += 1
      else if (c === ')') {
        if (paren === 0) return
        paren -= 1
      } else if (c === '[') bracket += 1
      else if (c === ']') {
        if (bracket === 0 && paren === 0) return
        bracket -= 1
      } else if ((c === ',' || c === '}' || c === ']') && paren === 0 && bracket === 0) {
        return
      }
      this.pos += 1
    }
  }
}

function stripSentinel(obj: Record<string, unknown>, _depth: number): { obj: Record<string, unknown>; removed: number } {
  let removed = 0
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === OMIT_FN_SENTINEL) {
      removed += 1
      continue
    }
    if (Array.isArray(value)) {
      out[key] = value.filter((v) => v !== OMIT_FN_SENTINEL)
      removed += value.length - (out[key] as unknown[]).length
    } else if (value !== null && typeof value === 'object') {
      const sub = stripSentinel(value as Record<string, unknown>, _depth + 1)
      out[key] = sub.obj
      removed += sub.removed
    } else {
      out[key] = value
    }
  }
  return { obj: out, removed }
}
