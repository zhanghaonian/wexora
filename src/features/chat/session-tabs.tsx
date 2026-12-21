/**
 * 会话多标签（P8-10）。
 *
 * 维护一组打开的会话 id（localStorage），点标签切换当前会话；
 * 「+」新建会话并打开。分屏未做（dsh 0.1.1 渲染器是单会话）。
 */
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'

interface SessionsLike {
  list?: {
    getSnapshot(): { items?: Array<{ sessionId?: string; title?: string }>; current?: string }
    subscribe(listener: () => void): () => void
  }
  open?(id: string): void
}

interface ConnectionLike {
  rpc?: { call(channel: string, endpoint: string, payload: unknown): Promise<unknown> }
}

const KEY = 'wexora-open-tabs'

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

export function SessionTabs(props: { ctx: Context }): React.ReactNode {
  const { ctx } = props
  const sessions = ctx.get('sessions') as unknown as SessionsLike | undefined
  const connection = ctx.get('connection') as unknown as ConnectionLike | undefined
  const [tabs, setTabs] = React.useState<string[]>(() => readTabs())
  const [current, setCurrent] = React.useState<string | undefined>(() => sessions?.list?.getSnapshot().current)
  const [titles, setTitles] = React.useState<Record<string, string>>({})

  React.useEffect(() => {
    if (sessions === undefined || sessions.list === undefined) return undefined
    const list = sessions.list
    const sync = (): void => {
      const snapshot = list.getSnapshot()
      setCurrent(snapshot?.current)
      const next: Record<string, string> = {}
      for (const item of snapshot?.items ?? []) {
        if (item.sessionId !== undefined) next[item.sessionId] = item.title ?? item.sessionId
      }
      setTitles(next)
    }
    sync()
    return list.subscribe(sync)
  }, [sessions])

  React.useEffect(() => {
    writeTabs(tabs)
  }, [tabs])

  const open = (id: string): void => {
    sessions?.open?.(id)
    setTabs((currentTabs) => (currentTabs.includes(id) ? currentTabs : [...currentTabs, id]))
  }

  const create = (): void => {
    if (connection?.rpc === undefined) return
    void connection.rpc
      .call('/api', 'session.create', {})
      .then((response: unknown) => {
        const value = response as { ok?: boolean; value?: { sessionId?: string } }
        const id = value?.value?.sessionId
        if (id !== undefined) open(id)
      })
      .catch((error: unknown) => console.warn('[wexora] 新建会话失败：', error))
  }

  const close = (id: string): void => {
    setTabs((currentTabs) => currentTabs.filter((item) => item !== id))
  }

  if (tabs.length === 0 && current === undefined) return null

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        padding: '0 10px',
        height: 32,
        borderBottom: '1px solid var(--wx-border-l2)',
        background: 'var(--wx-bg-layer-1)',
        overflowX: 'auto',
      }}
      role="tablist"
      aria-label="会话标签"
    >
      {tabs.map((id) => (
        <div
          key={id}
          role="tab"
          aria-selected={id === current}
          onClick={() => open(id)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            height: 24,
            padding: '0 8px',
            borderRadius: 6,
            cursor: 'pointer',
            maxWidth: 180,
            background: id === current ? 'var(--wx-bg-layer-3)' : 'transparent',
            color: id === current ? 'var(--wx-label-primary)' : 'var(--wx-label-tertiary)',
            fontSize: 12,
            whiteSpace: 'nowrap',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{titles[id] ?? id}</span>
          <button
            type="button"
            aria-label={`关闭 ${titles[id] ?? id}`}
            onClick={(event) => {
              event.stopPropagation()
              close(id)
            }}
            style={{ border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, fontSize: 12 }}
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        aria-label="新建会话"
        onClick={create}
        style={{
          width: 24,
          height: 24,
          borderRadius: 6,
          border: '1px solid var(--wx-border-l2)',
          background: 'transparent',
          color: 'var(--wx-label-secondary)',
          cursor: 'pointer',
          fontSize: 14,
          lineHeight: '20px',
        }}
      >
        +
      </button>
    </div>
  )
}
