/**
 * goal 域：会话级目标（mutation-only 协议）。
 *
 * 框架的 goal 状态走会话投影（`goal` projection），写接口只回 `{ ref }`。
 * 真宿主（`dsh-goal`）的投影值是：
 *   `{ goal: { id, revision, objective, phase, maxGoalRounds, blockedReason? },
 *      roundsStarted, createdAt, updatedAt }` 或 `null`（首次 create 前 / clear 后）。
 * 每次 mutation 落一条 `goal/change` 会话事件，投影是「last-wins 的全量快照」。
 *
 * 这里按同一契约实现：每个会话一张目标表（每次 mutation 一条全量快照），
 * 事件 + 投影都从同一份投影推出，保证 `goal.*` 写接口与投影一致。
 */
import fs from 'node:fs'
import path from 'node:path'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { ensureDataDir } from '../store/paths.js'
import { migrateFile, withSchemaVersion } from '../store/schema.js'
import { startStateSync } from './state-persist.js'
import { auditLog } from './audit.js'
import { sessionProjections } from './sessionProjections.js'

export interface GoalRef {
  id: string
  revision: number
}

/** 框架的 GoalPhase：`complete` 是框架用的终态词，与本服务历史实现的 `completed` 对齐。 */
export type GoalPhase = 'active' | 'paused' | 'blocked' | 'budget-limited' | 'complete'

export interface GoalBlockReason {
  code: string
  message: string
}

/** 一次 mutation 后的完整目标快照（= 框架 GoalSnapshot）。 */
export interface GoalSnapshot extends GoalRef {
  objective: string
  phase: GoalPhase
  /** 仅 phase === 'blocked' 时出现。 */
  blockedReason?: GoalBlockReason
  maxGoalRounds: number
  /** P1-4：任务 Token 预算；未设置时为空。 */
  tokenBudget?: number
  /** P1-4：本目标累计已用 token。 */
  tokensUsed: number
}

/** `goal` 投影的整值。 */
export interface GoalProjection {
  goal: GoalSnapshot
  roundsStarted: number
  createdAt: number
  updatedAt: number
}

/** `goal/change` 事件载荷（框架 GoalChangeMeta 的同构实现）。 */
export type GoalChangeMeta =
  | {
      kind: 'goal/change'
      version: 1
      operation: Exclude<GoalOperation, 'clear'>
      goal: GoalSnapshot
      roundsStarted: number
      createdAt: number
      updatedAt: number
    }
  | {
      kind: 'goal/change'
      version: 1
      operation: 'clear'
      cleared: GoalRef
      clearedAt: number
    }

export type GoalOperation = 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'block' | 'budget' | 'tokens' | 'clear'

interface GoalRecord {
  id: string
  revision: number
  objective: string
  maxGoalRounds?: number
  /** 直接用框架的 GoalPhase（`complete` 是框架的终态词）。 */
  phase: GoalPhase
  blockedReason?: GoalBlockReason
  revisionMaxGoalRounds: number
  /** P1-4：任务 Token 预算。 */
  tokenBudget?: number
  /** P1-4：累计已用 token。 */
  tokensUsed: number
  createdAt: number
  updatedAt: number
  roundsStarted: number
  /** clear 之后置 true：这条记录不再是当前目标（但仍是历史，clear 后允许再 create）。 */
  cleared?: boolean
}

/** 会话事件（与 `SessionService` 的 SessionEvent 同形，避免反向依赖）。 */
export interface GoalSessionEvent {
  type: string
  seq: number
  time: number
  data: unknown
  sourceEventSeqs?: number[]
  surfaceOp?: 'append' | 'replace'
  ignorable?: true
}

/** 每会话的 goal/change 事件日志（与投影同源，重放即投影）。 */
const eventLogs = new Map<string, GoalSessionEvent[]>()

const stores = new Map<string, GoalRecord[]>()
let seq = 0

