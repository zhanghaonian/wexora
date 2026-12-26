/**
 * `@` 引用历史会话摘要拼装（清单第 12 项收尾）。
 *
 * 旧实现只把被引用会话「最近 8 条消息」截 1200 字原文拼进 prompt（单会话可达 4000+
 * 字符，且夹杂中间执行过程）。这里提炼为结构化摘要：工作目录 + 历史压缩摘要（如有）
 * + 用户诉求脉络（早期目标 + 近期诉求，去重相邻重复）+ 最近助手结论，默认单会话上限
 * 3200 字符，信息密度更高、不污染模型上下文。
 */

export interface SessionReferenceSource {
  sessionId: string
  title?: string
  cwd?: string
  historySummary?: string
  messages: ReadonlyArray<{ role: string; content: string }>
}

export function buildSessionReferenceExcerpt(
  source: SessionReferenceSource,
  maxChars = 3200,
): string {
  const limit = Math.max(400, Math.min(12_000, Math.floor(maxChars)))
  const cleanLine = (text: string, cap: number): string =>
    text.replace(/\s+/g, ' ').trim().slice(0, cap)

  const users: string[] = []
  const assistants: string[] = []
  for (const m of source.messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const text = cleanLine(m.content ?? '', 4000)
    if (text.length === 0) continue
    if (m.role === 'user') {
      // 去掉相邻完全重复的提问（例如连续「继续」只留一条即可代表意图）
      if (users.at(-1) !== text) users.push(text)
    } else {
      assistants.push(text)
    }
  }

  const historySummary = typeof source.historySummary === 'string' ? cleanLine(source.historySummary, 1400) : ''
  if (historySummary.length === 0 && users.length === 0 && assistants.length === 0) return ''

  const title = cleanLine(source.title ?? '', 120) || source.sessionId
  const sections: string[] = []
  const meta = [`标题：${title}`]
  if (typeof source.cwd === 'string' && source.cwd.trim().length > 0) {
    meta.push(`工作目录：${source.cwd.trim()}`)
  }
  sections.push(meta.join('\n'))

  if (historySummary.length > 0) {
    sections.push(`【历史压缩摘要】\n${historySummary}`)
  }

  if (users.length > 0) {
    const lines: string[] = ['【用户诉求脉络】']
    const early = users.length > 3 ? users.slice(0, 2) : []
    const recent = (users.length > 3 ? users.slice(-4) : users.slice(0, 6)).filter((u) => !early.includes(u))
    if (early.length > 0) {
      lines.push('早期目标：')
      for (const u of early) lines.push(`- ${cleanLine(u, 180)}`)
    }
    if (recent.length > 0) {
      lines.push(early.length > 0 ? '近期诉求：' : '用户提问：')
      for (const u of recent) lines.push(`- ${cleanLine(u, 220)}`)
    }
    sections.push(lines.join('\n'))
  }

  if (assistants.length > 0) {
    const latest = assistants.slice(-2).map((a) => `- ${cleanLine(a, 700)}`)
    sections.push(`【最近结论】\n${latest.join('\n')}`)
  }

  const body = sections.join('\n\n')
  if (body.length <= limit) return body
  return `${body.slice(0, limit - 16)}…\n（摘要已截断）`
}
