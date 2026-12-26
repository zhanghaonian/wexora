/**
 * B3：Needs Me 待处理收件箱（侧栏顶部、工作区列表上方）。
 *
 * - 数据源：`needsMe.list` RPC 聚合后端真实未决的提问与审批（刷新 / 重连后不丢）；
 * - 更新：3s 轻轮询（页面隐藏时暂停）+ 窗口聚焦 + `wexora:needs-me-changed` 即时刷新；
 * - 交互：点击行切到对应会话并滚动高亮目标卡片；行内支持「跳过」提问、「拒绝」审批；
 * - 零待办时不渲染任何内容，侧栏保持原有干净布局。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import { callRpc, openSessionById } from './rpc-bridge'
import { closePage } from '@/features/pages/store'
import {
  formatWaitingAge,
  needsMeBadge,
  needsMeSummary,
  normalizeNeedsMeItems,
  type NeedsMeItem,
} from './needs-me-utils'
import { NEEDS_ME_CHANGED_EVENT, notifyNeedsMeChanged } from './question-card'
import { usePoll } from '@/features/shared/use-poll'
import { sharedPollHub } from '@/features/shared/poll-hub'

const COLLAPSE_KEY = 'wexora:needs-me-collapsed'

export interface NeedsMePanelProps {
  fetchItems?: () => Promise<NeedsMeItem[]>
  /** 覆盖跳转动作（测试 / 预览用）；默认切会话并定位高亮卡片。 */
  onJump?: (item: NeedsMeItem) => void
}

function defaultFetchItems(): Promise<NeedsMeItem[]> {
  return callRpc('needsMe.list', {}).then((raw) => {
    const rows = (raw as { items?: NeedsMeItem[] } | null | undefined)?.items
    return normalizeNeedsMeItems(Array.isArray(rows) ? rows : [])
  })
}

