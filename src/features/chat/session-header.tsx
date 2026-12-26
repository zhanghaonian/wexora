/**
 * 会话头 / PTC 模式 chip（P8-11）。
 *
 * dsh 0.1.1 客户端没有 0.2.3 的会话头，这里自绘一条：
 * 标题 + 模型 + PTC 模式 chip + 新建会话 / 设置按钮。
 * PTC 模式复用 `session.accessMode.get/set`（与 composer 的访问模式同一份状态）。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'

type Mode = 'read-only' | 'workspace-write' | 'danger-full-access'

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

const MODE_LABEL: Record<Mode, string> = {
  'read-only': 'readOnly',
  'workspace-write': 'workspaceWrite',
  'danger-full-access': 'fullAccess',
}

const MODE_COLOR: Record<Mode, string> = {
  'read-only': 'var(--wx-label-tertiary)',
  'workspace-write': 'var(--wx-state-business-primary)',
  'danger-full-access': 'var(--wx-error)',
}

export function SessionHeader(props: { ctx: Context }): React.ReactNode {
  const tUi = useT(WEXORA_CHAT_NS);
  const { ctx } = props
  const sessions = ctx.get('sessions') as unknown as SessionsLike | undefined
  const connection = ctx.get('connection') as unknown as ConnectionLike | undefined
  const [current, setCurrent] = React.useState<string | undefined>(() => sessions?.list?.getSnapshot().current)
  const [title, setTitle] = React.useState('')
  const [mode, setMode] = React.useState<Mode>('workspace-write')
  const [model, setModel] = React.useState('')

  React.useEffect(() => {
    if (sessions === undefined || sessions.list === undefined) return undefined
    const list = sessions.list
    const sync = (): void => {
      const snapshot = list.getSnapshot()
      const id = snapshot?.current
      setCurrent(id)
      const item = snapshot?.items?.find((row) => row.sessionId === id)
      setTitle(item?.title ?? '')
    }
    sync()
    return list.subscribe(sync)
  }, [sessions])

  React.useEffect(() => {
    if (current === undefined || connection?.rpc === undefined) return
    let alive = true
    void connection.rpc
      .call('/api', 'session.models', { sessionId: current })
      .then((response: unknown) => {
        if (!alive) return
        const value = response as { ok?: boolean; value?: { selected?: { provider?: string; model?: string } } }
        const selected = value?.value?.selected
        if (selected?.model !== undefined) setModel(selected.model)
      })
      .catch(() => undefined)
    void connection.rpc
      .call('/api', 'session.accessMode.get', { sessionId: current })
      .then((response: unknown) => {
        if (!alive) return
        const value = response as { ok?: boolean; value?: { mode?: string } }
        if (value?.value?.mode === 'read-only' || value?.value?.mode === 'workspace-write' || value?.value?.mode === 'danger-full-access') {
          setMode(value.value.mode)
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [current, connection])

  const cycle = (): void => {
    if (current === undefined || connection?.rpc === undefined) return
    const order: Mode[] = ['read-only', 'workspace-write', 'danger-full-access']
    const next = order[(order.indexOf(mode) + 1) % order.length] as Mode
    setMode(next)
    void connection.rpc.call('/api', 'session.accessMode.set', { sessionId: current, mode: next }).catch(() => undefined)
  }

  const create = (): void => {
    if (connection?.rpc === undefined) return
    void connection.rpc
      .call('/api', 'session.create', {})
      .then((response: unknown) => {
        const value = response as { ok?: boolean; value?: { sessionId?: string } }
        const id = value?.value?.sessionId
        if (id !== undefined) sessions?.open?.(id)
      })
      .catch(() => undefined)
  }

  if (current === undefined) return null

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        height: 34,
        padding: '0 12px',
        borderBottom: '1px solid var(--wx-border-l2)',
        background: 'var(--wx-bg-base)',
      }}
      role="banner"
      aria-label={tUi('sessionHeader')}
    >
      <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 320 }}>
        {title || current}
      </span>
      {model.length > 0 && (
        <span style={{ fontSize: 11, color: 'var(--wx-label-tertiary)' }}>{model}</span>
      )}
      <button
        type="button"
        onClick={cycle}
        aria-label={tUi('accessModeP0ClickTo', { p0: tUi(MODE_LABEL[mode]) })}
        style={{
          height: 22,
          padding: '0 8px',
          borderRadius: 999,
          border: '1px solid var(--wx-border-l2)',
          background: 'transparent',
          color: MODE_COLOR[mode],
          cursor: 'pointer',
          fontSize: 11,
        }}
      >
        {tUi(MODE_LABEL[mode])}
      </button>
      <span style={{ flex: 1 }} />
      <button
        type="button"
        onClick={create}
        style={{
          height: 24,
          padding: '0 8px',
          borderRadius: 6,
          border: '1px solid var(--wx-border-l2)',
          background: 'transparent',
          color: 'var(--wx-label-secondary)',
          cursor: 'pointer',
          fontSize: 12,
        }}
      >
        {tUi('newChat')}</button>
    </div>
  )
}
