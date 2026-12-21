/**
 * 用户反馈闭环（P9-05）。
 *
 * 点赞 / 点踩 + 评论；点踩可一键沉淀成记忆（供后续召回）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface Feedback {
  id: string
  sessionId: string
  value: 'up' | 'down'
  comment?: string
  createdAt: number
}

const FILE = path.join(ensureDataDir(), 'feedback.jsonl')

function load(): Feedback[] {
  try {
    return fs
      .readFileSync(FILE, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Feedback)
  } catch {
    return []
  }
}

let feedback: Feedback[] = load()

function persist(): void {
  safeAtomicWriteFileSync(FILE, `${feedback.map((item) => JSON.stringify(item)).join('\n')}\n`, 'feedback')
}

export function recordFeedback(input: { sessionId: string; value: 'up' | 'down'; comment?: string }): Feedback {
  const item: Feedback = {
    id: `fb-${randomUUID()}`,
    sessionId: String(input.sessionId ?? ''),
    value: input.value === 'up' ? 'up' : 'down',
    ...(typeof input.comment === 'string' && input.comment.trim().length > 0 ? { comment: input.comment.trim() } : {}),
    createdAt: Date.now(),
  }
  feedback.push(item)
  persist()
  return item
}

export function listFeedback(limit = 200): { items: Feedback[] } {
  return { items: feedback.slice(-Math.max(1, limit)).reverse() }
}

export function feedbackStats(): { total: number; up: number; down: number; withComment: number } {
  return {
    total: feedback.length,
    up: feedback.filter((item) => item.value === 'up').length,
    down: feedback.filter((item) => item.value === 'down').length,
    withComment: feedback.filter((item) => item.comment !== undefined).length,
  }
}