export function NeedsMePanel({ fetchItems, onJump }: NeedsMePanelProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const load = React.useMemo(() => fetchItems ?? defaultFetchItems, [fetchItems])
  const [items, setItems] = React.useState<NeedsMeItem[]>([])
  const [busyKey, setBusyKey] = React.useState<string | null>(null)
  const [collapsed, setCollapsed] = React.useState<boolean>(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === '1'
    } catch {
      return false
    }
  })
  const timersRef = React.useRef<Set<number>>(new Set())

  const NEEDS_ME_KEY = 'chat:needs-me'
  const needsMePoll = usePoll(
    NEEDS_ME_KEY,
    async () => normalizeNeedsMeItems(await load()),
    3_000,
  )
  const refresh = React.useCallback(async (): Promise<void> => {
    sharedPollHub.invalidate(NEEDS_ME_KEY)
  }, [])
  React.useEffect(() => {
    if (needsMePoll.revision > 0 && needsMePoll.data !== undefined) setItems(needsMePoll.data)
  }, [needsMePoll.revision, needsMePoll.data])

  React.useEffect(() => {
    const timers = timersRef.current
    const onVisible = (): void => {
      if (!document.hidden) sharedPollHub.invalidate(NEEDS_ME_KEY)
    }
    window.addEventListener('focus', onVisible)
    window.addEventListener(NEEDS_ME_CHANGED_EVENT, onVisible)
    return () => {
      window.removeEventListener('focus', onVisible)
      window.removeEventListener(NEEDS_ME_CHANGED_EVENT, onVisible)
      timers.forEach((id) => window.clearTimeout(id))
      timers.clear()
    }
  }, [])

  const toggleCollapsed = (): void => {
    const next = !collapsed
    setCollapsed(next)
    try {
      localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0')
    } catch {
      /* ignore */
    }
  }

  const removeLocal = (key: string): void => {
    setItems((prev) => prev.filter((item) => item.key !== key))
  }

  const skipQuestion = async (item: Extract<NeedsMeItem, { kind: 'question' }>): Promise<void> => {
    if (busyKey !== null) return
    setBusyKey(item.key)
    try {
      await callRpc('question.skip', { sessionId: item.sessionId, rpcId: item.rpcId })
      removeLocal(item.key)
      notifyNeedsMeChanged()
    } catch {
      void refresh()
    } finally {
      setBusyKey(null)
    }
  }

  const rejectApproval = async (item: Extract<NeedsMeItem, { kind: 'approval' }>): Promise<void> => {
    if (busyKey !== null) return
    setBusyKey(item.key)
    try {
      await callRpc('approval.cancel', { sessionId: item.sessionId, approvalId: item.approvalId })
      removeLocal(item.key)
      notifyNeedsMeChanged()
    } catch {
      void refresh()
    } finally {
      setBusyKey(null)
    }
  }

  const focusInDom = (item: NeedsMeItem, attempt: number): void => {
    if (attempt > 16) return
    let target: HTMLElement | null = null
    if (item.kind === 'question') {
      target = document.querySelector<HTMLElement>(
        `[data-wx-question-card][data-q-rpc-id="${CSS.escape(item.rpcId)}"]`,
      )
    } else {
      target = document.querySelector<HTMLElement>('.wx-approval')
    }
    if (target === null) {
      target = document.querySelector<HTMLElement>('[data-slot="conversation.composer"]')
    }
    if (target === null) {
      const timer = window.setTimeout(() => {
        timersRef.current.delete(timer)
        focusInDom(item, attempt + 1)
      }, 150)
      timersRef.current.add(timer)
      return
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target.classList.remove('wx-needs-flash')
    // 强制重排让连续点击同一卡片也能重新播放高亮动画。
    void target.offsetWidth
    target.classList.add('wx-needs-flash')
    const clearTimer = window.setTimeout(() => {
      timersRef.current.delete(clearTimer)
      target?.classList.remove('wx-needs-flash')
    }, 2000)
    timersRef.current.add(clearTimer)
  }

  const jump = (item: NeedsMeItem): void => {
    if (onJump !== undefined) {
      onJump(item)
      return
    }
    closePage()
    openSessionById(item.sessionId)
    focusInDom(item, 0)
  }

  if (items.length === 0) return null

  const now = Date.now()
  return (
    <div className="wx-needs" data-wx-needs-me>
      <button
        type="button"
        className="wx-needs__head"
        aria-expanded={!collapsed}
        onClick={toggleCollapsed}
      >
        <span className="wx-needs__pulse" aria-hidden="true" />
        <span className="wx-needs__title">{tUi('needsMe')}</span>
        <span className="wx-needs__count">{items.length}</span>
        <span className="wx-needs__spacer" />
        <span className="wx-needs__chev">{collapsed ? tUi('expand2') : tUi('collapse')}</span>
      </button>

      {!collapsed && (
        <div className="wx-needs__list">
          {items.map((item) => {
            const badge = needsMeBadge(item)
            return (
              <div key={item.key} className="wx-needs__row" data-needs-key={item.key}>
                <button
                  type="button"
                  className="wx-needs__main"
                  title={tUi('jumpToSessionAndFocus')}
                  onClick={() => jump(item)}
                >
                  <span className="wx-needs__line1">
                    <span className="wx-needs__badge" data-tone={badge.tone}>{badge.label}</span>
                    <span className="wx-needs__session">{item.sessionTitle}</span>
                    <span className="wx-needs__age">{formatWaitingAge(item.createdAt, now)}</span>
                  </span>
                  <span className="wx-needs__summary">{needsMeSummary(item)}</span>
                </button>
                <div className="wx-needs__actions">
                  {item.kind === 'question' ? (
                    <button
                      type="button"
                      className="wx-needs__mini"
                      disabled={busyKey === item.key}
                      onClick={() => void skipQuestion(item)}
                    >
                      {tUi('skip')}</button>
                  ) : (
                    <button
                      type="button"
                      className="wx-needs__mini"
                      disabled={busyKey === item.key}
                      onClick={() => void rejectApproval(item)}
                    >
                      {tUi('reject')}</button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function NeedsMeInbox(): React.JSX.Element | null {
  const [host, setHost] = React.useState<HTMLElement | null>(null)

  React.useEffect(() => {
    let hostEl: HTMLElement | null = null
    const ensure = (): void => {
      const region = document.querySelector('[class*="regionArea"]')
      const parent = region?.parentElement
      if (region == null || parent == null) return
      if (hostEl === null || !hostEl.isConnected) {
        hostEl = document.createElement('div')
        hostEl.className = 'wexora-needs-me-host'
        parent.insertBefore(hostEl, region)
      }
      const collapsed =
        document.querySelector('[data-sidebar-collapsed]') !== null ||
        Boolean(parent.closest('[class*="collapsed"]'))
      hostEl.setAttribute('data-collapsed', collapsed ? '1' : '0')
      setHost((prev) => (prev === hostEl ? prev : hostEl))
    }

    ensure()
    const observer = new MutationObserver(ensure)
    observer.observe(document.body, { childList: true, subtree: true })
    // U-14：去掉常驻 1500ms 轮询定时器，DOM 变化由 MutationObserver 增量处理。
    return () => {
      observer.disconnect()
      hostEl?.remove()
      hostEl = null
    }
  }, [])

  return host === null ? null : createPortal(<NeedsMePanel />, host)
}