// P4-4：落盘。进程重启后目标状态（含预算、轮次）恢复，而不是归零。
// P5-5：带 schema 版本，字段变更走迁移表而不是读时兼容。
const GOALS_FILE = path.join(ensureDataDir(), 'goals.json')
const goalsMigration = migrateFile(GOALS_FILE, [], () => ({ sessions: {} }))
for (const [sessionId, records] of Object.entries(
  (goalsMigration.data.sessions ?? {}) as Record<string, GoalRecord[]>,
)) {
  if (Array.isArray(records)) stores.set(sessionId, records)
}
startStateSync(GOALS_FILE, () => withSchemaVersion({ sessions: Object.fromEntries(stores) }))

/**
 * 会话事件落库口：goal/change 除了发 mux 帧与投影，还要进会话自己的事件流，
 * 否则 `session.history` 看不到目标审计。由 index.ts 注入
 * （`SessionService.appendExternal`）。
 */
let sessionEventSink: ((sessionId: string, type: string, data: unknown) => unknown) | undefined

export function setGoalSessionEventSink(sink: ((sessionId: string, type: string, data: unknown) => unknown) | undefined): void {
  sessionEventSink = sink
}

/** maxGoalRounds 缺省值（与 dsh-goal 的 defaultMaxGoalRounds 一致）。 */
export const DEFAULT_MAX_GOAL_ROUNDS = 256

/** 会话 id 校验（写接口一律要求非空，避免写出没有所属会话的孤儿状态）。 */
function requireSession(sessionId: string): string {
  if (sessionId.trim().length === 0) {
    throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
  }
  return sessionId
}

/** 校验并归一化 objective（与 dsh-goal resolveObjective 同语义）。 */
function resolveObjective(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcFailure('bad-request', 'goal objective must be a non-empty string', { issues: ['goal objective must be a non-empty string'] })
  }
  return value.trim()
}
function resolveMaxGoalRounds(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RpcFailure('bad-request', 'maxGoalRounds must be a positive safe integer', { issues: ['maxGoalRounds must be a positive safe integer'] })
  }
  return value
}

/** 校验 lower-kebab-case 的 block 原因（与 dsh-goal resolveBlockReason 同语义）。 */
function resolveBlockReason(value: unknown): GoalBlockReason {
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  const code = record?.code
  const message = record?.message
  if (
    typeof code !== 'string' ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(code) ||
    typeof message !== 'string' ||
    message.trim().length === 0
  ) {
    throw new RpcFailure('bad-request', 'goal block reason requires a lower-kebab-case code and a non-empty message', {
      issues: ['goal block reason requires a lower-kebab-case code and a non-empty message'],
    })
  }
  return { code, message: message.trim() }
}

