/**
 * Wexora 会话访问模式（composer 三档菜单）的 cordis 客户端插件。
 *
 * 对齐 0.2.3 的访问模式菜单：composer 输入框内的 chip，点开是三档
 *   - 仅可查看（read-only）
 *   - 工作区内修改（workspace-write）
 *   - 完全权限（danger-full-access）
 * 当前项带 ✓，每项有图标；菜单 portal 到 body，Esc / 点外由 primitives Menu
 * 自身关闭。
 *
 * 位置：挂在 `conversation.input.left`（输入框底部工具行，紧邻官方
 * PermissionSelect 的 modes 行）。Wexora host 不提供框架的 `permissions`
 * 投影，所以这里自绘 chip，但档位值与官方 PermissionSelect 的选项值一致，
 * 后端语义一一对应。
 *
 * 数据面：`session.accessMode.get` / `session.accessMode.set`（见
 * server/src/methods.ts）。默认「工作区内修改」，写 / 执行 / 联网走审批；
 * 用户可显式切到「完全权限」。
 */

import { useT , translate } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'

/** cordis 服务依赖（服务名，不是包名）。 */
export const inject = ['slots', 'connection'] as const

/** 与框架 PermissionSelect 的选项值一致。 */
export type AccessMode = 'read-only' | 'workspace-write' | 'danger-full-access'

const DEFAULT_MODE: AccessMode = 'workspace-write'

function isAccessMode(value: unknown): value is AccessMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

interface RpcCall {
  (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown>
}

interface ConnectionLike {
  rpc?: { call: RpcCall }
}

/** `conversation.input.left` 的 owner share（ConversationRoot 传下的 zone）。 */
interface ZoneSession {
  sessionId?: string
}

interface AccessModeProps {
  session?: ZoneSession
  connection?: ConnectionLike
}

/** 完全权限的盾牌图标（复刻框架 PermissionSelect 的 shieldOutline 路径）。 */
function ShieldIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8.20554 0.899994L14.7901 3.36857V7.01026C14.7901 12 11.0466 14.2103 8.20554 15.3C5.36446 14.2103 1.62012 12 1.62012 7.01026V3.36857L8.20554 0.899994Z"
        stroke="currentColor"
        strokeWidth="1.31831"
        strokeLinejoin="round"
      />
      <path d="M9.10094 4.5V8.75939H7.59888V4.5H9.10094Z" fill="currentColor" />
      <path d="M9.10094 9.8114V11.5H7.59888V9.8114H9.10094Z" fill="currentColor" />
    </svg>
  )
}

const MODES: ReadonlyArray<{ value: AccessMode; label: string; icon: React.ReactNode }> = [
  { value: 'read-only', label: 'readOnly', icon: <P.IconBrowseOutline16 size={14} /> },
  { value: 'workspace-write', label: 'workspaceWrite', icon: <P.IconEditOutline16 size={14} /> },
  { value: 'danger-full-access', label: 'fullAccess', icon: <ShieldIcon /> },
]

function labelOf(mode: AccessMode): string {
  return translate(WEXORA_CHAT_NS, MODES.find((entry) => entry.value === mode)?.label ?? 'workspaceWrite')
}

function iconOf(mode: AccessMode): React.ReactNode {
  return MODES.find((entry) => entry.value === mode)?.icon ?? <P.IconEditOutline16 size={14} />
}

/** 读一次当前会话的访问模式；失败 / 未设置回落到默认（工作区内修改）。 */
function readMode(connection: ConnectionLike | undefined, sessionId: string): Promise<AccessMode | undefined> {
  const rpc = connection?.rpc
  if (rpc === undefined) return Promise.resolve(undefined)
  return Promise.resolve()
    .then(() => rpc.call('/api', 'session.accessMode.get', { sessionId }))
    .then((response: unknown) => {
      const record = response as { ok?: boolean; value?: { mode?: unknown } } | undefined
      const mode = record?.ok === true ? record.value?.mode : undefined
      return isAccessMode(mode) ? mode : undefined
    })
    .catch(() => undefined)
}

export function AccessModeChip({ session, connection }: AccessModeProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const sessionId = session?.sessionId
  const [mode, setMode] = React.useState<AccessMode>(DEFAULT_MODE)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  // P3-45：切到「完全权限」前弹风险确认，勾选后才允许提交。
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const [acknowledged, setAcknowledged] = React.useState(false)

  React.useEffect(() => {
    if (!sessionId) return
    let alive = true
    setMode(DEFAULT_MODE)
    void readMode(connection, sessionId).then((next) => {
      if (alive && next !== undefined) setMode(next)
    })
    return () => {
      alive = false
    }
  }, [sessionId, connection])

  if (!sessionId) return null

  const select = (next: AccessMode): void => {
    setOpen(false)
    if (next === mode) return
    // P3-45：完全权限先确认，不直接提交。
    if (next === 'danger-full-access') {
      setAcknowledged(false)
      setConfirmOpen(true)
      return
    }
    applyMode(next)
  }

  const applyMode = (next: AccessMode): void => {
    const rpc = connection?.rpc
    if (rpc === undefined) return
    setBusy(true)
    void Promise.resolve()
      .then(() => rpc.call('/api', 'session.accessMode.set', { sessionId, mode: next }))
      .then((response: unknown) => {
        const record = response as { ok?: boolean } | undefined
        if (record?.ok === true) setMode(next)
      })
      .catch(() => undefined)
      .finally(() => setBusy(false))
  }

  return (
    <span className="wx-access-mode" data-access-mode={mode}>
      <P.Menu
        open={open}
        onClose={() => setOpen(false)}
        items={MODES.map((entry) => ({ id: entry.value, label: tUi(entry.label), icon: entry.icon }))}
        selectedId={mode}
        onSelect={(id: string) => select(id as AccessMode)}
        align="start"
        side="top"
        portal
        anchor={
          <button
            type="button"
            className="wx-access-mode__trigger"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={tUi('accessModeCurrentlyP0', { p0: (labelOf(mode)) })}
            disabled={busy}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="wx-access-mode__icon" aria-hidden="true">
              {iconOf(mode)}
            </span>
            <span className="wx-access-mode__label">{labelOf(mode)}</span>
            <span className="wx-access-mode__chevron" aria-hidden="true">
              <P.IconChevronDownOutline14 size={14} />
            </span>
          </button>
        }
      />
      <P.RiskConfirmation
        open={confirmOpen}
        title={tUi('switchToFullAccess')}
        description={tUi('fullAccessSkipsToolApprovals')}
        acknowledgeLabel={translate(WEXORA_CHAT_NS, 'iUnderstandTheRisksSwitch')}
        cancelLabel={translate(WEXORA_CHAT_NS, 'cancel2')}
        confirmLabel={translate(WEXORA_CHAT_NS, 'switchToFullAccess2')}
        acknowledged={acknowledged}
        onAcknowledgedChange={setAcknowledged}
        onCancel={() => {
          setConfirmOpen(false)
          setAcknowledged(false)
        }}
        onConfirm={() => {
          setConfirmOpen(false)
          setAcknowledged(false)
          applyMode('danger-full-access')
        }}
      />
    </span>
  )
}

export function apply(ctx: Context): void {
  const connection = ctx.get('connection') as ConnectionLike | undefined

  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'wexora-access-mode',
        order: -10,
        inject: () => ({ connection }),
      },
      AccessModeChip as never,
    ),
  )
}
