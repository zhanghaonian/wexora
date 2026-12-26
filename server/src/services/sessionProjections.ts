/**
 * G-6：会话投影注册表（统一 todos / goal / plan 的驱动与推送，并开放注册）。
 *
 * 相对 DSH `dsh-session-projection` 的三点增强（均来自内核 README 自认的弱点）：
 *   1. 逐 key opt-out：`setSubscribedKeys(keys)` 后，推送帧与快照只携带订阅的 key；
 *      也支持单次快照传 `keys`（尾页 / RPC 按需取子集，不每次都扛全量 key）。
 *   2. 状态落盘：每个单元的 fold 结果与产出值持久化到
 *      `<dataDir>/session-projections.json`，重启后直接从落盘单元恢复，
 *      不必等首次事件触发时全量重放历史；`stateVersion` 变化自动作废旧 cell。
 *   3. 会话级 key 可见性：只有「在本会话实际产出过非空值」的 key 才出现在
 *      `visibleKeysForSession(sessionId)`，避免「单元表是进程级的，所以某会话
 *      明明没有 goal 却看到一个 key」的歧义。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { eventBus } from './events.js'

export interface ProjectionEvent {
  type: string
  data: Record<string, unknown>
  seq?: number
}

export interface ProjectionUnitDefinition<S = unknown> {
  stateVersion: number
  /** 纯函数：旧状态 + 事件 → 新状态。 */
  fold: (state: S | undefined, event: ProjectionEvent) => S
  /** 产出完整对外值（即 `session/projection` 帧的 value）。 */
  view: (state: S) => unknown
  /** 可选：额外控制某会话是否可见该 key（默认要求 cell 值非 null/undefined）。 */
  visibleFor?: (sessionId: string, value: unknown) => boolean
}

interface StoredCell {
  stateVersion: number
  seq: number
  state: unknown
  value: unknown
  sessionId: string
  key: string
}

interface PersistedShape {
  version: number
  subscribedKeys: string[] | null
  cells: Record<string, StoredCell>
  sessionKeys: Record<string, string[]>
}

const cellId = (key: string, sessionId: string): string => `${key}::${sessionId}`

export class SessionProjectionRegistry {
  private readonly units = new Map<string, ProjectionUnitDefinition>()
  private readonly cells = new Map<string, StoredCell>()
  private readonly sessionKeys = new Map<string, Set<string>>()
  private subscribedKeys: string[] | null = null
  /** 重启恢复时先于 register 到达的未知单元 cell，暂存后在 register 时按 stateVersion 认领。 */
  private readonly pendingCells = new Map<string, StoredCell>()
  private readonly file = path.join(ensureDataDir(), 'session-projections.json')
  private persistTimer: ReturnType<typeof setTimeout> | undefined

  constructor() {
    this.load()
  }

  /** 注册单元：支持 `register(unit)` 或 `register(key, { stateVersion, fold, view })`。 */
  register(key: string, definition: Omit<ProjectionUnitDefinition, 'key'> | ProjectionUnitDefinition): void
  register(definition: ProjectionUnitDefinition & { key: string }): void
  register(
    keyOrDef: string | (ProjectionUnitDefinition & { key: string }),
    maybeDef?: Omit<ProjectionUnitDefinition, 'key'> | ProjectionUnitDefinition,
  ): void {
    const key = typeof keyOrDef === 'string' ? keyOrDef : keyOrDef.key
    const def = typeof keyOrDef === 'string' ? maybeDef : keyOrDef
    if (def === undefined) throw new Error('register: definition required')
    this.units.set(key, def)
    for (const [id, cell] of [...this.pendingCells]) {
      if (cell.key !== key) continue
      this.pendingCells.delete(id)
      if (cell.stateVersion !== def.stateVersion) continue
      this.cells.set(id, cell)
      const keys = this.sessionKeys.get(cell.sessionId) ?? new Set<string>()
      if (this.computeVisible(def, cell.sessionId, cell.value)) keys.add(key)
      this.sessionKeys.set(cell.sessionId, keys)
    }
  }

