/**
 * Token / 成本用量聚合（P9-01）。
 *
 * 每次 LLM 返回 usage 时记一条；按会话 / 模型 / provider 聚合。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { estimateCost } from '../llm/pricing.js'

export interface UsageRecord {
  id: string
  sessionId: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  inputCost: number
  outputCost: number
  total: number
  at: number
}

const FILE = path.join(ensureDataDir(), 'usage.jsonl')
const MAX_RECORDS = 20_000

let records: UsageRecord[] = load()

function load(): UsageRecord[] {
  try {
    const text = fs.readFileSync(FILE, 'utf8')
    return text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as UsageRecord)
      .slice(-MAX_RECORDS)
  } catch {
    return []
  }
}

function persist(): void {
  safeAtomicWriteFileSync(FILE, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'usage')
}

export function recordUsage(input: {
  sessionId: string
  provider: string
  model: string
  usage: Record<string, unknown>
}): UsageRecord {
  const cost = estimateCost(input.provider, input.model, input.usage)
  const record: UsageRecord = {
    id: `use-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: input.sessionId,
    provider: input.provider,
    model: input.model,
    inputTokens: cost.inputTokens,
    outputTokens: cost.outputTokens,
    cacheReadTokens: cost.cacheReadTokens,
    inputCost: cost.inputCost,
    outputCost: cost.outputCost,
    total: cost.total,
    at: Date.now(),
  }
  records.push(record)
  if (records.length > MAX_RECORDS) records = records.slice(-MAX_RECORDS)
  persist()
  return record
}

export function listUsage(options: { sessionId?: string; limit?: number } = {}): { records: UsageRecord[] } {
  const limit = Math.max(1, Math.min(5_000, options.limit ?? 200))
  const filtered = options.sessionId === undefined ? records : records.filter((record) => record.sessionId === options.sessionId)
  return { records: filtered.slice(-limit).reverse() }
}

export function usageSummary(): {
  totalInputTokens: number
  totalOutputTokens: number
  totalCost: number
  byModel: Array<{ provider: string; model: string; inputTokens: number; outputTokens: number; cost: number; calls: number }>
  bySession: Array<{ sessionId: string; cost: number; calls: number }>
} {
  const byModel = new Map<string, { provider: string; model: string; inputTokens: number; outputTokens: number; cost: number; calls: number }>()
  const bySession = new Map<string, { sessionId: string; cost: number; calls: number }>()
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCost = 0
  for (const record of records) {
    totalInputTokens += record.inputTokens
    totalOutputTokens += record.outputTokens
    totalCost += record.total
    const key = `${record.provider}/${record.model}`
    const model = byModel.get(key) ?? { provider: record.provider, model: record.model, inputTokens: 0, outputTokens: 0, cost: 0, calls: 0 }
    model.inputTokens += record.inputTokens
    model.outputTokens += record.outputTokens
    model.cost += record.total
    model.calls += 1
    byModel.set(key, model)
    const session = bySession.get(record.sessionId) ?? { sessionId: record.sessionId, cost: 0, calls: 0 }
    session.cost += record.total
    session.calls += 1
    bySession.set(record.sessionId, session)
  }
  return {
    totalInputTokens,
    totalOutputTokens,
    totalCost: Math.round(totalCost * 1e6) / 1e6,
    byModel: [...byModel.values()].sort((a, b) => b.cost - a.cost),
    bySession: [...bySession.values()].sort((a, b) => b.cost - a.cost),
  }
}
