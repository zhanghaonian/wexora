/**
 * 输入框工具行里的 Agent 预设选择器。
 *
 * 空会话已有框架自带的 hero 预设选择器（conversation.hero.agentPreset），
 * 这里只补已有消息状态：点按钮弹出预设列表，选中后调用 agentPreset.select
 * 切换当前会话的预设。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'

export const inject = ['slots', 'connection'] as const

interface RpcCall {
  (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown>
}

interface ConnectionLike {
  rpc?: { call: RpcCall }
}

interface ZoneSession {
  sessionId?: string
  blank?: boolean
}

interface PresetButtonProps {
  session?: ZoneSession
  connection?: ConnectionLike
}

interface PresetEntry {
  id: string
  name?: string
  description?: string
  isDefault?: boolean
  broken?: string
}

function callRpc<T>(method: string, payload: unknown): Promise<T | undefined> {
  if (typeof fetch === 'undefined') return Promise.resolve(undefined)
  return fetch(`/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: `${method}-${Date.now()}`, method, payload }),
  })
    .then((response) => response.json())
    .then((body: unknown) => {
      const record = body as { result?: { ok?: boolean; value?: T } } | undefined
      return record?.result?.ok === true ? record.result.value : undefined
    })
    .catch(() => undefined)
}

export function PresetButton({ session, connection }: PresetButtonProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const [presets, setPresets] = React.useState<readonly PresetEntry[]>([])
  const [current, setCurrent] = React.useState<string>('')
  const [open, setOpen] = React.useState(false)
  const [anchor, setAnchor] = React.useState<{ left: number; bottom: number } | null>(null)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)

  React.useEffect(() => {
    let alive = true
    void callRpc<{ presets?: PresetEntry[] }>('agentPreset.list', {}).then((value) => {
      if (!alive || value?.presets === undefined) return
      setPresets(value.presets)
      const preferred = value.presets.find((entry) => entry.isDefault) ?? value.presets[0]
      setCurrent((previous) => (previous.length > 0 ? previous : preferred?.id ?? ''))
    })
    return () => {
      alive = false
    }
  }, [connection])

  // 空会话用框架自带的 hero 选择器，避免重复。
  // 注意：这个早退必须在所有 hooks 之后，否则会违反 Rules of Hooks。
  if (session?.blank === true) return null

  const currentName = presets.find((entry) => entry.id === current)?.name ?? current ?? '默认助手'

  const select = (id: string): void => {
    const previous = current
    setCurrent(id)
    setOpen(false)
    if (session?.sessionId === undefined) return
    void callRpc('agentPreset.select', { sessionId: session.sessionId, agentPreset: id }).catch(() => {
      // 非空会话预设已锁定（agent-preset-locked）时后端会拒绝：回滚乐观 UI，保持与后端一致。
      setCurrent(previous)
    })
  }

  const toggle = (): void => {
    if (!open) {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect !== undefined) {
        setAnchor({ left: rect.left, bottom: window.innerHeight - rect.top + 6 })
      }
    }
    setOpen((value) => !value)
  }

  return (
    <div className="wx-preset">
      <button
        ref={triggerRef}
        type="button"
        className="wx-preset__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        title={tUi('agentPreset')}
        onClick={toggle}
      >
        <P.IconAgentPresetOutline16 size={14} />
        <span className="wx-preset__label">{currentName}</span>
        <P.IconChevronDownOutline14 size={12} />
      </button>
      {open && anchor !== null && typeof document !== 'undefined'
        ? createPortal(
            <div className="wx-preset__menu" role="menu" style={{ left: anchor.left, bottom: anchor.bottom }}>
              {presets.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitem"
                  className="wx-preset__item"
                  data-active={entry.id === current || undefined}
                  onClick={() => select(entry.id)}
                >
                  <span className="wx-preset__itemName">{entry.name ?? entry.id}</span>
                  {entry.description !== undefined ? (
                    <span className="wx-preset__itemDesc">{entry.description}</span>
                  ) : null}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}

export function apply(ctx: Context): void {
  const connection = ctx.get('connection') as ConnectionLike | undefined
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'wexora-preset-button',
        order: -6,
        inject: () => ({ connection }),
      },
      PresetButton as never,
    ),
  )
}
