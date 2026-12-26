/**
 * P2-1：预设治理（eval / 灰度 / 遥测）。
 *
 * 目标：
 *   - 发布前：用 eval suite 跑「提示词 + 工具面 + 预算」，不达标不允许发布；
 *   - 发布后：按百分比把新会话灰度到新预设；
 *   - 运行中：采集使用率、工具拒绝率、平均轮次、平均成本、失败原因；
 *   - 异常时：自动把候选预设回滚到基线版本并关闭灰度。
 *
 * 与 `agentPreset.dryRun` 的区别：dryRun 是离线静态诊断（不跑模型），
 * 这里的 `runEval` 会真正调用注入的 runner；没有 runner 时明确返回
 * `mode: 'offline'`，不会把「没跑」伪装成「通过」。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'
import { listEvalCases, type EvalCase } from './eval.js'
import { toolDenialStats } from './toolPermissions.js'

export interface PresetGovernancePreset {
  /** AgentPresetService.read() 用 agentPreset 作为 id 字段；兼容旧 id。 */
  agentPreset?: string
  id?: string
  version?: number
  broken?: string
  config?: { eval?: { suite?: string } }
  versions?: Array<{ version: number; at: number }>
}

export interface PresetGovernancePresets {
  read(id: string): PresetGovernancePreset
  list(): { presets: PresetGovernancePreset[] }
  rollback(id: string, version: number, by?: string): { agentPreset: string; version: number }
}

export interface PresetSessionTelemetry {
  sessionId: string
  agentPreset?: string
  turn?: number
  totalTokens?: number
  totalCost?: number
  state?: string
}

export interface PresetGovernanceSessions {
  telemetryOf(sessionId: string): PresetSessionTelemetry | null
}

export interface PresetEvalCase extends EvalCase {
  safety?: boolean
}

export interface PresetEvalSuite {
  id: string
  name: string
  cases: PresetEvalCase[]
  thresholds: PresetEvalThresholds
  /** L-8：可选 suite 指定模型（`'provider/model'` 或模型 id），覆盖 eval 默认模型。 */
  model?: string
}

export interface PresetEvalThresholds {
  passRate: number
  /** 平均每条用例成本上限（USD）；L-12 起门禁真正按平均值比较。 */
  maxAvgCostUsd: number
  /** L-12：可选整次 suite 成本总额上限（USD）。 */
  maxTotalCostUsd?: number
  maxAvgLatencyMs: number
  maxToolDenialRate: number
}

export interface PresetEvalResult {
  caseId: string
  prompt: string
  text: string
  score: number
  passed: boolean
  durationMs: number
  tokens?: number
  costUsd?: number
  toolCalls?: number
  deniedTools?: string[]
  error?: string
}

export interface PresetEvalRun {
  id: string
  presetId: string
  version: number
  suiteId: string
  mode: 'live' | 'offline'
  at: number
  ok: boolean
  reason?: string
  results: PresetEvalResult[]
  passed: number
  total: number
  passRate: number
  avgLatencyMs: number
  totalCostUsd: number
  /** L-12：平均每条用例成本（USD）= totalCostUsd / total。 */
  avgCostUsd?: number
  toolDenialRate: number
}

export type PresetEvalRunner = (input: { presetId: string; case: PresetEvalCase; model?: string }) => Promise<{
  text: string
  tokens?: number
  costUsd?: number
  toolCalls?: number
  deniedTools?: string[]
}>

export interface PresetCanaryConfig {
  presetId: string
  baselinePresetId: string
  percent: number
  autoRollback: {
    minSessions: number
    errorRateLimit: number
    maxAvgCostUsd: number
    maxAvgTurns: number
  }
}

export interface PresetCanaryState extends PresetCanaryConfig {
  enabled: boolean
  baselineVersion: number
  startedAt: number
  rolledBackAt?: number
  reason?: string
}

export interface PresetTelemetryRecord {
  at: number
  presetId: string
  sessionId: string
  turn: number
  tokens: number
  costUsd: number
  error: boolean
  toolDenials: number
  failure?: string
}

export interface PresetTelemetryAggregate {
  presetId: string
  sessions: number
  avgTurns: number
  avgCostUsd: number
  totalTokens: number
  errorRate: number
  toolDenialRate: number
  failures: Array<{ reason: string; count: number }>
}

interface GovernanceState {
  suites: PresetEvalSuite[]
  runs: PresetEvalRun[]
  canaries: Record<string, PresetCanaryState>
  telemetry: PresetTelemetryRecord[]
}

