import { describe, expect, it } from 'vitest'
import {
  artifactImpactBadge,
  formatRollbackTurnTime,
  shouldWarnSnapshotTurn,
} from '../rollback-preview-utils'

describe('回退确认框纯展示逻辑', () => {
  it('产物徽标：对话回退全部标磁盘保留，含文件回退按增/删/改映射', () => {
    expect(artifactImpactBadge('added', 'conversation')).toEqual({
      kind: 'keep',
      labelKey: 'artKeptOnConversationRewind',
    })
    expect(artifactImpactBadge('added', 'both')).toEqual({
      kind: 'del',
      labelKey: 'artDeleteOnFileRewind',
    })
    expect(artifactImpactBadge('deleted', 'files').kind).toBe('add')
    expect(artifactImpactBadge('modified', 'files').kind).toBe('mod')
  })

  it('快照轮次不一致时预警，一致或无快照时不预警', () => {
    expect(shouldWarnSnapshotTurn({ filesAvailable: true, turn: 3, snapshotTurn: 1 })).toBe(true)
    expect(shouldWarnSnapshotTurn({ filesAvailable: true, turn: 3, snapshotTurn: 3 })).toBe(false)
    expect(shouldWarnSnapshotTurn({ filesAvailable: false, turn: 3, snapshotTurn: 1 })).toBe(false)
  })

  it('formatRollbackTurnTime 输出 HH:mm 或空串', () => {
    const ts = new Date('2026-12-25T09:05:00').getTime()
    expect(formatRollbackTurnTime(ts)).toBe('09:05')
    expect(formatRollbackTurnTime(0)).toBe('')
  })
})
