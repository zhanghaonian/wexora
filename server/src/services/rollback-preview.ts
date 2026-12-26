/**
 * 三选回退预览的纯计算辅助（清单第 3 项）：轮次明细与产物清单抽取。
 *
 * 独立于 SessionService 类，便于 node 单测直接覆盖边界行为。
 */

export interface RemovedTurnSummary {
  turn: number
  /** 该轮在事件流中被移除的第一条事件 seq。 */
  seq: number
  time: number
  /** 本轮首条用户提问文本（截断到 160 字），工具轮或插话轮可能为空。 */
  text: string
}

export interface RollbackFileChange {
  path: string
  status: 'added' | 'modified' | 'deleted'
}

function extractText(data: unknown): string {
  if (data === null || typeof data !== 'object') return ''
  const content = (data as { content?: unknown }).content
  if (typeof content === 'string') return content.replace(/\s+/g, ' ').trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
      parts.push((block as { text: string }).text)
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * 从事件流中抽取 cutoffSeq 之后会被移除的对话轮次明细（按事件 seq 升序）。
 * 覆盖 exclusive 回退时被摘掉的锚点轮自身（其 turn/start 位于 cutoffSeq 之后）。
 */
export function collectRemovedTurns(
  allEvents: ReadonlyArray<{ type: string; seq: number; time?: number; surfaceOp?: string; data?: unknown }>,
  cutoffSeq: number,
): RemovedTurnSummary[] {
  const turnOfSeq = new Map<number, number>()
  let currentTurn = 0
  for (const e of allEvents) {
    if (e.type === 'turn/start') {
      const t = Number((e.data as { turn?: unknown } | undefined)?.turn ?? 0)
      if (Number.isFinite(t) && t > 0) currentTurn = t
    }
    turnOfSeq.set(e.seq, currentTurn)
  }

  const byTurn = new Map<number, RemovedTurnSummary>()
  const order: number[] = []
  for (const e of allEvents) {
    if (e.seq <= cutoffSeq) continue
    const turn = turnOfSeq.get(e.seq) ?? 0
    let entry = byTurn.get(turn)
    if (entry === undefined) {
      entry = { turn, seq: e.seq, time: e.time ?? 0, text: '' }
      byTurn.set(turn, entry)
      order.push(turn)
    }
    if (entry.text.length === 0 && e.type === 'user/message' && e.surfaceOp !== 'replace') {
      const text = extractText(e.data).slice(0, 160)
      if (text.length > 0) entry.text = text
    }
  }
  return order.map((turn) => byTurn.get(turn)!)
}

const ARTIFACT_EXT_RE =
  /\.(?:docx?|pptx?|xlsx?|csv|pdf|md|html?|png|jpe?g|gif|svg|webp|bmp|mp4|webm|mov|mp3|wav|flac|zip|7z|rar|tar|gz)$/i

/** 是否为交付物形态文件（办公文档 / PDF / Markdown / 网页 / 媒体 / 压缩包），区别于源码脚本。 */
export function isDeliverableArtifactPath(filePath: string): boolean {
  const base = filePath.split(/[\\/]/).pop() ?? filePath
  if (/^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i.test(base)) return false
  return ARTIFACT_EXT_RE.test(base)
}

export function pickArtifactChanges(files: readonly RollbackFileChange[]): RollbackFileChange[] {
  return files.filter((f) => isDeliverableArtifactPath(f.path)).slice(0, 40)
}
