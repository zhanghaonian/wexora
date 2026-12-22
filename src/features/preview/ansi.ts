/**
 * 极简 ANSI 转义 → HTML。
 *
 * 终端输出里带颜色 / 光标控制（cmd 的 `dir` 有颜色，PowerShell 有进度条）。
 * 这里只处理**显示相关**的一小部分：SGR 颜色（30-37 / 90-97 / 38;5;n）、
 * 粗体 / 反色、清屏（`ESC[2J`）、回车（`\r` 覆盖行首）。光标移动、滚动区
 * 这些不实现——终端是「只追加」的，够用且不会把 DOM 搞乱。
 */

const SGR_PATTERN = /\x1b\[([0-9;]*)m/g
const CSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/g
const OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

/** 16 色 + 256 色的调色板（对齐常见终端配色）。 */
const BASIC_COLORS = [
  '#0c0c0c', '#c50f1f', '#13a10e', '#c19c00',
  '#0037da', '#881798', '#3a96dd', '#cccccc',
  '#767676', '#e74856', '#16c60c', '#f9f1a5',
  '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2',
]

function color256(index: number): string {
  if (index < 16) return BASIC_COLORS[index] ?? '#cccccc'
  if (index < 232) {
    const n = index - 16
    const r = Math.floor(n / 36)
    const g = Math.floor((n % 36) / 6)
    const b = n % 6
    const level = (value: number): number => (value === 0 ? 0 : 55 + value * 40)
    return `rgb(${level(r)},${level(g)},${level(b)})`
  }
  const gray = 8 + (index - 232) * 10
  return `rgb(${gray},${gray},${gray})`
}

/** 把一段 SGR 参数翻译成 inline style。 */
function sgrToStyle(params: string): { style: string; reset: boolean } {
  if (params.length === 0 || params === '0') return { style: '', reset: true }
  const parts = params.split(';').map((part) => Number(part))
  const styles: string[] = []
  for (let index = 0; index < parts.length; index += 1) {
    const code = parts[index]
    if (!Number.isFinite(code)) continue
    if (code === 0) {
      return { style: styles.join(';'), reset: true }
    }
    if (code === 1) styles.push('font-weight:600')
    else if (code === 7) styles.push('filter:invert(1)')
    else if (code >= 30 && code <= 37) styles.push(`color:${BASIC_COLORS[code - 30]}`)
    else if (code >= 90 && code <= 97) styles.push(`color:${BASIC_COLORS[code - 90 + 8]}`)
    else if (code >= 40 && code <= 47) styles.push(`background:${BASIC_COLORS[code - 40]}`)
    else if (code >= 100 && code <= 107) styles.push(`background:${BASIC_COLORS[code - 100 + 8]}`)
    else if (code === 38 || code === 48) {
      // 38;5;n / 38;2;r;g;b
      const mode = parts[index + 1]
      if (mode === 5) {
        const value = parts[index + 2]
        if (Number.isFinite(value)) {
          styles.push(`${code === 38 ? 'color' : 'background'}:${color256(value)}`)
        }
        index += 2
      } else if (mode === 2) {
        const r = parts[index + 2] ?? 0
        const g = parts[index + 3] ?? 0
        const b = parts[index + 4] ?? 0
        styles.push(`${code === 38 ? 'color' : 'background'}:rgb(${r},${g},${b})`)
        index += 4
      }
    }
  }
  return { style: styles.join(';'), reset: false }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * 把一段终端输出转成 HTML。
 *
 * 处理：OSC 序列丢弃、CSI 非 SGR 丢弃、SGR 转 span、`\r` 覆盖当前行、
 * `\b` 退格、`\t` 转空格。换行保留。
 */
export function ansiToHtml(input: string): string {
  // 先去掉 OSC（标题设置等）与其余 CSI（光标移动 / 清屏）。
  let text = input.replace(OSC_PATTERN, '').replace(CSI_PATTERN, (match) => {
    // 清屏：`ESC[2J` 之后的内容才有效，这里直接截断。
    if (match === '\x1b[2J' || match === '\x1b[3J') return '\u0000CLEAR\u0000'
    return ''
  })

  // 清屏标记：只保留最后一段。
  const clearIndex = text.lastIndexOf('\u0000CLEAR\u0000')
  if (clearIndex >= 0) text = text.slice(clearIndex + '\u0000CLEAR\u0000'.length)

  // `\r` 覆盖行首：把 `\r` 之前的内容丢掉（同一行内）。
  text = text.replace(/[^\n]*\r/g, (line) => {
    const lastCr = line.lastIndexOf('\r')
    return line.slice(lastCr + 1)
  })
  // 退格：删掉前一个字符。
  text = text.replace(/.\b/g, '')
  text = text.replace(/\t/g, '    ')

  let html = ''
  let lastIndex = 0
  let openSpan = false
  SGR_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SGR_PATTERN.exec(text)) !== null) {
    html += escapeHtml(text.slice(lastIndex, match.index))
    const { style, reset } = sgrToStyle(match[1] ?? '')
    if (openSpan) {
      html += '</span>'
      openSpan = false
    }
    if (!reset && style.length > 0) {
      html += `<span style="${style}">`
      openSpan = true
    }
    lastIndex = match.index + match[0].length
  }
  html += escapeHtml(text.slice(lastIndex))
  if (openSpan) html += '</span>'
  return html
}
