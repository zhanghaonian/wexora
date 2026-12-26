/**
 * 全局通知监听（不再依赖「用户恰好打开了 Approvals 标签页」才通知）。
 *
 * 数据源：
 *   - `sessions.list` 实时快照：捕获会话 `running: true → false` 的完成边沿；
 *     若会话正处于审批 / 提问等待或来自子智能体子会话，则不当作普通回合完成播报；
 *   - `needsMe.list` 共享轮询（`background: true`，窗口最小化/隐藏时仍跑）：
 *     捕获新出现的审批与提问，点击通知直达对应会话并聚焦卡片；
 *   - 首次快照只建立基线，避免启动后把历史未决事项一次性轰炸出来；
 *   - 跨窗口去重由主进程 `NotificationDeduper` 按稳定 `key` 兜底。
 */
import type { Context } from '@deepseek-ai/cordis'
import { translate } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import { normalizeNeedsMeItems, needsMeSummary, type NeedsMeItem } from './needs-me-utils'
import { ensureNotificationSettingsSync, notifyIfBackground } from './notify'
import { callRpc } from './rpc-bridge'
import { sharedPollHub } from '../shared/poll-hub'

export const NOTIFICATION_NEEDS_ME_KEY = 'chat:needs-me'

export interface SessionSummaryLike {
  id: string
  title?: string
  displayTitle?: string
  running?: boolean
  blank?: boolean
  origin?: string
  parentId?: string
  pendingInteraction?: string
  updatedAt?: number
}

export interface RunningCompletionDraft {
  kind: 'turnComplete'
  key: string
  sessionId: string
  sessionTitle: string
}

export interface PendingNotificationDraft {
  kind: 'approval' | 'question'
  key: string
  sessionId: string
  sessionTitle: string
  detail: string
}

export class NotificationEventTracker {
  private readonly runningById = new Map<string, boolean>()
  private runningInitialized = false

  private readonly knownPending = new Set<string>()
  private pendingInitialized = false

  constructor(private readonly now: () => number = () => Date.now()) {}

  ingestRunning(
    summaries: readonly SessionSummaryLike[],
    blockedSessionIds: ReadonlySet<string> = new Set(),
  ): RunningCompletionDraft[] {
    const nextIds = new Set<string>()
    const drafts: RunningCompletionDraft[] = []
    const baselineOnly = !this.runningInitialized

    for (const summary of summaries) {
      if (summary === null || typeof summary !== 'object' || typeof summary.id !== 'string' || summary.id.length === 0) continue
      nextIds.add(summary.id)
      const running = summary.running === true
      const wasRunning = this.runningById.get(summary.id) ?? false
      this.runningById.set(summary.id, running)
      if (baselineOnly) continue
      if (
        wasRunning &&
        !running &&
        summary.blank !== true &&
        summary.origin !== 'subagent' &&
        summary.parentId === undefined &&
        summary.pendingInteraction === undefined &&
        !blockedSessionIds.has(summary.id)
      ) {
        const marker = typeof summary.updatedAt === 'number' && Number.isFinite(summary.updatedAt)
          ? summary.updatedAt
          : Math.floor(this.now() / 60_000)
        drafts.push({
          kind: 'turnComplete',
          key: `turn-complete:${summary.id}:${marker}`,
          sessionId: summary.id,
          sessionTitle: sessionLabel(summary),
        })
      }
    }

    for (const id of [...this.runningById.keys()]) {
      if (!nextIds.has(id)) this.runningById.delete(id)
    }
    this.runningInitialized = true
    return drafts
  }

  ingestPending(items: readonly NeedsMeItem[]): PendingNotificationDraft[] {
    const nextKeys = new Set<string>()
    const drafts: PendingNotificationDraft[] = []
    const baselineOnly = !this.pendingInitialized

    for (const item of items) {
      if (item === null || typeof item !== 'object' || typeof item.key !== 'string' || item.key.length === 0) continue
      nextKeys.add(item.key)
      if (baselineOnly || this.knownPending.has(item.key)) continue
      drafts.push({
        kind: item.kind,
        key: item.key,
        sessionId: item.sessionId,
        sessionTitle: item.sessionTitle.trim().length > 0 ? item.sessionTitle : item.sessionId,
        detail: needsMeSummary(item),
      })
    }

    this.knownPending.clear()
    for (const key of nextKeys) this.knownPending.add(key)
    this.pendingInitialized = true
    return drafts
  }
}

function sessionLabel(summary: SessionSummaryLike): string {
  const display = summary.displayTitle?.trim()
  if (display) return display
  const title = summary.title?.trim()
  return title && title.length > 0 ? title : summary.id
}

interface SessionsListLike {
  getSnapshot?: () => { byId?: Record<string, SessionSummaryLike> }
  subscribe?: (listener: () => void) => () => void
}

/** 启动当前窗口的全局通知监听；返回清理函数。 */
export function startNotificationMonitor(ctx: Context): () => void {
  ensureNotificationSettingsSync()
  const tracker = new NotificationEventTracker()
  let blockedSessionIds: ReadonlySet<string> = new Set()
  let disposed = false

  const sessionsService = ctx.get('sessions') as { list?: SessionsListLike } | undefined
  const listStore = sessionsService?.list
  const syncRunning = (): void => {
    if (disposed || listStore?.getSnapshot === undefined) return
    const snapshot = listStore.getSnapshot()
    const summaries = Object.values(snapshot?.byId ?? {})
    for (const draft of tracker.ingestRunning(summaries, blockedSessionIds)) {
      void notifyIfBackground({
        title: translate(WEXORA_CHAT_NS, 'notifyTurnCompleteTitle'),
        body: translate(WEXORA_CHAT_NS, 'notifyTurnCompleteBody', { title: draft.sessionTitle }),
        category: 'turnComplete',
        key: draft.key,
        sessionId: draft.sessionId,
        action: { type: 'session', sessionId: draft.sessionId },
      })
    }
  }
  const offSessions = listStore?.subscribe?.(syncRunning) ?? (() => undefined)

  const fetchNeedsMe = async (): Promise<NeedsMeItem[]> => {
    const raw = await callRpc('needsMe.list', {})
    const rows = (raw as { items?: NeedsMeItem[] } | null | undefined)?.items
    return normalizeNeedsMeItems(Array.isArray(rows) ? rows : [])
  }

  const offPoll = sharedPollHub.subscribe(
    NOTIFICATION_NEEDS_ME_KEY,
    fetchNeedsMe,
    3_000,
    () => {
      if (disposed) return
      const snapshot = sharedPollHub.getSnapshot<NeedsMeItem[]>(NOTIFICATION_NEEDS_ME_KEY)
      if (snapshot.data === undefined) return
      blockedSessionIds = new Set(snapshot.data.map((item) => item.sessionId))
      try {
        void window.wexora?.setAttentionCount?.(snapshot.data.length)
      } catch {
        /* 壳桥不可用时忽略 */
      }
      for (const draft of tracker.ingestPending(snapshot.data)) {
        const titleKey = draft.kind === 'approval' ? 'notifyApprovalTitle' : 'notifyQuestionTitle'
        void notifyIfBackground({
          title: translate(WEXORA_CHAT_NS, titleKey),
          body: `${draft.sessionTitle} · ${draft.detail}`,
          category: draft.kind,
          key: draft.key,
          sessionId: draft.sessionId,
          action: { type: 'session', sessionId: draft.sessionId },
        })
      }
    },
    { background: true },
  )

  return () => {
    disposed = true
    offSessions()
    offPoll()
    try {
      void window.wexora?.setAttentionCount?.(0)
    } catch {
      /* ignore */
    }
  }
}
