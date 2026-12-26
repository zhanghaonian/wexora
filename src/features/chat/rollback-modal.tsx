/**
 * A1：三选回退确认弹窗（Checkpoint 回退范围预览）。
 *
 * 点击用户消息「回退到此」打开：先拉 `session.rollbackPreview` 展示会被移除的对话轮次、
 * 工具调用次数，以及按回合文件快照会恢复 / 删除的文件列表，再由用户选择：
 *   1. 仅回退对话（conversation）；
 *   2. 仅回退文件（files，对话记录保留）；
 *   3. 对话与文件一起回退（both）。
 * 确认时带 `expectedSessionSeq` 做预览后新消息一致性校验，防止误截断刚到达的新输出。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc, resyncSession } from './rpc-bridge'
import { invalidateProduced } from '@/features/preview/produced'
import { clearTurnChangesCache } from './turn-changes-card'
import {
  artifactImpactBadge,
  formatRollbackTurnTime,
  shouldWarnSnapshotTurn,
} from './rollback-preview-utils'

interface RemovedTurnItem {
  turn: number
  seq: number
  time: number
  text: string
}

interface RollbackPreviewData {
  sessionId: string
  seq: number
  sessionSeq: number
  cutoffSeq: number
  exclusive: boolean
  turn: number
  userPromptPreview: string
  removed: { userMessages: number; assistantMessages: number; toolCalls: number; turns: number }
  removedTurns?: RemovedTurnItem[]
  filesAvailable: boolean
  filesReason?: string
  snapshotTurn?: number
  snapshotRef?: string
  changedFiles: Array<{ path: string; status: 'added' | 'modified' | 'deleted' }>
  artifacts?: Array<{ path: string; status: 'added' | 'modified' | 'deleted' }>
}

export type RollbackMode = 'conversation' | 'files' | 'both'

export function RollbackModal(props: {
  sessionId: string
  seq: number
  exclusive?: boolean
  onClose: () => void
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { sessionId, seq, onClose } = props
  const exclusive = props.exclusive !== false
  const [preview, setPreview] = React.useState<RollbackPreviewData | null>(null)
  const [loadError, setLoadError] = React.useState('')
  const [mode, setMode] = React.useState<RollbackMode>('conversation')
  const modeTouched = React.useRef(false)
  const [busy, setBusy] = React.useState(false)
  const [runError, setRunError] = React.useState('')

  const [previewEpoch, setPreviewEpoch] = React.useState(0)

  React.useEffect(() => {
    let alive = true
    setLoadError('')
    callRpc('session.rollbackPreview', { sessionId, seq, exclusive })
      .then((res) => {
        if (!alive) return
        const data = res as RollbackPreviewData
        setPreview(data)
        setRunError('')
        if (!modeTouched.current) setMode(data.filesAvailable ? 'both' : 'conversation')
      })
      .catch((err: unknown) => {
        if (alive) setLoadError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [sessionId, seq, exclusive, previewEpoch])

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, onClose])

  const chooseMode = (next: RollbackMode): void => {
    modeTouched.current = true
    setMode(next)
    setRunError('')
  }

  const run = async (): Promise<void> => {
    if (preview === null || busy) return
    setBusy(true)
    setRunError('')
    try {
      await callRpc('session.rollbackScoped', {
        sessionId,
        seq,
        exclusive,
        mode,
        expectedSessionSeq: preview.sessionSeq,
      })
      // 回退后主动失效交付物与回合 Diff 缓存（文件回退同样改变磁盘产物），并通知大纲全量重载。
      invalidateProduced(sessionId)
      clearTurnChangesCache(sessionId)
      window.dispatchEvent(new CustomEvent('wexora:session-rolled-back', { detail: { sessionId, mode } }))
      if (mode !== 'files') {
        await resyncSession(sessionId)
        window.setTimeout(() => void resyncSession(sessionId), 600)
      }
      onClose()
    } catch (err) {
      setRunError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  const filesLabel = (status: 'added' | 'modified' | 'deleted'): { text: string; kind: string } =>
    status === 'added'
      ? { text: translate(WEXORA_CHAT_NS, 'willBeDeleted'), kind: 'del' }
      : status === 'deleted'
        ? { text: translate(WEXORA_CHAT_NS, 'willBeRestored'), kind: 'add' }
        : { text: translate(WEXORA_CHAT_NS, 'willBeReverted'), kind: 'mod' }

  return createPortal(
    <div
      className="wx-a1-mask"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div className="wx-a1-modal" role="dialog" aria-modal="true" aria-label={tUi('rewindToBeforeThisMessage')}>
        <div className="wx-a1-modal__head">
          <span className="wx-a1-modal__title">{tUi('rewindToBeforeThisMessage')}</span>
          <button type="button" className="wx-a1-iconbtn" aria-label={tUi('close')} disabled={busy} onClick={onClose}>
            <P.IconCloseOutline16 />
          </button>
        </div>

        <div className="wx-a1-modal__body">
          {preview?.userPromptPreview ? (
            <div className="wx-a1-quote" title={preview.userPromptPreview}>
              {preview.userPromptPreview}
            </div>
          ) : null}

          {loadError.length > 0 && (
            <div className="wx-a1-error wx-a1-error--withaction">
              <span>{tUi('previewFailedToLoad')}{loadError}</span>
              <button type="button" className="wx-editor-btn" onClick={() => setPreviewEpoch((n) => n + 1)}>
                {tUi('retryPreview')}
              </button>
            </div>
          )}
          {preview === null && loadError.length === 0 && <div className="wx-a1-loading">{tUi('analyzingRewindImpact')}</div>}

          <div className="wx-a1-options">
            <label className="wx-a1-option" data-selected={mode === 'conversation' || undefined}>
              <input
                type="radio"
                name="wx-rollback-mode"
                checked={mode === 'conversation'}
                disabled={preview === null || busy}
                onChange={() => chooseMode('conversation')}
              />
              <span className="wx-a1-option__text">
                <span className="wx-a1-option__title">{tUi('conversationOnly')}</span>
                <span className="wx-a1-option__desc">
                  {preview !== null
                    ? `移除之后的 ${preview.removed.userMessages} 条提问、${preview.removed.assistantMessages} 段回复与 ${preview.removed.toolCalls} 次工具调用；文件保持现状。`
                    : tUi('truncatesSessionMessagesAndModel')}
                </span>
              </span>
            </label>

            <label className="wx-a1-option" data-selected={mode === 'files' || undefined} data-disabled={preview !== null && !preview.filesAvailable || undefined}>
              <input
                type="radio"
                name="wx-rollback-mode"
                checked={mode === 'files'}
                disabled={preview === null || !preview.filesAvailable || busy}
                onChange={() => chooseMode('files')}
              />
              <span className="wx-a1-option__text">
                <span className="wx-a1-option__title">{tUi('filesOnly')}</span>
                <span className="wx-a1-option__desc">
                  {preview === null
                    ? tUi('restoresFilesToTheirSnapshot')
                    : preview.filesAvailable
                      ? `按第 ${preview.snapshotTurn ?? preview.turn} 轮前的文件快照恢复工作区（${preview.changedFiles.length} 个文件有差异）；对话记录保留。`
                      : preview.filesReason ?? tUi('noFileSnapshotAvailable')}
                </span>
              </span>
            </label>

            <label className="wx-a1-option" data-selected={mode === 'both' || undefined} data-disabled={preview !== null && !preview.filesAvailable || undefined}>
              <input
                type="radio"
                name="wx-rollback-mode"
                checked={mode === 'both'}
                disabled={preview === null || !preview.filesAvailable || busy}
                onChange={() => chooseMode('both')}
              />
              <span className="wx-a1-option__text">
                <span className="wx-a1-option__title">{tUi('rewindBothConversationAndFiles')}</span>
                <span className="wx-a1-option__desc">{tUi('restoresStateBeforeThisMessage')}</span>
              </span>
            </label>
          </div>

          {/* 将移除的具体对话轮次明细（清单第 3 项：列出之后的对话轮次） */}
          {mode !== 'files' && preview !== null && (preview.removedTurns?.length ?? 0) > 0 && (
            <div className="wx-a1-turns">
              <div className="wx-a1-turns__title">
                {tUi('removedTurnsTitle', { count: preview.removedTurns!.length })}
              </div>
              <div className="wx-a1-turns__list">
                {preview.removedTurns!.slice(0, 40).map((item) => (
                  <div key={`${item.seq}:${item.turn}`} className="wx-a1-turn" title={item.text}>
                    <span className="wx-a1-turn__meta">
                      第 {item.turn > 0 ? item.turn : '?'} 轮
                      {formatRollbackTurnTime(item.time) && ` · ${formatRollbackTurnTime(item.time)}`}
                    </span>
                    <span className="wx-a1-turn__text">
                      {item.text.length > 0 ? item.text : tUi('removedTurnFallback')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 产物影响专区：对话回退保留磁盘文件，含文件回退则删除/还原 */}
          {preview !== null && (preview.artifacts?.length ?? 0) > 0 && (
            <div className="wx-a1-files wx-a1-artifacts">
              <div className="wx-a1-files__title">
                {tUi('artifactsImpactTitle', { count: preview.artifacts!.length })}
              </div>
              <div className="wx-a1-files__list">
                {preview.artifacts!.map((f) => {
                  const badge = artifactImpactBadge(f.status, mode)
                  return (
                    <div key={f.path} className="wx-a1-file" title={f.path}>
                      <span className="wx-a1-file__badge" data-kind={badge.kind}>
                        {tUi(badge.labelKey)}
                      </span>
                      <span className="wx-a1-file__path">{f.path}</span>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* 快照轮次兜底回退警告：多还原中间轮改动需明确告知 */}
          {mode !== 'conversation' && preview !== null && shouldWarnSnapshotTurn(preview) && (
            <div className="wx-a1-warn">
              {tUi('snapshotTurnFallbackWarn', { turn: preview.turn, snapshot: preview.snapshotTurn })}
            </div>
          )}

          {mode !== 'conversation' && preview !== null && preview.filesAvailable && preview.changedFiles.length > 0 && (
            <div className="wx-a1-files">
              <div className="wx-a1-files__title">{tUi('filesAffected')}{preview.changedFiles.length}）</div>
              <div className="wx-a1-files__list">
                {preview.changedFiles.slice(0, 60).map((f) => {
                  const badge = filesLabel(f.status)
                  return (
                    <div key={f.path} className="wx-a1-file" title={f.path}>
                      <span className="wx-a1-file__badge" data-kind={badge.kind}>
                        {badge.text}
                      </span>
                      <span className="wx-a1-file__path">{f.path}</span>
                    </div>
                  )
                })}
                {preview.changedFiles.length > 60 && <div className="wx-a1-files__more">{tUi('and2')}{' '}{preview.changedFiles.length - 60} {tUi('moreFiles')}</div>}
              </div>
            </div>
          )}

          <div className="wx-a1-tip">{tUi('noteSideEffectsOfShell')}</div>
          {runError.length > 0 && (
            <div className="wx-a1-error wx-a1-error--withaction">
              <span>{runError}</span>
              <button
                type="button"
                className="wx-editor-btn"
                disabled={busy}
                onClick={() => {
                  setRunError('')
                  setPreviewEpoch((n) => n + 1)
                }}
              >
                {tUi('retryPreview')}
              </button>
            </div>
          )}
        </div>

        <div className="wx-a1-modal__foot">
          <button type="button" className="wx-editor-btn" disabled={busy} onClick={onClose}>
            {tUi('cancel')}</button>
          <button
            type="button"
            className="wx-editor-btn wx-a1-danger-btn"
            disabled={preview === null || busy || (mode !== 'conversation' && !preview.filesAvailable)}
            onClick={() => void run()}
          >
            {busy ? tUi('rewinding') : mode === 'files' ? tUi('confirmFileRewind') : mode === 'both' ? tUi('confirmRewindBoth') : tUi('confirmConversationRewind')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
