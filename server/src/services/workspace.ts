/**
 * workspace 域：工作区（目录）清单。
 *
 * 对齐框架的 workspaceView：{ workspaceId, path, title, sessionIds, createdAt, updatedAt }。
 * 工作区是「一组会话 + 一个目录」；会话通过 session.create 的 workspaceId 归属。
 * 持久化：`data/workspaces.json`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { eventBus } from './events.js'
import { RpcFailure } from '../rpc/protocol.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface WorkspaceView {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

interface WorkspaceRecord {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

export class WorkspaceService {
  private readonly file = path.join(ensureDataDir(), 'workspaces.json')
  private records: WorkspaceRecord[] = []
  private archived: string[] = []

  constructor() {
    this.load()
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { items?: WorkspaceRecord[]; archivedSessionIds?: string[] }
      this.records = parsed.items ?? []
      this.archived = parsed.archivedSessionIds ?? []
    } catch {
      this.records = [this.defaultWorkspace()]
      this.archived = []
      this.persist()
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ items: this.records, archivedSessionIds: this.archived }), 'workspace')
  }

  private defaultWorkspace(): WorkspaceRecord {
    const now = new Date().toISOString()
    const dir = path.join(ensureDataDir(), 'workspace')
    // 目录先建好：会话创建 / list_dir / 预览器都直接按这个路径解析，
    // 不存在时工具会报 PATH_NOT_FOUND，预览器也会因目录缺失而失败。
    fs.mkdirSync(dir, { recursive: true })
    return {
      workspaceId: 'default',
      path: dir,
      title: '默认工作区',
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    }
  }

  /**
   * 会话活跃时间来源（由 index 注入）。框架侧栏分组内按「最近活跃」倒序，
   * 而分组实际读 sessionIds 顺序 —— 因此输出前按它排序，保证最新在上。
   */
  private sessionOrder: ((sessionId: string) => number) | null = null

  setSessionOrderSource(source: ((sessionId: string) => number) | null): void {
    this.sessionOrder = source
  }

  private view(record: WorkspaceRecord): WorkspaceView {
    const ids = [...record.sessionIds]
    if (this.sessionOrder !== null) {
      const source = this.sessionOrder
      ids.sort((a, b) => source(b) - source(a))
    }
    return { ...record, sessionIds: ids }
  }

  list(): { items: WorkspaceView[]; archivedSessionIds: string[] } {
    return { items: this.records.map((r) => this.view(r)), archivedSessionIds: [...this.archived] }
  }

  create(targetPath: string): { workspace: WorkspaceView; created: boolean } {
    const resolved = path.resolve(targetPath)
    const existing = this.records.find((r) => r.path === resolved)
    if (existing !== undefined) return { workspace: this.view(existing), created: false }
    // 新建工作区时把目录建好：会话 cwd / list_dir / 预览器都直接按这个路径解析，
    // 目录不存在会让首轮工具调用报 PATH_NOT_FOUND。
    fs.mkdirSync(resolved, { recursive: true })
    const now = new Date().toISOString()
    const record: WorkspaceRecord = {
      workspaceId: `ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      path: resolved,
      title: path.basename(resolved) || resolved,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    }
    this.records.push(record)
    this.persist()
    return { workspace: this.view(record), created: true }
  }

  rename(workspaceId: string, title: string): { workspace: WorkspaceView } {
    const record = this.records.find((r) => r.workspaceId === workspaceId)
    if (record === undefined) throw new RpcFailure('workspace-not-found', `workspace "${workspaceId}" not found`, { workspaceId })
    const trimmed = title.trim()
    if (trimmed.length === 0) throw new RpcFailure('bad-request', 'title must be non-blank', { issues: ['title must be non-blank'] })
    record.title = trimmed
    record.updatedAt = new Date().toISOString()
    this.persist()
    return { workspace: this.view(record) }
  }

  remove(workspaceId: string): { deleted: true } {
    if (workspaceId === 'default') throw new RpcFailure('bad-request', 'default workspace cannot be deleted', { issues: ['default workspace cannot be deleted'] })
    const index = this.records.findIndex((r) => r.workspaceId === workspaceId)
    if (index < 0) throw new RpcFailure('workspace-not-found', `workspace "${workspaceId}" not found`, { workspaceId })
    this.records.splice(index, 1)
    this.persist()
    return { deleted: true }
  }

  /** 调整工作区展示顺序（archiveSession/insertBefore 用）。 */
  moveWorkspace(workspaceId: string, beforeWorkspaceId?: string): { workspaceIds: string[] } {
    const index = this.records.findIndex((r) => r.workspaceId === workspaceId)
    if (index < 0) throw new RpcFailure('workspace-not-found', `workspace "${workspaceId}" not found`, { workspaceId })
    const [moved] = this.records.splice(index, 1)
    if (moved === undefined) throw new RpcFailure('workspace-not-found', `workspace "${workspaceId}" not found`, { workspaceId })
    if (beforeWorkspaceId === undefined) {
      this.records.push(moved)
    } else {
      const at = this.records.findIndex((r) => r.workspaceId === beforeWorkspaceId)
      this.records.splice(at < 0 ? this.records.length : at, 0, moved)
    }
    this.persist()
    return { workspaceIds: this.records.map((r) => r.workspaceId) }
  }

  /** 调整会话在工作区内的顺序。 */
  moveSession(workspaceId: string, sessionId: string, beforeSessionId?: string): { workspace: WorkspaceView } {
    const record = this.records.find((r) => r.workspaceId === workspaceId)
    if (record === undefined) throw new RpcFailure('workspace-not-found', `workspace "${workspaceId}" not found`, { workspaceId })
    const index = record.sessionIds.indexOf(sessionId)
    if (index < 0) {
      record.sessionIds.push(sessionId)
    } else {
      const [moved] = record.sessionIds.splice(index, 1)
      if (moved === undefined) throw new RpcFailure('session-not-found', `session "${sessionId}" not found`, { sessionId })
      if (beforeSessionId === undefined) {
        record.sessionIds.push(moved)
      } else {
        const at = record.sessionIds.indexOf(beforeSessionId)
        record.sessionIds.splice(at < 0 ? record.sessionIds.length : at, 0, moved)
      }
    }
    record.updatedAt = new Date().toISOString()
    this.persist()
    return { workspace: this.view(record) }
  }

  /** 归档会话：从工作区移到归档集合。 */
  archiveSession(sessionId: string): { archivedSessionIds: string[] } {
    for (const record of this.records) {
      const index = record.sessionIds.indexOf(sessionId)
      if (index >= 0) record.sessionIds.splice(index, 1)
    }
    if (!this.archived.includes(sessionId)) this.archived.push(sessionId)
    this.persist()
    return { archivedSessionIds: [...this.archived] }
  }

  /**
   * 会话层用：把会话挂到工作区，并把它放到该工作区**最前**。
   * 框架侧栏默认按「最近活跃」倒序渲染分组（orderBy: 'updated'），
   * 而分组内实际读的是 sessionIds 顺序，所以这里必须把最新/刚活跃的
   * 会话 unshift 到开头，否则新会话会沉底。
   */
  attachSession(workspaceId: string | undefined, sessionId: string): void {
    const id = workspaceId ?? 'default'
    const record = this.records.find((r) => r.workspaceId === id)
    if (record === undefined) return
    const index = record.sessionIds.indexOf(sessionId)
    if (index >= 0) record.sessionIds.splice(index, 1)
    record.sessionIds.unshift(sessionId)
    record.updatedAt = new Date().toISOString()
    this.persist()
    // 侧栏的工作区分组靠这一帧增量更新（否则要等下一次 workspace.list）。
    eventBus.publishHost('host/workspace-changed', { type: 'host/workspace-changed', workspace: this.view(record) })
  }

  get(workspaceId: string): WorkspaceRecord | undefined {
    return this.records.find((r) => r.workspaceId === workspaceId)
  }
}
