/**
 * 子智能体工具卡（`task` / `task_parallel` / `orchestrate`）。
 *
 * 终端、Diff、联网搜索等卡片由后端附带官方 `view` 交给 `GenericToolCard`；
 * 这里渲染官方没有的子智能体委派卡：
 *   - 保留官方 `DisclosureRow` 行头（与相邻工具行像素级对齐）；
 *   - 通过 `subagent.details`（自定义读面 RPC，2s 轻轮询）展示每个子智能体的
 *     角色、实时状态、模型、token / 耗时与最新进展文本；
 *   - 按 `parentToolCallId` 精确归属到本次 `tool/call`（多卡并发不串卡）；
 *   - 点角色标题或「打开子会话」直达子会话；运行中支持单个停止或整组停止。
 */
import { useT , translate } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc, openSessionById } from './rpc-bridge'
import { formatTokenCount } from './context-compact-utils'
import { usePoll } from '@/features/shared/use-poll'
import {
  childIdsFromResultText,
  childStatusBadge,
  filterDelegationChildren,
  formatDurationShort,
  overallDelegationState,
  summarizeArgs,
  type SubagentDetailItem,
} from './subagent-card-utils'

interface SubagentBlock {
  kind?: string
  callId?: string
  argsRaw?: string
  content?: unknown
  isError?: boolean
  call?: { name?: string; argsRaw?: string; id?: string } | null
}

interface SubagentCardProps {
  toolName?: string
  block?: SubagentBlock
  callId?: string
  sessionId?: string
}

