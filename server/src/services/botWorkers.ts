/**
 * bot worker（P3）：把代码工作交给独立 worktree / 分支 / 会话。
 *
 * 流程：
 *   bot_worker start → git worktree add -b bot/<folder>/<ref> <path> HEAD
 *   → sessions.create({ botChatKind:'worker', botItemId, cwd: worktree })
 *   → prompt → 等待回合结束 → report 回 bot Home Chat
 *   → item 写 dispatch 链接（PR 由 worker 自己用 bot_items link 挂）。
 *
 * 非 git 工作区回退共享目录，`isolated=false`，UI 警告。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { auditLog } from './audit.js'

// ------------------------------------------------------------------ 类型

export type BotWorkerStatus = 'running' | 'done' | 'error' | 'stopped' | 'interrupted'

export interface BotWorker {
  id: string
  botId: string
  itemUid?: string
  title?: string
  sessionId: string
  /** worktree 目录；非 git 工作区为空。 */
  worktree?: string
  branch?: string
  /** 创建 worktree 时的源工作区（清理 worktree 用）。 */
  sourceCwd?: string
  /** worker 创建的 PR 链接（`bot.worker.linkPr` 写入）。 */
  prUrl?: string
  /** worktree 清理时间；清理后 worktree / branch 清空。 */
  cleanedAt?: number
  /** 是否真正隔离（git worktree 成功）。 */
  isolated: boolean
  status: BotWorkerStatus
  startedAt: number
  finishedAt?: number
  report?: string
  error?: string
  createdAt: number
  updatedAt: number
}

export interface BotWorkerHooks {
  workspacePath(botId: string): string | undefined
  homeDir(botId: string): string | undefined
  createWorktree(cwd: string, botFolder: string, ref: string): { path: string; branch: string } | undefined
  createSession(input: {
    botId: string
    botChatKind: 'worker'
    botItemId?: string
    cwd: string
    title: string
    /** B-3：bot 的预设 / 模型 / 权限档位（worker 会话也必须按 bot 配置走）。 */
    agentPreset?: string
    model?: { provider: string; model: string; reasoningEffort?: string }
    permissionMode?: string
  }): { sessionId: string }
  /** B-3：读 bot 记录（拿 agentPreset / model / permissionMode）。 */
  botOf?(botId: string): { agentPreset?: string; model?: { provider: string; model: string; reasoningEffort?: string }; permissionMode?: string } | undefined
  /** B-3：把 bot 的权限档位应用到会话。 */
  setAccessMode?(sessionId: string, mode: string): void
  prompt(sessionId: string, text: string): Promise<void> | void
  isRunning(sessionId: string): boolean
  finalText(sessionId: string): string | undefined
  cancel(sessionId: string): void
  homeChat(botId: string): string | undefined
  wake(sessionId: string, text: string): void
  linkItem?(itemUid: string, kind: 'dispatch' | 'pr', ref: string): void
  /** 清理 worktree 目录（`bot.worker.cleanup` 用）；失败静默。 */
  removeWorktree?(cwd: string, dir: string): void
}