  get keys(): string[] {
    return [...this.units.keys()]
  }

  /** 逐 key opt-out：null = 全部订阅。 */
  setSubscribedKeys(keys: readonly string[] | null): void {
    this.subscribedKeys = keys === null ? null : [...new Set(keys)]
    this.schedulePersist()
  }

  getSubscribedKeys(): string[] | null {
    return this.subscribedKeys === null ? null : [...this.subscribedKeys]
  }

  private isKeySubscribed(key: string): boolean {
    return this.subscribedKeys === null || this.subscribedKeys.includes(key)
  }

  /**
   * 纯事件驱动入口：把一条事件交给纯 fold 折叠并推送最新 view。
   * 返回 false 表示该单元未注册。
   */
  apply(sessionId: string, key: string, event: ProjectionEvent): boolean {
    const unit = this.units.get(key)
    if (unit === undefined) return false
    const id = cellId(key, sessionId)
    const prev = this.cells.get(id)
    const baseState = prev !== undefined && prev.stateVersion === unit.stateVersion ? (prev.state as never) : undefined
    const nextState = unit.fold(baseState, event)
    const value = unit.view(nextState)
    this.storeCell(unit, id, key, sessionId, nextState, value, event.seq ?? prev?.seq ?? 0)
    return true
  }

  /**
   * 既有领域（todos / goals / plans）适配入口：领域内部已经算好权威 state 时，
   * 以 `snapshot` 事件走同一套纯 fold → view → 推送 → 落盘管线，保证 RPC / UI 载荷不变。
   */
  publishExternal(key: string, sessionId: string, value: unknown, seq: number): void {
    const id = cellId(key, sessionId)
    const unit = this.units.get(key)
    const prev = this.cells.get(id)
    if (unit !== undefined) {
      const base = prev !== undefined && prev.stateVersion === unit.stateVersion ? (prev.state as never) : undefined
      const state = unit.fold(base, { type: 'snapshot', data: { value }, seq })
      const out = unit.view(state)
      this.storeCell(unit, id, key, sessionId, state, out, seq)
    } else {
      // 未注册也允许透传（向后兼容），但不持久化未知单元。
      eventBus.publishMux('session/projection', { type: 'session/projection', sessionId, key, value, seq })
    }
  }

  private storeCell(
    unit: ProjectionUnitDefinition,
    id: string,
    key: string,
    sessionId: string,
    state: unknown,
    value: unknown,
    seq: number,
  ): void {
    const prev = this.cells.get(id)
    // C-12：严格单调水位——重启后从落盘 cell.seq 恢复；调用方传入更小 seq 时自增 +1，保证客户端「seq 大者胜」不丢帧。
    const effectiveSeq = prev !== undefined ? Math.max(seq, prev.seq + 1) : Math.max(1, seq)
    this.cells.set(id, { stateVersion: unit.stateVersion, seq: effectiveSeq, state, value, sessionId, key })
    let keys = this.sessionKeys.get(sessionId)
    if (keys === undefined) {
      keys = new Set()
      this.sessionKeys.set(sessionId, keys)
    }
    const visible = this.computeVisible(unit, sessionId, value)
    if (visible) keys.add(key)
    else keys.delete(key)
    if (this.isKeySubscribed(key)) {
      eventBus.publishMux('session/projection', {
        type: 'session/projection',
        sessionId,
        key,
        value,
        seq: effectiveSeq,
      })
    }
    this.schedulePersist()
  }

  private computeVisible(unit: ProjectionUnitDefinition, sessionId: string, value: unknown): boolean {
    if (unit.visibleFor !== undefined) return unit.visibleFor(sessionId, value)
    return value !== null && value !== undefined
  }

