/**
 * 评估集 / 回归基线（P9-04）。
 *
 * 用例：{ id, prompt, expect? }；expect 可以是字符串（包含）或正则字符串。
 * `runEval` 接一个 runner，返回每条得分与通过率。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface EvalCase {
  id: string
  prompt: string
  expect?: string
  tags?: string[]
}

export interface EvalResult {
  caseId: string
  prompt: string
  text: string
  score: number
  passed: boolean
  durationMs: number
  tokens?: number
  error?: string
}

const FILE = path.join(ensureDataDir(), 'eval-cases.json')

function load(): EvalCase[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { cases?: EvalCase[] }
    return Array.isArray(parsed.cases) ? parsed.cases : []
  } catch {
    return []
  }
}

let cases: EvalCase[] = load()

function persist(): void {
  safeAtomicWriteFileSync(FILE, JSON.stringify({ cases }, null, 2), 'eval-cases')
}

export function listEvalCases(): { cases: EvalCase[] } {
  return { cases: cases.map((item) => ({ ...item, tags: [...(item.tags ?? [])] })) }
}

export function saveEvalCases(input: Array<{ prompt: string; expect?: string; tags?: string[] }>): { cases: EvalCase[] } {
  for (const raw of Array.isArray(input) ? input : []) {
    const prompt = String(raw.prompt ?? '').trim()
    if (prompt.length === 0) continue
    cases.push({
      id: `eval-${randomUUID()}`,
      prompt,
      ...(typeof raw.expect === 'string' && raw.expect.length > 0 ? { expect: raw.expect } : {}),
      ...(Array.isArray(raw.tags) ? { tags: raw.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
    })
  }
  persist()
  return listEvalCases()
}

export async function runEval(
  runner: (prompt: string) => Promise<{ text: string; tokens?: number }>,
  options: { limit?: number } = {},
): Promise<{ results: EvalResult[]; passed: number; total: number; passRate: number }> {
  const selected = cases.slice(0, Math.max(1, options.limit ?? cases.length))
  const results: EvalResult[] = []
  for (const item of selected) {
    const started = Date.now()
    try {
      const reply = await runner(item.prompt)
      const score = scoreOf(reply.text, item.expect)
      results.push({
        caseId: item.id,
        prompt: item.prompt,
        text: reply.text,
        score,
        passed: score >= 0.8,
        durationMs: Date.now() - started,
        ...(reply.tokens === undefined ? {} : { tokens: reply.tokens }),
      })
    } catch (error) {
      results.push({
        caseId: item.id,
        prompt: item.prompt,
        text: '',
        score: 0,
        passed: false,
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const passed = results.filter((result) => result.passed).length
  return { results, passed, total: results.length, passRate: results.length === 0 ? 0 : passed / results.length }
}

function scoreOf(text: string, expect: string | undefined): number {
  if (expect === undefined || expect.length === 0) return 1
  if (expect.startsWith('/') && expect.endsWith('/')) {
    try {
      return new RegExp(expect.slice(1, -1), 'i').test(text) ? 1 : 0
    } catch {
      return 0
    }
  }
  return text.includes(expect) ? 1 : 0
}