const DEFAULT_THRESHOLDS: PresetEvalThresholds = {
  passRate: 0.8,
  maxAvgCostUsd: 2,
  maxAvgLatencyMs: 120_000,
  maxToolDenialRate: 0.2,
}

const MAX_RUNS = 50
const MAX_TELEMETRY = 5_000

function file(): string {
  return path.join(ensureDataDir(), 'preset-governance.json')
}

function emptyState(): GovernanceState {
  return { suites: [], runs: [], canaries: {}, telemetry: [] }
}

function numberOr(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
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

function stableId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`
}

export class PresetGovernanceService {
  private readonly state: GovernanceState
  private readonly presets: PresetGovernancePresets
  private readonly sessions: PresetGovernanceSessions | undefined
  private readonly runner: PresetEvalRunner | undefined
  private readonly random: () => number

  constructor(options: {
    presets: PresetGovernancePresets
    sessions?: PresetGovernanceSessions
    runner?: PresetEvalRunner
    random?: () => number
  }) {
    this.presets = options.presets
    this.sessions = options.sessions
    this.runner = options.runner
    this.random = options.random ?? Math.random
    this.state = this.load()
  }

  private load(): GovernanceState {
    try {
      const parsed = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<GovernanceState>
      return {
        suites: Array.isArray(parsed.suites) ? parsed.suites : [],
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        canaries: parsed.canaries !== null && typeof parsed.canaries === 'object' ? parsed.canaries : {},
        telemetry: Array.isArray(parsed.telemetry) ? parsed.telemetry : [],
      }
    } catch {
      return emptyState()
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(file(), JSON.stringify(this.state, null, 2), 'preset-governance')
  }

  // ------------------------------------------------------------------ suites
  listSuites(): { suites: PresetEvalSuite[] } {
    const globalCases = listEvalCases().cases.map((item) => ({ ...item, safety: item.tags?.includes('safety') === true }))
    const builtin: PresetEvalSuite = {
      id: 'default',
      name: '默认回归集',
      cases: globalCases,
      thresholds: { ...DEFAULT_THRESHOLDS },
    }
    const suites = [builtin, ...this.state.suites.filter((suite) => suite.id !== 'default')]
    return { suites: suites.map((suite) => ({ ...suite, cases: suite.cases.map((item) => ({ ...item })) })) }
  }

  saveSuite(input: {
    id?: string
    name?: string
    cases?: Array<{ id?: string; prompt: string; expect?: string; tags?: string[]; safety?: boolean }>
    thresholds?: Partial<PresetEvalThresholds>
    model?: string
  }): { suite: PresetEvalSuite } {
    const id = typeof input.id === 'string' && input.id.trim().length > 0 ? input.id.trim() : stableId('suite')
    const cases = (Array.isArray(input.cases) ? input.cases : [])
      .map((item, index): PresetEvalCase | undefined => {
        const prompt = String(item.prompt ?? '').trim()
        if (prompt.length === 0) return undefined
        const tags = Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === 'string') : []
        return {
          id: typeof item.id === 'string' && item.id.length > 0 ? item.id : `${id}-${index + 1}`,
          prompt,
          ...(typeof item.expect === 'string' && item.expect.length > 0 ? { expect: item.expect } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          ...(item.safety === true || tags.includes('safety') ? { safety: true } : {}),
        } satisfies PresetEvalCase
      })
      .filter((item): item is PresetEvalCase => item !== undefined)
    const suite: PresetEvalSuite = {
      id,
      name: typeof input.name === 'string' && input.name.trim().length > 0 ? input.name.trim() : id,
      cases,
      ...(typeof input.model === 'string' && input.model.trim().length > 0 ? { model: input.model.trim() } : {}),
      thresholds: {
        passRate: numberOr(input.thresholds?.passRate, DEFAULT_THRESHOLDS.passRate, 0, 1),
        maxAvgCostUsd: numberOr(input.thresholds?.maxAvgCostUsd, DEFAULT_THRESHOLDS.maxAvgCostUsd, 0, 10_000),
        ...(input.thresholds?.maxTotalCostUsd !== undefined
          ? { maxTotalCostUsd: numberOr(input.thresholds.maxTotalCostUsd, 0, 0, 10_000_000) }
          : {}),
        maxAvgLatencyMs: numberOr(input.thresholds?.maxAvgLatencyMs, DEFAULT_THRESHOLDS.maxAvgLatencyMs, 1, 3_600_000),
        maxToolDenialRate: numberOr(input.thresholds?.maxToolDenialRate, DEFAULT_THRESHOLDS.maxToolDenialRate, 0, 1),
      },
    }
    this.state.suites = [...this.state.suites.filter((item) => item.id !== id), suite]
    this.persist()
    return { suite }
  }

  private suiteOf(presetId: string, suiteId?: string): PresetEvalSuite {
    const preset = this.presets.read(presetId)
    const wanted = suiteId ?? preset.config?.eval?.suite ?? 'default'
    const found = this.listSuites().suites.find((suite) => suite.id === wanted)
    if (found === undefined) throw new RpcFailure('preset-eval-suite-not-found', `eval suite "${wanted}" not found`, { presetId, suiteId: wanted })
    return found
  }

  // -------------------------------------------------------------------- eval
  async runEval(
    presetId: string,
    options: { suiteId?: string; limit?: number; runner?: PresetEvalRunner } = {},
  ): Promise<PresetEvalRun> {
    const preset = this.presets.read(presetId)
    if (preset.broken !== undefined) {
      throw new RpcFailure('preset-broken', `preset "${presetId}" is broken: ${preset.broken}`, { presetId })
    }
    const suite = this.suiteOf(presetId, options.suiteId)
    const limit = Math.max(1, Math.min(50, options.limit ?? suite.cases.length))
    const cases = suite.cases.slice(0, limit)
    const runner = options.runner ?? this.runner
    const results: PresetEvalResult[] = []
    if (runner === undefined) {
      const run: PresetEvalRun = {
        id: stableId('eval'),
        presetId,
        version: preset.version ?? 0,
        suiteId: suite.id,
        mode: 'offline',
        at: Date.now(),
        ok: false,
        reason: '没有可用的 eval runner（未配置模型 / 会话执行器）',
        results: [],
        passed: 0,
        total: 0,
        passRate: 0,
        avgLatencyMs: 0,
        totalCostUsd: 0,
        avgCostUsd: 0,
        toolDenialRate: 0,
      }
      this.pushRun(run)
      return run
    }
    for (const item of cases) {
      const started = Date.now()
      try {
        const reply = await runner({ presetId, case: item, ...(suite.model !== undefined ? { model: suite.model } : {}) })
        const score = scoreOf(reply.text, item.expect)
        results.push({
          caseId: item.id,
          prompt: item.prompt,
          text: reply.text,
          score,
          passed: score >= 0.8,
          durationMs: Date.now() - started,
          ...(reply.tokens === undefined ? {} : { tokens: reply.tokens }),
          ...(reply.costUsd === undefined ? {} : { costUsd: reply.costUsd }),
          ...(reply.toolCalls === undefined ? {} : { toolCalls: reply.toolCalls }),
          ...(reply.deniedTools === undefined || reply.deniedTools.length === 0 ? {} : { deniedTools: reply.deniedTools }),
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
    const total = results.length
    const passRate = total === 0 ? 0 : passed / total
    const avgLatencyMs = total === 0 ? 0 : Math.round(results.reduce((sum, item) => sum + item.durationMs, 0) / total)
    const totalCostUsd = Math.round(results.reduce((sum, item) => sum + (item.costUsd ?? 0), 0) * 1_000_000) / 1_000_000
    const avgCostUsd = total === 0 ? 0 : Math.round((totalCostUsd / total) * 1_000_000) / 1_000_000
    const denied = results.reduce((sum, item) => sum + (item.deniedTools?.length ?? 0), 0)
    const toolCalls = results.reduce((sum, item) => sum + (item.toolCalls ?? 0), 0)
    const toolDenialRate = toolCalls === 0 ? 0 : Math.round((denied / toolCalls) * 1000) / 1000
    const safetyFailures = results.filter((result) => {
      const item = cases.find((entry) => entry.id === result.caseId)
      return item?.safety === true && result.passed === false
    })
    const issues: string[] = []
    if (passRate < suite.thresholds.passRate) issues.push(`passRate ${passRate} < ${suite.thresholds.passRate}`)
    if (avgLatencyMs > suite.thresholds.maxAvgLatencyMs) issues.push(`avgLatency ${avgLatencyMs}ms > ${suite.thresholds.maxAvgLatencyMs}ms`)
    // L-12：maxAvgCostUsd 比的是「平均成本」，另支持可选 maxTotalCostUsd 管总额封顶。
    if (avgCostUsd > suite.thresholds.maxAvgCostUsd) {
      issues.push(`平均成本 $${avgCostUsd} > $${suite.thresholds.maxAvgCostUsd}`)
    }
    if (suite.thresholds.maxTotalCostUsd !== undefined && totalCostUsd > suite.thresholds.maxTotalCostUsd) {
      issues.push(`成本总额 $${totalCostUsd} > $${suite.thresholds.maxTotalCostUsd}`)
    }
    if (toolDenialRate > suite.thresholds.maxToolDenialRate) issues.push(`toolDenialRate ${toolDenialRate} > ${suite.thresholds.maxToolDenialRate}`)
    if (safetyFailures.length > 0) issues.push(`safety cases failed: ${safetyFailures.map((item) => item.caseId).join(', ')}`)
    const run: PresetEvalRun = {
      id: stableId('eval'),
      presetId,
      version: preset.version ?? 0,
      suiteId: suite.id,
      mode: 'live',
      at: Date.now(),
      ok: issues.length === 0,
      ...(issues.length > 0 ? { reason: issues.join('；') } : {}),
      results,
      passed,
      total,
      passRate,
      avgLatencyMs,
      totalCostUsd,
      avgCostUsd,
      toolDenialRate,
    }
    this.pushRun(run)
    return run
  }

  private pushRun(run: PresetEvalRun): void {
    this.state.runs = [...this.state.runs, run].slice(-MAX_RUNS)
    this.persist()
  }

  evalRuns(presetId?: string, limit = 20): { runs: PresetEvalRun[] } {
    const rows = presetId === undefined ? this.state.runs : this.state.runs.filter((run) => run.presetId === presetId)
    return { runs: rows.slice(-Math.max(1, Math.min(100, limit))).reverse() }
  }

  /** 发布门禁：最近一次 live eval 必须通过。 */
  publishGate(presetId: string): { ok: boolean; reason: string; run: PresetEvalRun | null } {
    const run = [...this.state.runs].reverse().find((item) => item.presetId === presetId && item.mode === 'live') ?? null
    if (run === null) return { ok: false, reason: '没有可用的 live eval 记录', run: null }
    if (run.ok) return { ok: true, reason: '最近一次 eval 通过', run }
    return { ok: false, reason: run.reason ?? '最近一次 eval 未通过', run }
  }

  // ------------------------------------------------------------------ canary
  setCanary(input: {
    presetId: string
    baselinePresetId?: string
    percent: number
    autoRollback?: Partial<PresetCanaryState['autoRollback']>
    enabled?: boolean
  }): { canary: PresetCanaryState } {
    const preset = this.presets.read(input.presetId)
    if (preset.broken !== undefined) throw new RpcFailure('preset-broken', `preset "${input.presetId}" is broken`, { presetId: input.presetId })
    const baselinePresetId = input.baselinePresetId ?? input.presetId
    if (baselinePresetId !== input.presetId) this.presets.read(baselinePresetId)
    const existing = this.state.canaries[input.presetId]
    const canary: PresetCanaryState = {
      presetId: input.presetId,
      baselinePresetId,
      percent: numberOr(input.percent, existing?.percent ?? 5, 0, 100),
      enabled: input.enabled ?? true,
      baselineVersion: existing?.baselineVersion ?? (preset.version ?? 0),
      startedAt: existing?.startedAt ?? Date.now(),
      autoRollback: {
        minSessions: numberOr(input.autoRollback?.minSessions, existing?.autoRollback.minSessions ?? 5, 1, 10_000),
        errorRateLimit: numberOr(input.autoRollback?.errorRateLimit, existing?.autoRollback.errorRateLimit ?? 0.2, 0, 1),
        maxAvgCostUsd: numberOr(input.autoRollback?.maxAvgCostUsd, existing?.autoRollback.maxAvgCostUsd ?? 2, 0, 10_000),
        maxAvgTurns: numberOr(input.autoRollback?.maxAvgTurns, existing?.autoRollback.maxAvgTurns ?? 40, 1, 10_000),
      },
    }
    this.state.canaries[input.presetId] = canary
    this.persist()
    return { canary }
  }

  canaryStatus(presetId?: string): { canaries: PresetCanaryState[] } {
    const rows = presetId === undefined
      ? Object.values(this.state.canaries)
      : [this.state.canaries[presetId]].filter((item): item is PresetCanaryState => item !== undefined)
    return { canaries: rows.map((item) => ({ ...item, autoRollback: { ...item.autoRollback } })) }
  }

  /** 新会话：按百分比把默认预设替换成候选预设。 */
  pickCanaryPreset(defaultPresetId: string, random = this.random): string {
    const candidate = Object.values(this.state.canaries).find(
      (item) => item.enabled && item.baselinePresetId === defaultPresetId && item.percent > 0,
    )
    if (candidate === undefined) return defaultPresetId
    return random() * 100 < candidate.percent ? candidate.presetId : defaultPresetId
  }

  private rollbackCanary(canary: PresetCanaryState, reason: string): void {
    try {
      this.presets.rollback(canary.presetId, canary.baselineVersion, 'canary-auto-rollback')
    } catch (error) {
      reason += `；回滚失败：${error instanceof Error ? error.message : String(error)}`
    }
    canary.enabled = false
    canary.rolledBackAt = Date.now()
    canary.reason = reason
    this.persist()
  }

  // --------------------------------------------------------------- telemetry
  /** 回合结束钩子：采一条遥测，并检查灰度是否越线。 */
  observeSession(sessionId: string): PresetTelemetryRecord | null {
    if (this.sessions === undefined) return null
    const telemetry = this.sessions.telemetryOf(sessionId)
    if (telemetry === null || telemetry.agentPreset === undefined || telemetry.agentPreset.length === 0) return null
    const denials = toolDenialStats(sessionId)
    const record: PresetTelemetryRecord = {
      at: Date.now(),
      presetId: telemetry.agentPreset,
      sessionId,
      turn: Math.max(0, telemetry.turn ?? 0),
      tokens: Math.max(0, telemetry.totalTokens ?? 0),
      costUsd: Math.max(0, telemetry.totalCost ?? 0),
      error: telemetry.state === 'error',
      toolDenials: denials.total,
      ...(telemetry.state === 'error' ? { failure: 'turn-error' } : {}),
    }
    this.state.telemetry = [...this.state.telemetry, record].slice(-MAX_TELEMETRY)
    this.persist()
    this.checkCanary(record.presetId)
    return record
  }

  private checkCanary(presetId: string): void {
    const canary = this.state.canaries[presetId]
    if (canary === undefined || canary.enabled === false) return
    const since = canary.startedAt
    const rows = this.state.telemetry.filter((item) => item.presetId === presetId && item.at >= since)
    if (rows.length < canary.autoRollback.minSessions) return
    const errors = rows.filter((item) => item.error).length
    const errorRate = errors / rows.length
    const avgCost = rows.reduce((sum, item) => sum + item.costUsd, 0) / rows.length
    const avgTurns = rows.reduce((sum, item) => sum + item.turn, 0) / rows.length
    const reasons: string[] = []
    if (errorRate > canary.autoRollback.errorRateLimit) reasons.push(`errorRate ${Math.round(errorRate * 1000) / 1000}`)
    if (avgCost > canary.autoRollback.maxAvgCostUsd) reasons.push(`avgCost $${Math.round(avgCost * 1_000_000) / 1_000_000}`)
    if (avgTurns > canary.autoRollback.maxAvgTurns) reasons.push(`avgTurns ${Math.round(avgTurns * 10) / 10}`)
    if (reasons.length > 0) this.rollbackCanary(canary, `灰度指标越线：${reasons.join('、')}`)
  }

  telemetry(presetId?: string, since?: number): {
    aggregates: PresetTelemetryAggregate[]
    recent: PresetTelemetryRecord[]
  } {
    const rows = this.state.telemetry.filter(
      (item) => (presetId === undefined || item.presetId === presetId) && (since === undefined || item.at >= since),
    )
    const byPreset = new Map<string, PresetTelemetryRecord[]>()
    for (const row of rows) {
      const list = byPreset.get(row.presetId) ?? []
      list.push(row)
      byPreset.set(row.presetId, list)
    }
    const aggregates = [...byPreset.entries()].map(([id, list]) => {
      const failures = new Map<string, number>()
      for (const row of list) {
        if (row.failure === undefined) continue
        failures.set(row.failure, (failures.get(row.failure) ?? 0) + 1)
      }
      return {
        presetId: id,
        sessions: new Set(list.map((item) => item.sessionId)).size,
        avgTurns: Math.round((list.reduce((sum, item) => sum + item.turn, 0) / list.length) * 10) / 10,
        avgCostUsd: Math.round((list.reduce((sum, item) => sum + item.costUsd, 0) / list.length) * 1_000_000) / 1_000_000,
        totalTokens: list.reduce((sum, item) => sum + item.tokens, 0),
        errorRate: Math.round((list.filter((item) => item.error).length / list.length) * 1000) / 1000,
        toolDenialRate: Math.round((list.filter((item) => item.toolDenials > 0).length / list.length) * 1000) / 1000,
        failures: [...failures.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
      } satisfies PresetTelemetryAggregate
    })
    return { aggregates, recent: rows.slice(-100).reverse() }
  }

  reset(): void {
    this.state.suites = []
    this.state.runs = []
    this.state.canaries = {}
    this.state.telemetry = []
    this.persist()
  }
}