  /** C-12：读取某单元当前持久水位（0 表示尚无记录），供领域侧播种自增计数器。 */
  seqOf(key: string, sessionId: string): number {
    return this.cells.get(cellId(key, sessionId))?.seq ?? 0
  }

  /** 本会话当前实际可见的 key 列表（会话级可见性）。 */
  visibleKeysForSession(sessionId: string): string[] {
    const keys = [...(this.sessionKeys.get(sessionId) ?? new Set<string>())]
    return keys.filter((key) => {
      const unit = this.units.get(key)
      const cell = this.cells.get(cellId(key, sessionId))
      if (unit === undefined || cell === undefined) return false
      if (cell.stateVersion !== unit.stateVersion) return false
      return unit.stateVersion === cell.stateVersion && this.isKeySubscribed(key)
    })
  }

  /** 快照（带 keys 子集过滤与订阅过滤），供 `session.projections` / 尾页使用。 */
  snapshotFor(sessionId: string, keys?: readonly string[]): Record<string, unknown> {
    const requested = keys !== undefined ? new Set(keys) : undefined
    const out: Record<string, unknown> = {}
    for (const key of this.visibleKeysForSession(sessionId)) {
      if (requested !== undefined && !requested.has(key)) continue
      const cell = this.cells.get(cellId(key, sessionId))
      if (cell !== undefined) out[key] = cell.value
    }
    return out
  }

  /** 测试 / 关闭前同步落盘。 */
  flush(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.persistNow()
  }

  private schedulePersist(): void {
    if (this.persistTimer !== undefined) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      this.persistNow()
    }, 200)
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref()
  }

  private persistNow(): void {
    const payload: PersistedShape = {
      version: 1,
      subscribedKeys: this.getSubscribedKeys(),
      cells: Object.fromEntries(this.cells),
      sessionKeys: Object.fromEntries([...this.sessionKeys].map(([sid, set]) => [sid, [...set]])),
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      safeAtomicWriteFileSync(this.file, JSON.stringify(payload), 'session-projections.json')
    } catch {
      /* 持久化失败不阻断推送 */
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.file)) return
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<PersistedShape>
      if (parsed.version !== 1) return
      if (Array.isArray(parsed.subscribedKeys) || parsed.subscribedKeys === null) {
        this.subscribedKeys = parsed.subscribedKeys as string[] | null
      }
      if (typeof parsed.cells === 'object' && parsed.cells !== null) {
        for (const [id, cell] of Object.entries(parsed.cells as Record<string, StoredCell>)) {
          const unit = this.units.get(cell.key)
          // 单元未注册 → 暂存待 register 认领；stateVersion 不匹配 → 丢弃旧 cell
          if (unit === undefined) {
            this.pendingCells.set(id, cell)
            continue
          }
          if (unit.stateVersion !== cell.stateVersion) continue
          this.cells.set(id, cell)
        }
      }
      if (typeof parsed.sessionKeys === 'object' && parsed.sessionKeys !== null) {
        for (const [sid, keys] of Object.entries(parsed.sessionKeys)) {
          if (Array.isArray(keys)) this.sessionKeys.set(sid, new Set(keys.filter((k) => this.cells.has(cellId(k, sid)))))
        }
      }
    } catch {
      /* 坏文件按空表处理 */
    }
  }
}

/** 进程级默认注册表：把 todos / goal / plan 三个既有域统一迁进来。 */
export const sessionProjections = new SessionProjectionRegistry()

const snapshotFold = (_state: unknown, event: ProjectionEvent): unknown =>
  event.type === 'snapshot' ? event.data.value : undefined

sessionProjections.register('todos', {
  stateVersion: 1,
  fold: snapshotFold,
  view: (state) => state,
})
sessionProjections.register('goal', {
  stateVersion: 1,
  fold: snapshotFold,
  view: (state) => state,
})
sessionProjections.register('plan', {
  stateVersion: 1,
  fold: snapshotFold,
  view: (state) => state,
})
