/**
 * B2：增强审批卡（替换官方 `conversation.composer` 上只有两个按钮的 ApprovalPanel）。
 *
 * 能力：
 *   - 中文风险徽标 + 目标命令/文件 + 影响面标签 + 内联 diff 预览；
 *   - 三种作用范围：仅本次 / 本会话允许同类（规则即时生效、不落全局文件）/ 总是允许同类（规则持久化）；
 *   - 「修改参数」展开 JSON 编辑器：实时语法校验，提交后服务端用脱敏保护合并回真实入参、重跑门禁校验再执行；
 *   - 「总是允许」规则预览：提前告诉用户会生成什么粒度的规则（例如 命令 npm，而不是放行一切 shell）；
 *   - 选择动作通过 `matched.respond` 回传官方 client-response 回执，面板仍由官方 `approval/resolved` 帧驱动收起。
 */
import { useT , translate } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc } from './rpc-bridge'
import {
  approvalRiskBadge,
  buildApprovalValue,
  displayTarget,
  type ApprovalDetailLike,
  type ApprovalScopeChoice,
} from './approval-card-utils'

interface ApprovalWaitCarrier {
  key: string
  sessionId: string
  payload: { approvalId: string; toolName: string; reason?: string; callId?: string }
  respond: (result: { ok: true; value: Record<string, unknown> }) => Promise<{ accepted: boolean; reason?: string }>
}

interface ApprovalCardProps {
  matched: ApprovalWaitCarrier
}

interface PendingApprovalRow extends ApprovalDetailLike {
  approvalId: string
  rpcId?: string
}

const TOOL_LABELS: Record<string, string> = {
  run_command: '执行命令',
  write_file: '写入文件',
  edit_file: '修改文件',
  apply_patch: '应用补丁',
  web_fetch: '访问网页',
  web_search: '联网搜索',
  git_commit: 'Git 提交',
}

export function selectApprovalForCard({ interactions }: { interactions?: Array<{ kind?: string }> }): unknown {
  if (!Array.isArray(interactions)) return null
  return interactions.find((i) => i?.kind === 'approval') ?? null
}

