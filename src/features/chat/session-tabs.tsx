/**
 * 会话多标签（P3-4）。
 *
 * 维护一组打开的会话 id（localStorage），点标签切换当前会话；「+」新建会话。
 * 不依赖 cordis ctx：会话列表走 `session.list` RPC，切换走 `rpc-bridge`
 * 注入的 `sessions.open`，因此可以直接挂在 `ChatDomain` 下。
 *
 * 分屏不在这一层做（框架的 conversation 渲染器是单会话）；右栏的分屏见
 * `right-panel-store`。
 */
import React from 'react'
import { callRpc, getOpenSessionBridge } from './rpc-bridge'
import { getCurrentSession, subscribeRightPanel } from '@/features/preview/right-panel-store'

const KEY = 'wexora-open-tabs'

interface SessionSummary {
  sessionId: string
  title?: string
  running?: boolean
  state?: 'idle' | 'running' | 'waiting-approval' | 'stopped' | 'error'
}

/** P3-44：状态点颜色。running 用主色，waiting-approval 用警示色，error 用错误色。 */
function stateColor(state: SessionSummary['state'], running: boolean | undefined): string | undefined {
  if (state === 'waiting-approval') return 'var(--wx-warn, #d97706)'
  if (state === 'error') return 'var(--wx-error, #dc2626)'
  if (state === 'stopped') return 'var(--wx-label-tertiary)'
  if (running === true || state === 'running') return 'var(--wx-success, #16a34a)'
  return undefined
}

function readTabs(): string[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw === null) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function writeTabs(tabs: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(tabs))
  } catch {
    /* ignore */
  }
}

export function SessionTabs(): React.ReactNode {
  const [tabs, setTabs] = React.useState<string[]>(() => readTabs())
  const [current, setCurrent] = React.useState<string | undefined>(() => getCurrentSession())
  const [titles, setTitles] = React.useState<Record<string, string>>({})
  const [states, setStates] = React.useState<Record<string, Pick<SessionSummary, 'running' | 'state'>>>({})

  // 当前会话由框架驱动：右栏 store 的 currentSession 会跟着变。
  React.useEffect(() => subscribeRightPanel(() => setCurrent(getCurrentSession())), [])

  // 标题 / 状态：打开的标签变化时拉一次，之后每 5s 轮询（P3-44：运行中 /
  // 等待审批的状态要实时反映到标签上）。
  React.useEffect(() => {
    if (tabs.length === 0) return undefined
    let alive = true
    const load = (): void => {
      void callRpc('session.list', {})
        .then((result) => {
          if (!alive) return
          const items = (result as { items?: SessionSummary[] } | undefined)?.items
          if (!Array.isArray(items)) return
          const nextTitles: Record<string, string> = {}
          const nextStates: Record<string, Pick<SessionSummary, 'running' | 'state'>> = {}
          for (const item of items) {
            if (typeof item.sessionId !== 'string') continue
            nextTitles[item.sessionId] = item.title ?? item.sessionId
            nextStates[item.sessionId] = { running: item.running, state: item.state }
          }
          setTitles(nextTitles)
          setStates(nextStates)
        })
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, 5_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [tabs.length])

  // 当前会话不在标签里时自动加进来（用户从侧栏切了会话）。
  React.useEffect(() => {
    if (current === undefined || tabs.includes(current)) return
    const next = [...tabs, current]
    setTabs(next)
    writeTabs(next)
  }, [current, tabs])

  const close = (id: string): void => {
    const next = tabs.filter((item) => item !== id)
    setTabs(next)
    writeTabs(next)
  }

  const open = (id: string): void => {
    const openSession = getOpenSessionBridge()
    if (openSession !== undefined) openSession(id)
  }

  if (tabs.length === 0) return null

  return (
    <div
      role="tablist"
      aria-label="打开的会话"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        padding: '0 8px',
        height: 32,
        overflowX: 'auto',
        borderBottom: '1px solid var(--wx-border, rgba(127,127,127,0.2))',
        background: 'var(--wx-bg-base)',
      }}
    >
      {tabs.map((id) => {
        const active = id === current
        const status = states[id]
        const dot = stateColor(status?.state, status?.running)
        return (
          <div
            key={id}
            role="tab"
            aria-selected={active}
            title={titles[id] ?? id}
            onClick={() => open(id)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              maxWidth: 180,
              padding: '0 8px',
              height: 26,
              borderRadius: 6,
              background: active ? 'var(--wx-interactive-bg-hover, rgba(127,127,127,0.16))' : 'transparent',
              color: active ? 'var(--wx-label-primary)' : 'var(--wx-label-secondary)',
              cursor: 'pointer',
              flex: 'none',
            }}
          >
            {dot === undefined ? null : (
              <span
                aria-hidden="true"
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background: dot,
                  flex: 'none',
                }}
              />
            )}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
              {titles[id] ?? id}
            </span>
            <button
              type="button"
              aria-label={`关闭 ${titles[id] ?? id}`}
              onClick={(event) => {
                event.stopPropagation()
                close(id)
              }}
              style={{
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
                padding: 0,
                fontSize: 12,
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </div>
        )
      })}
    </div>
  )
}