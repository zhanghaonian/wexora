/**
 * B1：Queue / Steer 状态带的纯展示逻辑（与 DOM 解耦，便于单测）。
 */

export interface SteerStatusInfo {
  kind: 'steering' | 'queue-hint'
  text: string
}

export function describeSteerStatus(
  running: boolean,
  queuedCount: number,
  steeringCount: number,
): SteerStatusInfo | null {
  if (steeringCount > 0) {
    return {
      kind: 'steering',
      text: `${steeringCount} 条插话已就绪，将在当前工具完成后送达（不打断正在执行的任务）`,
    }
  }
  if (running && queuedCount > 0) {
    return {
      kind: 'queue-hint',
      text: 'Enter 排队到下一轮 · Ctrl+Enter 插话到当前工具后',
    }
  }
  return null
}