export function WexoraApprovalCard({ matched }: ApprovalCardProps): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const sessionId = matched.sessionId
  const approvalId = matched.payload.approvalId
  const toolName = matched.payload.toolName

  const [detail, setDetail] = React.useState<ApprovalDetailLike | undefined>(undefined)
  const [scope, setScope] = React.useState<ApprovalScopeChoice>('once')
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [showDiff, setShowDiff] = React.useState(true)
  const [ruleLabel, setRuleLabel] = React.useState('')
  const [answered, setAnswered] = React.useState(false)
  const [error, setError] = React.useState('')

  const snapshotArgs = detail?.arguments
  const snapshotJson = React.useMemo(() => JSON.stringify(snapshotArgs ?? {}, null, 2), [snapshotArgs])

  // 拉结构化审批快照（arguments / diff / effects / risk）；失败时退回帧里已有的 reason 文案。
  React.useEffect(() => {
    let alive = true
    callRpc('approval.pending', { sessionId })
      .then((res) => {
        if (!alive) return
        const list = (res as { approvals?: PendingApprovalRow[] })?.approvals ?? []
        const found = list.find((a) => a.approvalId === approvalId)
        if (found !== undefined) {
          setDetail(found)
          setDraft(JSON.stringify(found.arguments ?? {}, null, 2))
        }
      })
      .catch(() => {
        /* 用 fallback reason 兜底 */
      })
    return () => {
      alive = false
    }
  }, [sessionId, approvalId])

  // 拉「总是允许同类」将生成的规则预览（修改参数打开时也按当前 JSON 实时算）。
  React.useEffect(() => {
    if (scope === 'once') {
      setRuleLabel('')
      return undefined
    }
    let alive = true
    let argsForPreview: Record<string, unknown> | undefined = snapshotArgs
    if (editing) {
      try {
        const parsed: unknown = JSON.parse(draft)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) argsForPreview = parsed as Record<string, unknown>
      } catch {
        /* 语法未完成时用原参数预览 */
      }
    }
    const timer = window.setTimeout(() => {
      void callRpc('approval.rulePreview', { sessionId, approvalId, toolName, ...(argsForPreview === undefined ? {} : { arguments: argsForPreview }) })
        .then((res) => {
          if (!alive) return
          const label = (res as { label?: string })?.label
          setRuleLabel(typeof label === 'string' ? label : '')
        })
        .catch(() => {
          if (alive) setRuleLabel('')
        })
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [scope, editing, draft, snapshotArgs, sessionId, approvalId, toolName])

  const risk = approvalRiskBadge(detail, toolName)
  const target = detail?.target
  const reasonText = detail?.reason ?? matched.payload.reason
  // 后端把 diff/effects/risk 拼进了 frame.reason；结构化 detail 到位后避免在正文里重复整段 reason。
  const effects = detail?.effects ?? []

  const submit = async (approve: boolean): Promise<void> => {
    if (answered) return
    const built = buildApprovalValue({
      sessionId,
      approvalId,
      approve,
      scope,
      snapshotArgs,
      editedDraft: draft,
      editing,
    })
    if (!built.ok) {
      setError(built.message)
      return
    }
    setAnswered(true)
    setError('')
    try {
      const receipt = await matched.respond({ ok: true, value: built.value })
      if (!receipt.accepted) throw new Error(receipt.reason ?? '回执被拒绝（请求可能已处理或超时）')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setAnswered(false)
    }
  }

  const allowButtonLabel = editing ? translate(WEXORA_CHAT_NS, 'allowWithEditedArguments') : scope === 'once' ? translate(WEXORA_CHAT_NS, 'allowOnce') : translate(WEXORA_CHAT_NS, 'allowAndRemember')

  return (
    <div className="wx-approval" data-approval-key={matched.key} onKeyDown={(e) => e.stopPropagation()}>
      <div className="wx-approval__card">
        <div className="wx-approval__strip">
          <span className="wx-approval__dot" aria-hidden="true" />
          <span>{tUi('awaitingApproval')}</span>
          <span className="wx-approval__tool">{TOOL_LABELS[toolName] ? tUi(TOOL_LABELS[toolName]) : toolName}</span>
          <span className="wx-approval__risk" data-level={risk.level}>
            {risk.label}
          </span>
          <span className="wx-codecard-spacer" />
          {detail !== undefined && (
            <button
              type="button"
              className="wx-approval__mini"
              data-active={editing || undefined}
              onClick={() => {
                setEditing((v) => !v)
                setError('')
              }}
            >
              {editing ? tUi('collapseEditor') : tUi('editArguments')}
            </button>
          )}
        </div>

        <div className="wx-approval__body">
          {target !== undefined && target.length > 0 && (
            <div className="wx-approval__target" title={target}>
              {displayTarget(target)}
            </div>
          )}

          {detail === undefined && reasonText !== undefined && reasonText.length > 0 && (
            <pre className="wx-approval__fallbackreason">{reasonText}</pre>
          )}

          <div className="wx-approval__impact">
            <span>{tUi('riskNote')}{risk.summary}</span>
            {effects.length > 0 && (
              <span className="wx-approval__effects">
                {effects.map((effect) => (
                  <span key={effect} className="wx-approval__effect">{effect}</span>
                ))}
              </span>
            )}
          </div>

          {detail?.diff !== undefined && detail.diff.trim().length > 0 && !editing && (
            <div className="wx-approval__diffwrap">
              <div className="wx-approval__sectionbar">
                <button type="button" className="wx-approval__mini" onClick={() => setShowDiff((v) => !v)}>
                  {showDiff ? tUi('collapseDiff') : tUi('expandDiff')}
                </button>
              </div>
              {showDiff && (
                <pre className="wx-approval__diff">
                  {detail.diff.slice(0, 12000).split('\n').map((line, i) => (
                    <div
                      key={i}
                      className="wx-approval__diffline"
                      data-kind={line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : line.startsWith('@@') ? 'hunk' : undefined}
                    >
                      {line || ' '}
                    </div>
                  ))}
                </pre>
              )}
            </div>
          )}

          {editing ? (
            <div className="wx-approval__editor">
              <div className="wx-approval__editorhint">
                {tUi('editToolArgumentsAsJson')}</div>
              <textarea value={draft} spellCheck={false} rows={8} onChange={(e) => setDraft(e.target.value)} />
            </div>
          ) : (
            snapshotArgs !== undefined && target === undefined && (
              <pre className="wx-approval__args">{snapshotJson.length > 900 ? `${snapshotJson.slice(0, 900)}…` : snapshotJson}</pre>
            )
          )}

          {scope !== 'once' && (
            <div className="wx-approval__rulepreview" title={ruleLabel}>
              {tUi('rulePreview')}{ruleLabel.length > 0 ? ruleLabel : tUi('thisToolHasNoFine')}
            </div>
          )}
          {error.length > 0 && <div className="wx-approval__error">{error}</div>}
        </div>

        <div className="wx-approval__foot">
          <div className="wx-approval__scopes" role="radiogroup" aria-label={tUi('scope')}>
            {([
              { key: 'once', label: tUi('once') },
              { key: 'session-similar', label: tUi('thisSession') },
              { key: 'always-similar', label: tUi('always') },
            ] as Array<{ key: ApprovalScopeChoice; label: string }>).map((item) => (
              <button
                key={item.key}
                type="button"
                role="radio"
                aria-checked={scope === item.key}
                className="wx-approval__scope"
                data-active={scope === item.key || undefined}
                disabled={answered}
                title={
                  item.key === 'once'
                    ? tUi('allowOnlyThisSingleTool')
                    : item.key === 'session-similar'
                      ? tUi('autoAllowSimilarCallsIn')
                      : tUi('saveAPersistentPermissionRule')
                }
                onClick={() => setScope(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <span className="wx-codecard-spacer" />
          <P.Button variant="outline" disabled={answered} onClick={() => void submit(false)}>
            {tUi('reject')}</P.Button>
          <P.Button variant="primary" disabled={answered} onClick={() => void submit(true)}>
            {allowButtonLabel}
          </P.Button>
        </div>
      </div>
    </div>
  )
}

export function registerApprovalCard(ctx: Context): void {
  ctx.slots.inject('conversation.composer', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer',
        select: selectApprovalForCard as never,
        // 官方 ApprovalPanel 是 priority: 1（lowest renders），-1 稳定遮蔽。
        priority: -1,
      },
      WexoraApprovalCard as never,
    ),
  )
}
