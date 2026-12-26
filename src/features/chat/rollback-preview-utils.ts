/**
 * 三选回退确认框的纯展示逻辑（清单第 3 项），独立成模块便于 node 单测。
 */

export type RollbackUiMode = 'conversation' | 'files' | 'both'

export interface RollbackPreviewArtifact {
  path: string
  status: 'added' | 'modified' | 'deleted'
}

export function formatRollbackTurnTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 产物在三种回退模式下对应的徽标颜色类别与文案 i18n key。 */
export function artifactImpactBadge(
  status: RollbackPreviewArtifact['status'],
  mode: RollbackUiMode,
): { kind: 'del' | 'add' | 'mod' | 'keep'; labelKey: string } {
  if (mode === 'conversation') {
    return { kind: 'keep', labelKey: 'artKeptOnConversationRewind' }
  }
  if (status === 'added') return { kind: 'del', labelKey: 'artDeleteOnFileRewind' }
  if (status === 'deleted') return { kind: 'add', labelKey: 'artRestoreOnFileRewind' }
  return { kind: 'mod', labelKey: 'artRevertOnFileRewind' }
}

/** 是否需要在文件回退前提示「快照轮次与目标轮不一致，会多还原中间轮改动」。 */
export function shouldWarnSnapshotTurn(preview: {
  filesAvailable: boolean
  turn: number
  snapshotTurn?: number
}): boolean {
  return preview.filesAvailable && preview.snapshotTurn !== undefined && preview.snapshotTurn !== preview.turn
}