/** 把内部记录折成框架的投影值；已 clear 的记录不再是当前目标。 */
function projectionOf(record: GoalRecord | undefined): GoalProjection | null {
  if (record === undefined || record.cleared === true) return null
  const snapshot: GoalSnapshot = {
    id: record.id,
    revision: record.revision,
    objective: record.objective,
    phase: record.phase,
    ...(record.phase === 'blocked' && record.blockedReason !== undefined ? { blockedReason: record.blockedReason } : {}),
    maxGoalRounds: record.revisionMaxGoalRounds,
    ...(record.tokenBudget === undefined ? {} : { tokenBudget: record.tokenBudget }),
    tokensUsed: record.tokensUsed,
  }
  return {
    goal: snapshot,
    roundsStarted: record.roundsStarted,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

export class GoalService {
  private records(sessionId: string): GoalRecord[] {
    let list = stores.get(sessionId)
    if (list === undefined) {
      list = []
      stores.set(sessionId, list)
    }
    return list
  }

  private find(sessionId: string, id: string): GoalRecord {
    requireSession(sessionId)
    const record = this.records(sessionId).find((item) => item.id === id)
    if (record === undefined) throw new RpcFailure('bad-request', `goal "${id}" not found`, { issues: [`goal "${id}" not found`] })
    return record
  }

  /** 校验 ref 形状（与 methods.ts 的 refOf 同语义，服务层自己也要把门）。 */
  private requireRef(value: unknown): GoalRef {
    if (typeof value !== 'object' || value === null) {
      throw new RpcFailure('bad-request', 'goal ref is required', { issues: ['goal ref is required'] })
    }
    const record = value as Record<string, unknown>
    if (typeof record.id !== 'string' || record.id.length === 0 || typeof record.revision !== 'number') {
      throw new RpcFailure('bad-request', 'goal ref must be { id, revision }', { issues: ['goal ref must be { id, revision }'] })
    }
    return { id: record.id, revision: record.revision }
  }

  private requireRevision(record: GoalRecord, ref: GoalRef): void {
    if (record.revision !== ref.revision) {
      throw new RpcFailure('bad-request', `goal "${ref.id}" revision ${record.revision} ≠ ${ref.revision}`, { issues: ['revision conflict'] })
    }
  }

  // ------------------------------------------------------------------ 投影

  /** 当前 `goal` 投影值（首次 create 前 / clear 后为 null）。 */
  projection(sessionId: string): GoalProjection | null {
    return projectionOf(this.current(sessionId))
  }

  /** 当前目标记录（未被 clear 的最后一条）。 */
  private current(sessionId: string): GoalRecord | undefined {
    const rows = this.records(sessionId)
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index]!
      if (row.cleared !== true) return row
    }
    return undefined
  }

  private eventLog(sessionId: string): GoalSessionEvent[] {
    let log = eventLogs.get(sessionId)
    if (log === undefined) {
      log = []
      eventLogs.set(sessionId, log)
    }
    return log
  }

  /** 投影水位：投影帧的 seq 取事件日志长度（框架的投影 seq 是该单元的水位）。 */
  watermark(sessionId: string): number {
    return this.eventLog(sessionId).length
  }

  /** 推一帧 `session/projection`（key=`goal`）。 */
  publishProjection(sessionId: string): void {
    const seq = this.watermark(sessionId)
    // 帧载荷必须是完整的 MuxFrame（含 type 判别位），否则客户端 schema 解析失败即丢弃。
    sessionProjections.publishExternal('goal', sessionId, this.projection(sessionId), seq)
  }

  /** 会话的 goal/change 事件（按 seq 升序）。 */
  events(sessionId: string): GoalSessionEvent[] {
    return [...this.eventLog(sessionId)]
  }

  /** 追加一条 goal/change 事件并广播（事件帧 + 投影，写接口与投影一致的关键）。 */
  private commit(
    sessionId: string,
    change: GoalChangeMeta,
    record: GoalRecord | undefined,
  ): void {
    const log = this.eventLog(sessionId)
    let seq = log.length + 1
    let time = Date.now()
    // 先落会话事件流：appendExternal 返回带真实 seq 的 SessionEvent，
    // mux 帧复用同一 seq，实时下行与 history 回放不会各说一套。
    try {
      const sunk: unknown = sessionEventSink?.(sessionId, 'goal/change', change)
      if (typeof sunk === 'object' && sunk !== null) {
        const row = sunk as Record<string, unknown>
        if (typeof row.seq === 'number') seq = row.seq
        if (typeof row.time === 'number') time = row.time
      }
    } catch {
      /* 会话可能已不存在；审计事件仍留在本域日志里 */
    }
    const event: GoalSessionEvent = { type: 'goal/change', seq, time, data: change }
    log.push(event)
    eventBus.publishMux('session/event', { type: 'session/event', sessionId, event })
    this.publishProjection(sessionId)
    void record
  }

  // ------------------------------------------------------------------ 写接口

  create(sessionId: string, objective: string, maxGoalRounds?: number): { ref: GoalRef } {
    requireSession(sessionId)
    const list = this.records(sessionId)
    const current = this.current(sessionId)
    // 框架：只有 complete 的当前目标可以被替换；其余 phase 必须先 clear 或 resume。
    if (current !== undefined && current.phase !== 'complete') {
      throw new RpcFailure('bad-request', `goal "${current.id}" already exists with phase "${current.phase}"`, {
        issues: ['goal already exists'],
      })
    }
    seq += 1
    const now = Date.now()
    const cap = resolveMaxGoalRounds(maxGoalRounds, DEFAULT_MAX_GOAL_ROUNDS)
    const record: GoalRecord = {
      id: `goal-${seq}`,
      revision: 1,
      objective: resolveObjective(objective),
      revisionMaxGoalRounds: cap,
      phase: 'active',
      tokensUsed: 0,
      createdAt: now,
      updatedAt: now,
      roundsStarted: 0,
    }
    list.push(record)
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation: 'create',
        goal: projectionOf(record)!.goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    return { ref: { id: record.id, revision: record.revision } }
  }

  edit(sessionId: string, ref: GoalRef, objective?: string, maxGoalRounds?: number): { ref: GoalRef } {
    const record = this.find(sessionId, ref.id)
    this.requireRevision(record, ref)
    if (objective === undefined && maxGoalRounds === undefined) {
      throw new RpcFailure('bad-request', 'goal.edit requires objective or maxGoalRounds', { issues: ['goal.edit requires objective or maxGoalRounds'] })
    }
    const nextObjective = objective === undefined ? record.objective : resolveObjective(objective)
    const nextCap = resolveMaxGoalRounds(maxGoalRounds, record.revisionMaxGoalRounds)
    record.objective = nextObjective
    record.revisionMaxGoalRounds = nextCap
    record.revision += 1
    record.updatedAt = Date.now()
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation: 'edit',
        goal: projectionOf(record)!.goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    return { ref: { id: record.id, revision: record.revision } }
  }

  pause(sessionId: string, ref: GoalRef): { ref: GoalRef } {
    return this.transition(sessionId, ref, 'pause', 'paused')
  }

  resume(sessionId: string, ref: GoalRef): { ref: GoalRef } {
    return this.transition(sessionId, ref, 'resume', 'active')
  }

  complete(sessionId: string, ref: GoalRef): { ref: GoalRef } {
    return this.transition(sessionId, ref, 'complete', 'complete')
  }

  /** 框架的 block：进入 blocked 并给出机器可路由的原因。 */
  block(sessionId: string, ref: GoalRef, reason: unknown): { ref: GoalRef } {
    const record = this.find(sessionId, ref.id)
    this.requireRevision(record, ref)
    const resolved = resolveBlockReason(reason)
    record.phase = 'blocked'
    record.blockedReason = resolved
    record.revision += 1
    record.updatedAt = Date.now()
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation: 'block',
        goal: projectionOf(record)!.goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    return { ref: { id: record.id, revision: record.revision } }
  }

  clear(sessionId: string, ref: GoalRef): { cleared: true } {
    const record = this.find(sessionId, ref.id)
    if (record.cleared === true) {
      throw new RpcFailure('bad-request', `goal "${ref.id}" is already cleared`, { issues: [`goal "${ref.id}" is already cleared`] })
    }
    this.requireRevision(record, ref)
    // 保留记录（历史/审计），只标记成非当前目标 —— 之后同一会话可以再 create。
    record.cleared = true
    record.updatedAt = Date.now()
    this.commit(sessionId, {
      kind: 'goal/change',
      version: 1,
      operation: 'clear',
      cleared: { id: record.id, revision: record.revision },
      clearedAt: Date.now(),
    }, record)
    return { cleared: true }
  }

  /** 记录一次已准入的目标轮次（框架的 roundsStarted 计数）。 */
  markRoundStarted(sessionId: string, ref: GoalRef): { ref: GoalRef } {
    const record = this.find(sessionId, ref.id)
    this.requireRevision(record, ref)
    record.roundsStarted += 1
    record.updatedAt = Date.now()
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation: 'edit',
        goal: projectionOf(record)!.goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    return { ref: { id: record.id, revision: record.revision } }
  }

  /**
   * A-1：归还一个已预留但未真正进入 user/message 的轮次号（队列暂停 / 派发失败时回滚）。
   * 不校验 revision（并发推进导致 ref 过期时仍应归还轮次号）。
   */
  releaseRound(sessionId: string, goalId: string): { roundsStarted: number } {
    const record = this.records(sessionId).find((item) => item.id === goalId && item.cleared !== true)
    if (record === undefined) return { roundsStarted: 0 }
    if (record.roundsStarted > 0) record.roundsStarted -= 1
    record.updatedAt = Date.now()
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation: 'edit',
        goal: projectionOf(record)!.goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    auditLog.record({
      type: 'goal.round-released',
      actor: 'system',
      target: goalId,
      outcome: 'rolled-back',
      sessionId,
      data: { roundsStarted: record.roundsStarted },
    })
    return { roundsStarted: record.roundsStarted }
  }

  /**
   * P1-4：设置 / 提高任务 Token 预算。
   * 提高预算后，`budget-limited` 会自动回到 `active`（「提高预算并继续」）。
   */
  setBudget(sessionId: string, ref: GoalRef, tokenBudget: number): { ref: GoalRef; goal: GoalSnapshot } {
    const record = this.find(sessionId, ref.id)
    this.requireRevision(record, ref)
    if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
      throw new RpcFailure('bad-request', 'tokenBudget must be a positive number', {
        issues: ['tokenBudget must be a positive number'],
      })
    }
    record.tokenBudget = Math.floor(tokenBudget)
    if (record.phase === 'budget-limited' && record.tokensUsed < record.tokenBudget) {
      record.phase = 'active'
    }
    record.revision += 1
    record.updatedAt = Date.now()
    const goal = projectionOf(record)!.goal
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation: 'budget',
        goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    return { ref: { id: record.id, revision: record.revision }, goal }
  }

  /**
   * P1-4：累加已用 token；超过预算时把目标转成 `budget-limited`（暂停派发）。
   * 内部调用（回合收尾），不校验 revision：调用方拿到的 ref 可能已经过期。
   */
  addTokens(sessionId: string, ref: GoalRef, tokens: number): { goal: GoalSnapshot } {
    const record = this.records(sessionId).find((item) => item.id === ref.id && item.cleared !== true)
    if (record === undefined) {
      throw new RpcFailure('bad-request', `goal "${ref.id}" not found`, { issues: [`goal "${ref.id}" not found`] })
    }
    if (!Number.isFinite(tokens) || tokens <= 0) return { goal: projectionOf(record)!.goal }
    record.tokensUsed += Math.floor(tokens)
    if (record.tokenBudget !== undefined && record.tokensUsed >= record.tokenBudget && record.phase === 'active') {
      record.phase = 'budget-limited'
    }
    record.revision += 1
    record.updatedAt = Date.now()
    const goal = projectionOf(record)!.goal
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation: 'tokens',
        goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    return { goal }
  }

  private transition(sessionId: string, ref: GoalRef, operation: 'pause' | 'resume' | 'complete', phase: GoalPhase): { ref: GoalRef } {
    const record = this.find(sessionId, ref.id)
    this.requireRevision(record, ref)
    // 框架的迁移约束（GoalService.transition 的 from 集合）：
    //   pause   : active
    //   resume  : paused | complete
    //   complete: active | paused
    const allowed: Record<typeof operation, GoalPhase[]> = {
      pause: ['active'],
      // 框架的 resumable = active | paused | blocked（complete 是终态）。
      // P1-4：budget-limited 也允许 resume（提高预算后继续）。
      resume: ['active', 'paused', 'blocked', 'budget-limited'],
      complete: ['active', 'paused', 'blocked', 'budget-limited'],
    }
    // 框架：active 且已 armed 时再 resume 是非法迁移（重复 resume 会挡住）。
    if (operation === 'resume' && record.phase === 'active') {
      throw new RpcFailure('bad-request', `goal "${ref.id}" is already active and armed`, {
        issues: [`goal "${ref.id}" is already active and armed`],
      })
    }
    // 顺序要紧：先 CAS（expectCurrent），再判迁移。框架也是这个顺序 ——
    // 过期的 ref 报 revision conflict，而不是「这个 phase 不能 resume」。
    if (!allowed[operation].includes(record.phase)) {
      throw new RpcFailure('bad-request', `goal "${ref.id}" cannot ${operation} from phase "${record.phase}"`, {
        issues: [`goal "${ref.id}" cannot ${operation} from phase "${record.phase}"`],
      })
    }
    record.phase = phase
    if (phase !== 'blocked') delete record.blockedReason
    record.revision += 1
    record.updatedAt = Date.now()
    this.commit(
      sessionId,
      {
        kind: 'goal/change',
        version: 1,
        operation,
        goal: projectionOf(record)!.goal,
        roundsStarted: record.roundsStarted,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      },
      record,
    )
    return { ref: { id: record.id, revision: record.revision } }
  }
}
