/**
 * 真 Diff 组件与文件修改工具卡（P2-3）。
 *
 * 替代官方 `DiffBlock` 的「先把所有 - 画完再画所有 +、无行号、无并排」形态：
 *   - 交错 hunk、旧/新双行号、`+N / -M` 徽标、未变更段折叠与展开；
 *   - 统一（unified）/ 并排（split）切换；
 *   - Codex / Claude Code 式行级 `+` 批注，汇总后一键发回当前会话（session.prompt）。
 *
 * 挂载在 `tool.call.toolview` 的 Wexora 工具名 `write_file` / `edit_file` / `apply_patch`
 * （官方 ui-tool 只注册了 `write`/`edit`/`bash` 等，这些 Wexora 名字无 key 冲突）。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { buildDiffRows, diffStats, foldContextRows, toSplitPairs, type DiffRow } from './diff-model'
import { callRpc, getCurrentSessionSafe } from './diff-rpc-helpers'
import { getReviewMark, getReviewVersion, reviewItemKey, setReviewMark, subscribeReview } from './diff-review-store'
import {
  clearCardComments,
  getCommentsVersion,
  listCardComments,
  removeCardComment,
  subscribeComments,
  upsertCardComment,
} from './diff-comment-store'

export interface HunkInput {
  path: string
  oldText: string | null
  newText: string
}

interface InlineComment {
  id: string
  label: string
  text: string
}

function lineLabel(row: DiffRow | null): string {
  if (row === null) return ''
  return row.newNo !== null ? `新第 ${row.newNo} 行` : row.oldNo !== null ? `原第 ${row.oldNo} 行` : ''
}

export function RichDiffCard(props: {
  hunk: HunkInput
  sessionId?: string
  compact?: boolean
  extraActions?: React.ReactNode
  /** 工具仍在执行中时禁用撤销按钮（避免与写入中的文件竞争）。 */
  reviewDisabled?: boolean
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { hunk } = props
  const rows = React.useMemo(() => buildDiffRows(hunk.oldText, hunk.newText), [hunk.oldText, hunk.newText])
  const stats = React.useMemo(() => diffStats(rows), [rows])
  const reviewSessionId = props.sessionId ?? getCurrentSessionSafe()
  const reviewKey = React.useMemo(
    () => reviewItemKey(reviewSessionId, hunk.path, hunk.oldText, hunk.newText),
    [reviewSessionId, hunk.path, hunk.oldText, hunk.newText],
  )
  // 订阅全局审阅版本号：在工具卡点接受/撤销，回合末卡与右栏审阅页同步刷新。
  React.useSyncExternalStore(subscribeReview, getReviewVersion, getReviewVersion)
  const reviewMark = getReviewMark(reviewKey)
  const [reviewBusy, setReviewBusy] = React.useState(false)
  const [reviewNote, setReviewNote] = React.useState('')
  const [reviewNoteError, setReviewNoteError] = React.useState(false)
  React.useEffect(() => {
    setReviewNote('')
  }, [reviewKey])

  const isNewFile = hunk.oldText === null

  const applyReviewMark = (mark: Parameters<typeof setReviewMark>[1]): void => {
    setReviewMark(reviewKey, mark)
  }

  const toggleAccept = (): void => {
    if (reviewBusy || props.reviewDisabled) return
    applyReviewMark(reviewMark === 'accepted' ? undefined : 'accepted')
    setReviewNote('')
  }

  const revertSegment = async (): Promise<void> => {
    if (reviewBusy || props.reviewDisabled || reviewSessionId === undefined) return
    setReviewBusy(true)
    setReviewNote('')
    setReviewNoteError(false)
    try {
      await callRpc('diff.revertEdit', {
        sessionId: reviewSessionId,
        path: hunk.path,
        oldText: hunk.oldText,
        newText: hunk.newText,
        mode: isNewFile ? 'created' : 'segment',
      })
      applyReviewMark('reverted')
      setReviewNote(isNewFile ? '已撤销新建文件（磁盘文件已删除）' : '已撤销此段改动（文件已回写为修改前内容）')
    } catch (err) {
      setReviewNote(err instanceof Error ? err.message : String(err))
      setReviewNoteError(true)
    } finally {
      setReviewBusy(false)
    }
  }
  const [mode, setMode] = React.useState<'unified' | 'split'>('unified')
  const [expanded, setExpanded] = React.useState(false)
  // 行级批注改为跨卡片共享存储（localStorage 持久化），折叠/卸载不再丢草稿。
  React.useSyncExternalStore(subscribeComments, getCommentsVersion, getCommentsVersion)
  const comments: InlineComment[] = listCardComments(reviewKey)
  const [editingKey, setEditingKey] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState('')
  const [status, setStatus] = React.useState('')
  const [sending, setSending] = React.useState(false)

  const folded = React.useMemo(() => foldContextRows(rows, 3, expanded), [rows, expanded])
  const splitPairs = React.useMemo(() => toSplitPairs(rows), [rows])

  const commentCount = comments.length

  const openEditor = (rowKey: string, label: string): void => {
    const existing = comments.find((c) => c.id === rowKey)
    setEditingKey(rowKey)
    setDraft(existing?.text ?? '')
    void label
  }

  const saveComment = (rowKey: string, label: string): void => {
    const text = draft.trim()
    if (text.length === 0) {
      removeCardComment(reviewKey, rowKey)
    } else {
      upsertCardComment(
        reviewKey,
        { sessionId: reviewSessionId ?? 'default', path: hunk.path },
        { id: rowKey, label, text },
      )
    }
    setEditingKey(null)
    setDraft('')
  }

  const sendComments = async (): Promise<void> => {
    const sessionId = props.sessionId ?? getCurrentSessionSafe()
    if (sessionId === undefined || comments.length === 0) return
    const sentCount = comments.length
    setSending(true)
    setStatus('')
    const lines = [
      '请根据以下代码行级批注修改文件（Address inline comments）：',
      `文件 \`${hunk.path}\`：`,
      ...comments.map((c) => `- ${c.label}：${c.text}`),
    ]
    try {
      await callRpc('session.prompt', {
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: lines.join('\n') }],
      })
      // 发送成功后清掉本卡批注草稿，避免下次重复发送同一条。
      clearCardComments(reviewKey)
      setStatus(`${translate(WEXORA_CHAT_NS, 'annotationSentToConversation')}（${sentCount}）`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setSending(false)
    }
  }

  const renderLineBody = (row: DiffRow, showSign = true): React.JSX.Element => {
    const label = lineLabel(row)
    const key = row.key
    const comment = comments.find((c) => c.id === key)
    return (
      <React.Fragment key={key}>
        <div className="wx-drow" data-kind={row.kind}>
          <span className="wx-drow-no">{row.oldNo ?? ''}</span>
          <span className="wx-drow-no">{row.newNo ?? ''}</span>
          <span className="wx-drow-sign">{showSign ? (row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ') : ' '}</span>
          <code className="wx-drow-code">{row.text.length > 0 ? row.text : ' '}</code>
          <button
            type="button"
            className="wx-drow-commentbtn"
            title={tUi('commentOnThisLine')}
            onClick={(e) => {
              e.stopPropagation()
              openEditor(key, label)
            }}
          >
            +
          </button>
        </div>
        {comment !== undefined && editingKey !== key && (
          <div className="wx-drow-comment">
            <span className="wx-drow-comment-text">💬 {label}：{comment.text}</span>
            <button type="button" className="wx-dtable-btn" onClick={(e) => { e.stopPropagation(); openEditor(key, label) }}>{tUi('edit')}</button>
            <button type="button" className="wx-dtable-btn" onClick={(e) => { e.stopPropagation(); removeCardComment(reviewKey, key) }}>{tUi('delete')}</button>
          </div>
        )}
        {editingKey === key && (
          <div className="wx-drow-editor" onClick={(e) => e.stopPropagation()}>
            <div className="wx-drow-editor-label">{tUi('comments')}{label || hunk.path}）</div>
            <textarea rows={2} value={draft} autoFocus onChange={(e) => setDraft(e.target.value)} placeholder={tUi('eGHandleNullBoundary')} />
            <div className="wx-drow-editor-bar">
              <button type="button" className="wx-codecard-btn" onClick={() => saveComment(key, label)}>{tUi('saveComment')}</button>
              <button type="button" className="wx-codecard-btn" onClick={() => { setEditingKey(null); setDraft('') }}>{tUi('cancel')}</button>
            </div>
          </div>
        )}
      </React.Fragment>
    )
  }

  const foldedSplitNodes = React.useMemo(() => {
    // 并排模式同样支持未变更段折叠：把 context 连续段折叠成一对左右相同的折叠条。
    const items: Array<{ type: 'pair'; left: DiffRow | null; right: DiffRow | null; key: string } | { type: 'fold'; key: string; count: number; hidden: DiffRow[] }> = []
    let i = 0
    while (i < splitPairs.length) {
      const pair = splitPairs[i]!
      const isContext = pair.left?.kind === 'context'
      if (!isContext) {
        items.push({ type: 'pair', left: pair.left, right: pair.right, key: pair.key })
        i += 1
        continue
      }
      let end = i
      while (end < splitPairs.length && splitPairs[end]!.left?.kind === 'context') end += 1
      const block = splitPairs.slice(i, end)
      if (expanded || block.length <= 8) {
        for (const p of block) items.push({ type: 'pair', left: p.left, right: p.right, key: p.key })
      } else {
        for (const p of block.slice(0, 3)) items.push({ type: 'pair', left: p.left, right: p.right, key: p.key })
        const hiddenRows = block.slice(3, block.length - 3).map((p) => p.left).filter((r): r is DiffRow => r !== null)
        items.push({ type: 'fold', key: `sf-${i}`, count: hiddenRows.length, hidden: hiddenRows })
        for (const p of block.slice(block.length - 3)) items.push({ type: 'pair', left: p.left, right: p.right, key: p.key })
      }
      i = end
    }
    return items
  }, [splitPairs, expanded])

  return (
    <div className="wx-richdiff" onClick={(e) => e.stopPropagation()} data-review={reviewMark}>
      <div className="wx-richdiff-head">
        <P.IconEditOutline16 size={14} />
        <span className="wx-richdiff-path" title={hunk.path}>{hunk.path}</span>
        <span className="wx-diff-badge-add">+{stats.added}</span>
        <span className="wx-diff-badge-del">-{stats.removed}</span>
        <span className="wx-codecard-spacer" />
        {props.extraActions}
        {status.length > 0 && <span className="wx-richdiff-status">{status}</span>}
        {commentCount > 0 && (
          <button type="button" className="wx-codecard-btn" disabled={sending} onClick={() => void sendComments()}>
            {sending ? tUi('sending') : `发回会话（${commentCount} 条批注）`}
          </button>
        )}
        <P.Tooltip label={reviewMark === 'accepted' ? tUi('unmarkAccepted') : tUi('markThisHunkAsReviewed')} side="bottom">
          <button
            type="button"
            className="wx-codecard-btn wx-diff-review-btn"
            data-active={reviewMark === 'accepted' || undefined}
            disabled={reviewBusy || props.reviewDisabled}
            onClick={toggleAccept}
          >
            <P.IconCheckOutline14 />
            {reviewMark === 'accepted' ? tUi('accepted') : tUi('accept')}
          </button>
        </P.Tooltip>
        {reviewMark !== 'reverted' && (
          <P.Tooltip label={isNewFile ? tUi('deleteOnlyIfFileStill') : tUi('revertToOldTextOnly')} side="bottom">
            <button
              type="button"
              className="wx-codecard-btn wx-diff-review-btn wx-diff-revert-btn"
              disabled={reviewBusy || props.reviewDisabled || reviewSessionId === undefined}
              onClick={() => void revertSegment()}
            >
              {reviewBusy ? tUi('undoing') : isNewFile ? tUi('undoCreate') : tUi('undo')}
            </button>
          </P.Tooltip>
        )}
        <button type="button" className="wx-codecard-btn" data-active={mode === 'unified' || undefined} onClick={() => setMode('unified')}>
          {tUi('unified')}</button>
        <button type="button" className="wx-codecard-btn" data-active={mode === 'split' || undefined} onClick={() => setMode('split')}>
          {tUi('split')}</button>
      </div>
      {reviewNote.length > 0 && (
        <div className="wx-diff-review-note" data-kind={reviewNoteError ? 'error' : 'ok'}>
          {reviewNote}
        </div>
      )}

      <div className="wx-richdiff-body" data-mode={mode}>
        {mode === 'unified' ? (
          folded.map((item) =>
            item.type === 'fold' ? (
              <button key={item.key} type="button" className="wx-dfold" onClick={() => setExpanded(true)}>
                {tUi('expand')}{' '}{item.hidden.length} {tUi('unchangedLines')}</button>
            ) : (
              renderLineBody(item.row)
            ),
          )
        ) : (
          foldedSplitNodes.map((item) =>
            item.type === 'fold' ? (
              <div key={item.key} className="wx-dfold" role="button" tabIndex={0} onClick={() => setExpanded(true)}>
                {tUi('expand')}{' '}{item.count} {tUi('unchangedLines')}</div>
            ) : (
              <React.Fragment key={item.key}>
                <div className="wx-split-row">
                  <div className="wx-split-cell" data-kind={item.left?.kind ?? 'empty'}>
                    <span className="wx-drow-no">{item.left?.oldNo ?? ''}</span>
                    <code className="wx-drow-code">{item.left !== null ? (item.left.kind === 'del' ? '- ' : '  ') + item.left.text : ''}</code>
                    {item.left !== null && (
                      <button type="button" className="wx-drow-commentbtn" title={tUi('commentOnLine')} onClick={(e) => { e.stopPropagation(); openEditor(item.left!.key, lineLabel(item.left)) }}>+</button>
                    )}
                  </div>
                  <div className="wx-split-cell" data-kind={item.right?.kind ?? 'empty'}>
                    <span className="wx-drow-no">{item.right?.newNo ?? ''}</span>
                    <code className="wx-drow-code">{item.right !== null ? (item.right.kind === 'add' ? '+ ' : '  ') + item.right.text : ''}</code>
                    {item.right !== null && (
                      <button type="button" className="wx-drow-commentbtn" title={tUi('commentOnLine')} onClick={(e) => { e.stopPropagation(); openEditor(item.right!.key, lineLabel(item.right)) }}>+</button>
                    )}
                  </div>
                </div>
                {(comments.find((c) => c.id === item.left?.key || c.id === item.right?.key) !== undefined) && (() => {
                  const c = comments.find((x) => x.id === item.left?.key || x.id === item.right?.key)!
                  return (
                    <div className="wx-drow-comment">
                      <span className="wx-drow-comment-text">💬 {c.label}：{c.text}</span>
                      <button type="button" className="wx-dtable-btn" onClick={() => { openEditor(c.id, c.label) }}>{tUi('edit')}</button>
                      <button type="button" className="wx-dtable-btn" onClick={() => removeCardComment(reviewKey, c.id)}>{tUi('delete')}</button>
                    </div>
                  )
                })()}
                {(() => {
                  const activeKey = [item.left?.key, item.right?.key].find((k) => k !== undefined && k === editingKey)
                  if (activeKey === undefined) return null
                  const row = item.left?.key === activeKey ? item.left : item.right
                  const label = lineLabel(row ?? null)
                  return (
                    <div className="wx-drow-editor" onClick={(e) => e.stopPropagation()}>
                      <div className="wx-drow-editor-label">{tUi('comments')}{label}）</div>
                      <textarea rows={2} value={draft} autoFocus onChange={(e) => setDraft(e.target.value)} />
                      <div className="wx-drow-editor-bar">
                        <button type="button" className="wx-codecard-btn" onClick={() => row !== null && saveComment(row.key, label)}>{tUi('saveComment')}</button>
                        <button type="button" className="wx-codecard-btn" onClick={() => { setEditingKey(null); setDraft('') }}>{tUi('cancel')}</button>
                      </div>
                    </div>
                  )
                })()}
              </React.Fragment>
            ),
          )
        )}
      </div>
    </div>
  )
}

/** 从 unified diff 文本解析成 RichDiffCard 的输入（后端 diff 字符串头固定 `--- before`）。 */
function parseTextHunks(diffText: string, filePath: string): HunkInput[] {
  const hunks: string[][] = []
  let cur: string[] | null = null
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      if (!/^@@\s+-\d/.test(line)) continue
      if (cur !== null) hunks.push(cur)
      cur = []
      continue
    }
    if (cur === null || line.startsWith('---') || line.startsWith('+++') || line.startsWith('\\')) continue
    cur.push(line)
  }
  if (cur !== null) hunks.push(cur)
  const out: HunkInput[] = []
  for (const h of hunks) {
    const oldLines: string[] = []
    const newLines: string[] = []
    for (const line of h) {
      if (line.startsWith('-')) oldLines.push(line.slice(1))
      else if (line.startsWith('+')) newLines.push(line.slice(1))
      else {
        oldLines.push(line.slice(1))
        newLines.push(line.slice(1))
      }
    }
    if (oldLines.length > 0 || newLines.length > 0) {
      out.push({ path: filePath, oldText: oldLines.join('\n'), newText: newLines.join('\n') })
    }
  }
  return out
}

function safeArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return {}
  }
}

function contentTextOf(block: any): string {
  if (!Array.isArray(block?.content)) return ''
  return block.content
    .map((b: any) => (typeof b?.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

function narrowViewDiffs(block: any): HunkInput[] {
  const rv = block?.resultView
  if (rv?.card === 'diff' && Array.isArray(rv.diffs)) {
    const out: HunkInput[] = []
    for (const item of rv.diffs) {
      if (typeof item?.path === 'string' && (item.oldText === null || typeof item.oldText === 'string') && typeof item.newText === 'string') {
        out.push({ path: item.path, oldText: item.oldText, newText: item.newText })
      }
    }
    return out
  }
  return []
}

const DOC_EXTS = /\.(?:docx?|xlsx?|pptx?|pdf|png|jpe?g|gif|webp|zip|7z|mp4|mp3)$/i

export function FileEditToolCard(props: {
  toolName?: string
  block?: any
  openFile?: (path: string) => unknown
  sessionId?: string
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { block, openFile } = props
  const toolName = props.toolName ?? 'write_file'
  const [collapsed, setCollapsed] = React.useState(false)
  const [actionError, setActionError] = React.useState('')

  const running = block !== undefined && !('kind' in block)
  const argsRaw = block?.call?.argsRaw ?? block?.argsRaw
  const args = safeArgs(argsRaw)
  const argPath = typeof args.path === 'string' ? args.path : Array.isArray(args.files) && typeof (args.files[0] as any)?.path === 'string' ? (args.files[0] as any).path : ''

  let hunks = narrowViewDiffs(block)
  if (hunks.length === 0 && !running && block?.isError !== true) {
    const text = contentTextOf(block)
    const idx = text.indexOf('--- before')
    if (idx >= 0) hunks = parseTextHunks(text.slice(idx), argPath || '文件')
  }
  if (hunks.length === 0 && running) {
    const path = argPath || '文件'
    if (typeof args.content === 'string') {
      hunks = [{ path, oldText: null, newText: args.content }]
    } else if (typeof args.old_string === 'string' && typeof args.new_string === 'string') {
      hunks = [{ path, oldText: args.old_string, newText: args.new_string }]
    } else if (typeof args.oldText === 'string' && typeof args.newText === 'string') {
      hunks = [{ path, oldText: args.oldText, newText: args.newText }]
    }
  }

  const primaryPath = hunks[0]?.path ?? argPath
  const actionLabel = toolName === 'edit_file' ? translate(WEXORA_CHAT_NS, 'editFile') : toolName === 'apply_patch' ? translate(WEXORA_CHAT_NS, 'applyPatch') : translate(WEXORA_CHAT_NS, 'writeFile')
  const resultText = contentTextOf(block)
  const allStats = React.useMemo(() => {
    let a = 0
    let d = 0
    for (const h of hunks) {
      const s = diffStats(buildDiffRows(h.oldText, h.newText))
      a += s.added
      d += s.removed
    }
    return { added: a, removed: d }
  }, [hunks])

  const isDocLike = primaryPath.length > 0 && DOC_EXTS.test(primaryPath)
  const hasBody = hunks.length > 0 || running || resultText.length > 0
  const open = !collapsed && hasBody

  const revealInExplorer = async (): Promise<void> => {
    try {
      await callRpc('host.revealPath', { path: primaryPath })
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const extraActions = (
    <>
      {primaryPath.length > 0 && openFile !== undefined && (
        <button
          type="button"
          className="wx-codecard-btn"
          onClick={(e) => {
            e.stopPropagation()
            void openFile(primaryPath)
          }}
        >
          {tUi('openPreview')}</button>
      )}
      {(/^[A-Za-z]:[\\/]/.test(primaryPath) || primaryPath.startsWith('/')) && (
        <button type="button" className="wx-codecard-btn" onClick={(e) => { e.stopPropagation(); void revealInExplorer() }}>
          {tUi('fileExplorer')}</button>
      )}
    </>
  )

  // 与官方 ToolRow 一致的原生折叠行（16px leading 图标/chevron + 标题 + 圆点摘要 + +N/-M），
  // 去掉旧版双层卡片框和独立灰底 header，与过程组内的其它工具行排成同一条视觉流。
  return (
    <div className="wx-fileedit-native" onClick={(e) => e.stopPropagation()} data-error={block?.isError || undefined}>
      <P.DisclosureRow
        icon={<P.IconEditOutline16 size={14} />}
        title={actionLabel}
        open={open}
        expandable={hasBody}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={() => setCollapsed((v) => !v)}
        collapsedContent={
          <span className="wx-dsummary-wrap">
            <span className="wx-dsep" aria-hidden="true" />
            {primaryPath.length > 0 && <span className="wx-dsummary">{primaryPath}</span>}
            {hunks.length > 0 ? (
              <span className="wx-dsummary-stats">
                <span className="wx-diff-badge-add">+{allStats.added}</span>
                <span className="wx-diff-badge-del">-{allStats.removed}</span>
              </span>
            ) : block?.isError === true ? (
              <span className="wx-dsummary wx-dsummary-error">{tUi('executionFailed')}</span>
            ) : running ? (
              <span className="wx-dsummary">{tUi('running')}</span>
            ) : null}
          </span>
        }
      />

      {actionError.length > 0 && <div className="wx-fileedit-error">{actionError}</div>}

      {open && (
        <div className="wx-fileedit-body">
          {hunks.length > 0 && !block?.isError ? (
            hunks.map((h, i) => (
              <RichDiffCard
                key={`${h.path}-${i}`}
                hunk={h}
                sessionId={props.sessionId}
                reviewDisabled={running}
                extraActions={i === 0 ? extraActions : undefined}
              />
            ))
          ) : running ? (
            <div className="wx-fileedit-running">{tUi('running2')}{' '}{actionLabel}…</div>
          ) : (
            resultText.length > 0 && <pre className="wx-fileedit-plain" data-error={block?.isError || undefined}>{resultText.slice(0, 6000)}</pre>
          )}
          {isDocLike && primaryPath.length > 0 && hunks.length === 0 && openFile !== undefined && (
            <button type="button" className="wx-codecard-btn" onClick={() => void openFile(primaryPath)}>
              {tUi('viewFileInRightPanel')}</button>
          )}
        </div>
      )}
    </div>
  )
}

export function registerFileEditToolViews(ctx: Context): void {
  ctx.slots.inject('tool.call.toolview', () => {
    const dispose: Array<() => void> = []
    for (const key of ['write_file', 'edit_file', 'apply_patch']) {
      dispose.push(ctx.slots.register({ name: 'tool.call.toolview', key }, FileEditToolCard as never))
    }
    return () => {
      for (const fn of dispose) fn()
    }
  })
}
