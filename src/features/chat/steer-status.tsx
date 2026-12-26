/**
 * B1：输入卡下方的轻量插话状态提示。
 *
 * - 待注入插话本体直接复用官方 `session/queue` 的 `placement:'steering'` 气泡
 *   （会话流末尾的用户气泡，注入时由持久 `user/message` 无缝替换），不自绘重复气泡；
 * - 这里只在有插话待注入、或运行中有排队消息时，在 StatsLine 同排区域补一行 11px
 *   环境提示，让「Queue 下一轮 / Steer 当前工具边界」的语义对普通用户可见。
 */

import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { describeSteerStatus } from './steer-status-utils'

interface SteerSessionSlice {
  running?: boolean
  queue?: ReadonlyArray<{ placement?: string }>
}

type UseSessionHook = <T,>(selector: (state: SteerSessionSlice) => T) => T

interface SteerStatusProps {
  useSession?: UseSessionHook
}

const FALLBACK_STATE: SteerSessionSlice = { running: false, queue: [] }
const fallbackUseSession: UseSessionHook = (selector) => selector(FALLBACK_STATE)

export function SteerStatusLine({ useSession }: SteerStatusProps): React.JSX.Element | null {
  const useS = useSession ?? fallbackUseSession
  const running = useS((state) => Boolean(state.running))
  const queue = useS((state) => state.queue)

  const info = React.useMemo(() => {
    const rows = queue ?? []
    let queuedCount = 0
    let steeringCount = 0
    for (const row of rows) {
      if (row.placement === 'queued') queuedCount += 1
      else if (row.placement === 'steering') steeringCount += 1
    }
    return describeSteerStatus(running, queuedCount, steeringCount)
  }, [queue, running])

  if (info === null) return null
  return (
    <div className={`wx-steer-dock wx-steer-dock--${info.kind}`} data-wx-steer-dock={info.kind}>
      <span className="wx-steer-dock__dot" aria-hidden="true" />
      <span className="wx-steer-dock__text">{info.text}</span>
    </div>
  )
}

export function registerSteerStatus(ctx: Context): void {
  ctx.slots.inject('conversation.composer.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer.dock',
        id: 'wexora-steer-status',
        order: 5,
      },
      SteerStatusLine as never,
    ),
  )
}
