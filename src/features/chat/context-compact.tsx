/**
 * 上下文占用明细弹层 + 一键 /compact。
 *
 * 官方 `ContextMeter`（圆环）已挂在发送键旁，本控件紧挨其左：
 * - 常规态是一枚 28×28 的内敛图标钮（不重复显示一个百分比数字）；
 * - 占用 ≥ 75% 时变成浅底「压缩」提醒 chip；
 * - 点开弹出与官方面板同 token 的明细层：分项构成（系统提示 / 工具定义 / 历史 / 输入）、
 *   自动压缩线说明，以及主按钮「一键压缩（/compact）」调 `session.compact`。
 * - `/compact` 斜杠命令本身已由后端 `chatProtocol.ts` 的 `commands/list` + `commands/execute` 支持。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc } from './rpc-bridge'
import {
  formatTokenCount,
  normalizeBreakdownRows,
  occupancyPercent,
  pressureReading,
  type PressureLike,
  type UsageLike,
} from './context-compact-utils'

interface ContextCompactProps {
  sessionId: string
  useProjection?: (key: string) => unknown
  useSession?: <T,>(selector: (state: { running?: boolean }) => T) => T
}

const fallbackUseSession: NonNullable<ContextCompactProps['useSession']> = (selector) =>
  selector({ running: false })

interface PressureBreakdownLike {
  systemTokens?: number
  toolsTokens?: number
  messageTokens?: number
}

const fallbackUseProjection = (_key: string): unknown => undefined

export function ContextCompactControl(props: ContextCompactProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const { sessionId, useProjection } = props
  // E-11：hook 必须无条件调用（缺省 useProjection 用返回 undefined 的兜底 hook）。
  const useProjHook = useProjection ?? fallbackUseProjection
  const pressure = useProjHook('contextPressure') as PressureLike | undefined
  const officialBreakdown =
    useProjHook('contextBreakdown') as PressureBreakdownLike | undefined

  const useS = props.useSession ?? fallbackUseSession
  const running = useS((state) => Boolean(state.running))
  const [open, setOpen] = React.useState(false)
  const [usage, setUsage] = React.useState<UsageLike | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const rootRef = React.useRef<HTMLDivElement | null>(null)

  const fetchUsage = React.useCallback(async (): Promise<UsageLike | null> => {
    try {
      const raw = (await callRpc('session.contextUsage', { sessionId })) as { usage?: UsageLike } | undefined
      const u = raw?.usage ?? null
      setUsage(u)
      return u
    } catch {
      return null
    }
  }, [sessionId])

  React.useEffect(() => {
    if (!open) return undefined
    void fetchUsage()
    const onDown = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, fetchUsage])

  const liveReading = pressureReading(pressure)
  const usedTokens = usage?.usedTokens ?? liveReading?.usedTokens ?? 0
  const contextWindow = usage?.window ?? liveReading?.contextWindow ?? 0
  const percent = occupancyPercent(usedTokens, contextWindow)
  const hasReading = contextWindow > 0 || usage !== null
  const rows = normalizeBreakdownRows(usage?.breakdown, officialBreakdown)
  const highPressure = percent >= 75

  const runCompact = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = (await callRpc('session.compact', { sessionId })) as {
        summary?: string
        before?: number
      }
      const before = result?.before ?? 0
      const summaryChars = result?.summary?.length ?? 0
      setNotice(
        before > 0
          ? `已把 ${before} 条历史折叠为摘要（${summaryChars} 字），并已保存回滚检查点。`
          : '当前没有可压缩的历史上下文。',
      )
      await fetchUsage()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="wx-ctx" ref={rootRef}>
      <button
        type="button"
        className={highPressure ? 'wx-ctx__trigger wx-ctx__trigger--warn' : 'wx-ctx__trigger'}
        title={tUi('viewContextBreakdownCompactNow')}
        aria-label={tUi('contextUsageCompaction')}
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v)
          setNotice('')
          setError('')
        }}
      >
        {highPressure ? (
          <span className="wx-ctx__chiptext">{tUi('compact2')}</span>
        ) : (
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" aria-hidden="true">
            <path
              d="M6.2 2.2v3.4H2.8M13.2 9.8H9.8v4M3.1 6.2l2.6-2.6M9.6 12.4l2.5-2.5"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </button>

      {open && (
        <div className="wx-ctx__panel" role="dialog" aria-label={tUi('contextUsageDetails')}>
          <div className="wx-ctx__head">
            <span className="wx-ctx__title">{tUi('contextUsage2')}</span>
            <span className="wx-ctx__percent">{hasReading ? `${percent}%` : '—'}</span>
          </div>
          <div className="wx-ctx__figures">
            {formatTokenCount(usedTokens)} / {contextWindow > 0 ? formatTokenCount(contextWindow) : '—'} tokens
            {usage?.estimated !== false && <span className="wx-ctx__est">{tUi('estimated')}</span>}
          </div>

          <div className="wx-ctx__bar" aria-hidden="true">
            {rows.map((row) => {
              const basis = usedTokens > 0 ? usedTokens : rows.reduce((s, r) => s + r.tokens, 0)
              const width = basis > 0 ? Math.min(100, (row.tokens / basis) * 100) : 0
              return (
                <span
                  key={row.kind}
                  className="wx-ctx__seg"
                  style={{ width: `${width}%`, background: row.color }}
                />
              )
            })}
          </div>

          <dl className="wx-ctx__rows">
            {rows.length === 0 && <div className="wx-ctx__empty">{tUi('perCategoryUsageAppearsAfter')}</div>}
            {rows.map((row) => (
              <div key={row.kind} className="wx-ctx__row">
                <dt>
                  <span className="wx-ctx__swatch" style={{ background: row.color }} aria-hidden="true" />
                  {row.label}
                </dt>
                <dd>{formatTokenCount(row.tokens)}</dd>
              </div>
            ))}
          </dl>

          {usage?.compactAt !== undefined && (
            <div className="wx-ctx__threshold">{tUi('autoCompactsAtAbout')}{' '}{formatTokenCount(usage.compactAt)} {tUi('tokens')}</div>
          )}
          <div className="wx-ctx__tip">{tUi('compactionOnlyFoldsModelContext')}</div>

          {notice.length > 0 && <div className="wx-ctx__notice">{notice}</div>}
          {error.length > 0 && <div className="wx-ctx__error">{error}</div>}

          <div className="wx-ctx__foot">
            <P.Button variant="primary" disabled={busy || running} onClick={() => void runCompact()}>
              {busy ? tUi('compacting') : tUi('compactNowCompact')}
            </P.Button>
          </div>
          {running && <div className="wx-ctx__tip">{tUi('aTurnIsRunningYou')}</div>}
        </div>
      )}
    </div>
  )
}

export function registerContextCompact(ctx: Context): void {
  ctx.slots.inject('conversation.input.right', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.right',
        id: 'wexora-context-compact',
        order: 90,
        inject: (sessionId: string) => ({ sessionId }),
      },
      ContextCompactControl as never,
    ),
  )
}