/**
 * 轮询休眠。
 *
 * 注意：这里**不能** unref timer —— 验证脚本里 `isRunning` 可能一直为 true，
 * unref 会让 node 在测试还没跑完时就退出（顶层 await 未完成）。脚本侧用
 * 显式 `process.exit` 收尾；服务端由 HTTP listener 保持进程存活。
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ------------------------------------------------------------------ 服务

export class BotWorkerService {
  private readonly file = path.join(ensureDataDir(), 'bot-workers.json')
  private records: BotWorker[] = []

  private readonly waitTimeoutMs: number

  constructor(
    private readonly hooks: BotWorkerHooks,
    options?: { waitTimeoutMs?: number },
  ) {
    this.waitTimeoutMs =
      typeof options?.waitTimeoutMs === 'number' && options.waitTimeoutMs >= 10
        ? Math.floor(options.waitTimeoutMs)
        : 60 * 60_000
    this.load()
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { workers?: BotWorker[] }
      this.records = Array.isArray(parsed.workers) ? parsed.workers : []
      // 上次进程被强杀：running 的 worker 标 interrupted，UI 提供继续 / 停止。
      for (const worker of this.records) {
        if (worker.status === 'running') {
          worker.status = 'interrupted'
          worker.updatedAt = Date.now()
        }
      }
    } catch {
      this.records = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(
      this.file,
      JSON.stringify({ workers: this.records }),
      'bot-workers.json',
    )
  }

  private publish(worker: BotWorker): void {
    eventBus.publishMux('bot/worker-changed', {
      type: 'bot/worker-changed',
      botId: worker.botId,
      sessionId: worker.sessionId,
      status: worker.status,
    })
  }

  /** 从磁盘重建内存索引（备份恢复后）。 */
  reload(): void {
    this.records = []
    this.load()
  }

  list(botId?: string): { workers: BotWorker[] } {
    const rows = botId === undefined ? this.records : this.records.filter((item) => item.botId === botId)
    return { workers: [...rows].sort((left, right) => right.startedAt - left.startedAt) }
  }

  get(workerId: string): BotWorker {
    const found = this.records.find((item) => item.id === workerId)
    if (found === undefined) {
      throw new RpcFailure('worker-not-found', `worker "${workerId}" not found`, { workerId })
    }
    return found
  }

  start(input: {
    botId: string
    itemUid?: string
    prompt: string
    worktree?: boolean
    title?: string
  }): { worker: BotWorker } {
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (prompt.length === 0) throw new RpcFailure('bad-request', 'prompt is required', { issues: ['prompt'] })
    const workerPrompt = input.itemUid === undefined ? prompt : `[worker for item ${input.itemUid}]\n${prompt}`
    const cwd = this.hooks.workspacePath(input.botId) ?? this.hooks.homeDir(input.botId)
    if (cwd === undefined) throw new RpcFailure('bad-request', 'bot workspace is unavailable', { issues: ['workspace'] })
    const count = this.records.filter((item) => item.botId === input.botId).length + 1
    const now = Date.now()
    // B-6：ref 用 worker.id（唯一），不再用会随记录删除回退的 count；无 itemUid 也用 adhoc 前缀隔离。
    const id = `worker-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const ref = input.itemUid !== undefined ? `${input.itemUid}-${id}` : `adhoc-${id}`
    let worktree: string | undefined
    let branch: string | undefined
    let isolated = false
    if (input.worktree !== false) {
      const created = this.hooks.createWorktree(cwd, input.botId, ref)
      if (created !== undefined) {
        worktree = created.path
        branch = created.branch
        isolated = true
      }
    }
    const worker: BotWorker = {
      id,
      botId: input.botId,
      ...(input.itemUid === undefined ? {} : { itemUid: input.itemUid }),
      title: input.title ?? `Worker ${count}`,
      sessionId: '',
      ...(worktree === undefined ? {} : { worktree }),
      ...(branch === undefined ? {} : { branch }),
      sourceCwd: cwd,
      isolated,
      status: 'running',
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    }
    const bot = this.hooks.botOf?.(input.botId)
    const created = this.hooks.createSession({
      botId: input.botId,
      botChatKind: 'worker',
      ...(input.itemUid === undefined ? {} : { botItemId: input.itemUid }),
      cwd: worktree ?? cwd,
      title: input.title ?? `Worker ${count}`,
      ...(bot?.agentPreset === undefined ? {} : { agentPreset: bot.agentPreset }),
      ...(bot?.model === undefined ? {} : { model: bot.model }),
      ...(bot?.permissionMode === undefined ? {} : { permissionMode: bot.permissionMode }),
    })
    worker.sessionId = created.sessionId
    if (bot?.permissionMode !== undefined) {
      this.hooks.setAccessMode?.(created.sessionId, bot.permissionMode)
    }
    this.records.push(worker)
    this.persist()
    this.publish(worker)
    auditLog.record({
      type: 'bot.worker.started',
      actor: 'user',
      target: worker.id,
      outcome: 'ok',
      data: { botId: worker.botId, isolated: worker.isolated, itemUid: worker.itemUid },
    })
    void this.runWorker(worker, workerPrompt)
    return { worker }
  }

  private async runWorker(worker: BotWorker, prompt: string): Promise<void> {
    try {
      await this.hooks.prompt(worker.sessionId, prompt)
      await this.waitFor(worker.sessionId)
      // stop / 外部中断后不要再把状态覆盖成 done / error。
      if (worker.status === 'stopped' || worker.status === 'interrupted') return
      const report = this.hooks.finalText(worker.sessionId) ?? ''
      if (report.length === 0) {
        worker.status = 'error'
        worker.error = 'no worker output'
      } else {
        worker.status = 'done'
        worker.report = report
      }
      worker.finishedAt = Date.now()
      if (worker.itemUid !== undefined) {
        try {
          this.hooks.linkItem?.(worker.itemUid, 'dispatch', worker.sessionId)
        } catch (error) {
          console.warn(`[wexora-server] worker dispatch 链接失败（${worker.id}）：`, error)
        }
      }
      const home = this.hooks.homeChat(worker.botId)
      if (home !== undefined) {
        this.hooks.wake(home, `[worker finished] ${worker.title ?? worker.id}\n${report.slice(0, 2_000)}`)
      }
    } catch (error) {
      if (worker.status === 'stopped' || worker.status === 'interrupted') return
      worker.status = 'error'
      worker.finishedAt = Date.now()
      worker.error = error instanceof Error ? error.message : String(error)
    } finally {
      worker.updatedAt = Date.now()
      this.persist()
      this.publish(worker)
    }
  }

  private async waitFor(sessionId: string): Promise<void> {
    await sleep(100)
    const deadline = Date.now() + this.waitTimeoutMs
    while (Date.now() < deadline) {
      if (!this.hooks.isRunning(sessionId)) return
      await sleep(Math.min(250, Math.max(20, Math.floor(this.waitTimeoutMs / 4))))
    }
    // B-6：超时先把仍在跑的会话停掉，避免状态标 error 后 worker 继续写 worktree。
    try {
      this.hooks.cancel(sessionId)
    } catch (error) {
      console.warn(`[wexora-server] worker 超时取消失败（${sessionId}）：`, error)
    }
    throw new Error('worker turn timed out')
  }

  stop(workerId: string): { worker: BotWorker } {
    const worker = this.get(workerId)
    if (worker.status === 'running') {
      try {
        this.hooks.cancel(worker.sessionId)
      } catch (error) {
        console.warn(`[wexora-server] 停止 worker 会话失败（${worker.id}）：`, error)
      }
      worker.status = 'stopped'
      worker.finishedAt = Date.now()
      worker.updatedAt = Date.now()
      this.persist()
      this.publish(worker)
      auditLog.record({
        type: 'bot.worker.stopped',
        actor: 'user',
        target: worker.id,
        outcome: 'ok',
        data: { botId: worker.botId, sessionId: worker.sessionId },
      })
    }
    return { worker }
  }

  resume(workerId: string, prompt?: string): { worker: BotWorker } {
    const worker = this.get(workerId)
    if (worker.status === 'running') {
      throw new RpcFailure('bad-request', 'worker is already running', { issues: ['worker running'] })
    }
    const text = typeof prompt === 'string' && prompt.trim().length > 0
      ? prompt.trim()
      : worker.report ?? '继续完成刚才的工作。'
    worker.status = 'running'
    worker.error = undefined
    worker.finishedAt = undefined
    worker.updatedAt = Date.now()
    this.persist()
    this.publish(worker)
    auditLog.record({
      type: 'bot.worker.resumed',
      actor: 'user',
      target: worker.id,
      outcome: 'ok',
      data: { botId: worker.botId, sessionId: worker.sessionId },
    })
    void this.runWorker(worker, text)
    return { worker }
  }

  /**
   * 把 worker 创建的 PR 挂到 item（`kind: 'pr'`）并记录到 worker 上。
   *
   * worker 自己用 `gh pr create` 拿到 URL 后调用；UI 的「打开 PR」按钮
   * 读 `worker.prUrl`。没有 itemUid 的 worker 只记录 prUrl。
   */
  linkPr(workerId: string, url: string): { worker: BotWorker } {
    const worker = this.get(workerId)
    const target = typeof url === 'string' ? url.trim().slice(0, 2_000) : ''
    if (target.length === 0) {
      throw new RpcFailure('bad-request', 'PR url is required', { issues: ['url is required'] })
    }
    worker.prUrl = target
    worker.updatedAt = Date.now()
    if (worker.itemUid !== undefined) {
      try {
        this.hooks.linkItem?.(worker.itemUid, 'pr', target)
      } catch (error) {
        console.warn(`[wexora-server] worker PR 链接失败（${worker.id}）：`, error)
      }
    }
    this.persist()
    this.publish(worker)
    auditLog.record({
      type: 'bot.worker.pr-linked',
      actor: 'user',
      target: worker.id,
      outcome: 'ok',
      data: { botId: worker.botId, itemUid: worker.itemUid, url: target },
    })
    return { worker }
  }

  /** 清理 worktree 目录（默认保留供审阅；UI 的「清理」按钮走这里）。 */
  cleanup(workerId: string): { worker: BotWorker; removed: boolean } {
    const worker = this.get(workerId)
    const dir = worker.worktree
    if (dir === undefined || this.hooks.removeWorktree === undefined) {
      return { worker, removed: false }
    }
    try {
      this.hooks.removeWorktree(worker.sourceCwd ?? '', dir)
    } catch (error) {
      console.warn(`[wexora-server] 清理 worker worktree 失败（${worker.id}）：`, error)
    }
    worker.worktree = undefined
    worker.branch = undefined
    worker.isolated = false
    worker.cleanedAt = Date.now()
    worker.updatedAt = Date.now()
    this.persist()
    this.publish(worker)
    auditLog.record({
      type: 'bot.worker.cleaned',
      actor: 'user',
      target: worker.id,
      outcome: 'ok',
      data: { botId: worker.botId, dir },
    })
    return { worker, removed: true }
  }
}