function safeParse(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function resultTextOf(block: SubagentBlock | undefined): string {
  const content = block?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((item) => (item !== null && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : ''))
    .filter(Boolean)
    .join('\n')
}

const TOOL_TITLES: Record<string, string> = {
  task: 'subagent',
  task_parallel: 'parallelSubagents',
  orchestrate: 'multiAgentOrchestration',
}

const PREVIEW_CHARS = 280

export function SubagentToolCard({ toolName = 'task', block, callId, sessionId }: SubagentCardProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const running = block !== undefined && !('kind' in block)
  const text = resultTextOf(block)
  const args = safeParse(block?.call?.argsRaw ?? block?.argsRaw)
  const summary = summarizeArgs(toolName, args)
  const title = TOOL_TITLES[toolName] ? tUi(TOOL_TITLES[toolName]) : tUi('subagent')
  const myCallId = callId ?? block?.callId ?? (typeof block?.call?.id === 'string' ? block.call.id : undefined)
  const promptPreview = typeof args.prompt === 'string' ? args.prompt.trim().slice(0, 600) : ''

  const [explicitOpen, setExplicitOpen] = React.useState<boolean | null>(null)
  const [openError, setOpenError] = React.useState('')
  const [details, setDetails] = React.useState<SubagentDetailItem[]>([])
  const [optimisticStopped, setOptimisticStopped] = React.useState<ReadonlySet<string>>(new Set())
  const [fullTextIds, setFullTextIds] = React.useState<Record<string, boolean>>({})
  const [busyGroup, setBusyGroup] = React.useState(false)
  const open = explicitOpen ?? running

  const detailsEnabled = sessionId !== undefined && sessionId.length > 0 && (open || running)
  const fetchDetails = React.useCallback(async () => {
    const raw = (await callRpc('subagent.details', { parentSessionId: sessionId })) as
      | { items?: SubagentDetailItem[] }
      | undefined
    return Array.isArray(raw?.items) ? raw.items : undefined
  }, [sessionId])
  // U-14：运行中的子任务详情走共享中枢（2s 周期），非运行态仅拉一次。
  const detailsPoll = usePoll(`subagent-details:${sessionId ?? ''}`, fetchDetails, 2_000, {
    enabled: detailsEnabled && running,
  })
  React.useEffect(() => {
    if (detailsPoll.data !== undefined) setDetails(detailsPoll.data)
  }, [detailsPoll.data])
  React.useEffect(() => {
    if (!detailsEnabled || running) return undefined
    let cancelled = false
    fetchDetails()
      .then((items) => {
        if (!cancelled && items !== undefined) setDetails(items)
      })
      .catch(() => {
        /* 旧后端无此 RPC 或会话已删除：回落结果原文视图 */
      })
    return () => {
      cancelled = true
    }
  }, [detailsEnabled, running, fetchDetails])

  // 子任务确认结束后清理乐观停止标记，避免后续同 id 复用时残留（id 不复用，仅防御）。
  React.useEffect(() => {
    if (optimisticStopped.size === 0) return
    const stillPending = [...optimisticStopped].some((id) =>
      details.some((d) => d.childSessionId === id && d.status === 'running' && d.activity === 'running'),
    )
    if (!stillPending) setOptimisticStopped(new Set())
  }, [details, optimisticStopped])

  if (block === undefined) return null

  const children = filterDelegationChildren(details, {
    callId: myCallId,
    toolName,
    resultText: text,
    ...(typeof args.prompt === 'string' ? { promptPreview: args.prompt } : {}),
  })
  const hasChildren = children.length > 0
  const overall = overallDelegationState(running, block?.isError === true, children, text, optimisticStopped)
  const failed = overall.state === 'error'
  const isAborted = overall.state === 'aborted'
  const runningIds = children
    .filter((item) => childStatusBadge(item, optimisticStopped.has(item.childSessionId)).tone === 'running')
    .map((item) => item.childSessionId)
  const totalTokens = children.reduce((sum, item) => sum + (item.tokens || 0), 0)
  const fallbackChildIds = !hasChildren && !running ? childIdsFromResultText(text) : []

  const openChild = (id: string): void => {
    const ok = openSessionById(id)
    if (!ok) setOpenError('会话切换桥尚未就绪')
    else setOpenError('')
  }

  const stopOne = async (childSessionId: string): Promise<void> => {
    if (sessionId === undefined || optimisticStopped.has(childSessionId)) return
    setOptimisticStopped((prev) => new Set([...prev, childSessionId]))
    try {
      await callRpc('subagent.interrupt', {
        parentSessionId: sessionId,
        childSessionId,
        mode: 'continuable',
      })
    } catch {
      /* 已在收尾：下一轮轮询会同步真实状态 */
    }
  }

  const stopMany = async (): Promise<void> => {
    if (sessionId === undefined || busyGroup || runningIds.length === 0) return
    setBusyGroup(true)
    setOptimisticStopped((prev) => new Set([...prev, ...runningIds]))
    try {
      await callRpc('subagent.interruptMany', { parentSessionId: sessionId, childSessionIds: runningIds })
    } catch {
      /* 下一轮轮询对齐 */
    } finally {
      setBusyGroup(false)
    }
  }

  return (
    <div className="wx-subagent-native" data-state={overall.state} data-wx-delegation-card>
      <P.DisclosureRow
        icon={<P.IconAgentPresetOutline16 size={14} />}
        title={title}
        open={open}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={() => setExplicitOpen(!open)}
        collapsedContent={
          <span className="wx-dsummary-wrap">
            <span className="wx-dsep" aria-hidden="true" />
            <span className="wx-dsummary">{summary}</span>
            <span className="wx-dsummary-sub" data-error={failed || undefined} data-running={running || undefined}>
              · {overall.label}
            </span>
          </span>
        }
      />

      {open && (
        <div className="wx-subagent-native__body">
          {hasChildren ? (
            <>
              <div className="wx-subteam__bar">
                <span className="wx-subteam__barinfo">
                  {summary.length > 0 ? `${summary} · ` : ''}
                  {children.length} {tUi('subagents')}{totalTokens > 0 ? ` · 共 ${formatTokenCount(totalTokens)} tokens` : ''}
                </span>
                {runningIds.length > 0 && (
                  <button
                    type="button"
                    className="wx-subagent-card__open wx-subteam__stopbtn"
                    disabled={busyGroup}
                    onClick={(event) => {
                      event.stopPropagation()
                      void stopMany()
                    }}
                  >
                    {busyGroup ? tUi('stopping') : runningIds.length === children.length ? tUi('stopAll') : tUi('stopRunning')}
                  </button>
                )}
              </div>

              {children.map((item) => {
                const badge = childStatusBadge(item, optimisticStopped.has(item.childSessionId))
                const roleTitle = item.role.length > 0 ? item.role : translate(WEXORA_CHAT_NS, 'subagent')
                const expanded = fullTextIds[item.childSessionId] === true
                const bodyText = item.text.trim().length > 0 ? item.text.trim() : item.finalText.trim()
                const tooLong = bodyText.length > PREVIEW_CHARS
                const shown = expanded || !tooLong ? bodyText : `${bodyText.slice(0, PREVIEW_CHARS)}…`
                const isRunningNow = badge.tone === 'running'

                return (
                  <div key={item.childSessionId} className="wx-subteam__item" data-state={badge.tone} data-child-id={item.childSessionId}>
                    <div className="wx-subteam__row">
                      <span className="wx-subteam__dot" data-tone={badge.tone} aria-hidden="true" />
                      <button
                        type="button"
                        className="wx-subteam__role"
                        title={tUi('openChildSessionP0', { p0: (item.childSessionId) })}
                        onClick={(event) => {
                          event.stopPropagation()
                          openChild(item.childSessionId)
                        }}
                      >
                        {roleTitle}
                      </button>
                      <span className="wx-subteam__status" data-tone={badge.tone}>
                        {badge.label}
                      </span>
                      <span className="wx-subteam__spacer" />
                      {item.model.length > 0 && <span className="wx-subteam__meta">{item.model}</span>}
                      {item.tokens > 0 && <span className="wx-subteam__meta">{formatTokenCount(item.tokens)} tok</span>}
                      <span className="wx-subteam__meta">{formatDurationShort(item.durationMs)}</span>
                    </div>

                    {item.label.length > 0 && roleTitle !== item.label && (
                      <div className="wx-subteam__taskline">{item.label}</div>
                    )}

                    {(bodyText.length > 0 || isRunningNow) && (
                      <div className="wx-subteam__text" data-running={isRunningNow || undefined}>
                        {shown.length > 0 ? shown : tUi('preparingContextAndStarting')}
                      </div>
                    )}

                    <div className="wx-subteam__actions">
                      {tooLong && (
                        <button
                          type="button"
                          className="wx-subagent-card__open"
                          onClick={(event) => {
                            event.stopPropagation()
                            setFullTextIds((prev) => ({ ...prev, [item.childSessionId]: !expanded }))
                          }}
                        >
                          {expanded ? tUi('collapse') : tUi('showFullText')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="wx-subagent-card__open"
                        onClick={(event) => {
                          event.stopPropagation()
                          openChild(item.childSessionId)
                        }}
                      >
                        {tUi('openChildSession')}</button>
                      {isRunningNow && (
                        <button
                          type="button"
                          className="wx-subagent-card__open wx-subteam__stopbtn"
                          onClick={(event) => {
                            event.stopPropagation()
                            void stopOne(item.childSessionId)
                          }}
                        >
                          {tUi('stop')}</button>
                      )}
                    </div>
                  </div>
                )
              })}
            </>
          ) : (
            <>
              {summary.length > 0 && summary !== promptPreview && <div className="wx-subagent-card__meta">{tUi('task')}{summary}</div>}
              {promptPreview.length > 0 && <div className="wx-subagent-card__prompt">{promptPreview}</div>}
              {running && !isAborted && (
                <div className="wx-subteam__text" data-running="true">{tUi('spawningSubagentAndWaitingFor')}</div>
              )}
              {!running && text.length > 0 && (
                <div className="wx-subagent-card__output" data-error={failed || undefined}>
                  {text.length > 6000 ? `${text.slice(0, 6000)}\n…（结果过长已截断显示）` : text}
                </div>
              )}
              {fallbackChildIds.length > 0 && (
                <div className="wx-subagent-card__children">
                  {fallbackChildIds.map((id) => (
                    <button
                      key={id}
                      type="button"
                      className="wx-subagent-card__open"
                      onClick={(event) => {
                        event.stopPropagation()
                        openChild(id)
                      }}
                    >
                      {tUi('openChildSession2')}{' '}{id.slice(-6)}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          {openError.length > 0 && <span className="wx-subagent-card__error">{openError}</span>}
        </div>
      )}
    </div>
  )
}

/** 注册官方未覆盖的子智能体工具视图（不与 ui-tool 的 write/edit/bash 等注册冲突）。 */
export function registerWexoraToolViews(ctx: Context): void {
  ctx.slots.inject('tool.call.toolview', () => {
    const dispose: Array<() => void> = []
    for (const key of ['task', 'task_parallel', 'orchestrate']) {
      dispose.push(
        ctx.slots.register(
          {
            name: 'tool.call.toolview',
            key,
            inject: (sessionId: string) => ({ sessionId }),
          },
          SubagentToolCard as never,
        ),
      )
    }
    return () => {
      for (const fn of dispose) fn()
    }
  })
}
