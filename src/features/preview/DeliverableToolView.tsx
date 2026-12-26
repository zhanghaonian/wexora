/**
 * 交付物工具卡片（内联在模型输出流里）。
 *
 * 官方 `ui-tool` 的 `tool.call.toolview` 是 keyed 插槽：按工具名分发，运行中
 * 与已结束都渲染。Wexora 的变更类工具（`write_file` / `edit_file`，框架别名
 * `write` / `edit`）写出的文件就是「交付物」——文档、图片、代码等。这里复用
 * 右侧预览面板的 FileCard：
 *
 *   - 运行中：spinner + 「正在编写/编辑…」；
 *   - 已完成：类型图标（图片显示缩略图）+ 文件名 + 大小，整卡可点预览；
 *   - 失败：错误态 + 失败文案。
 */

import { useT , translate } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import React from 'react'
import { FileCard } from './FileCard'
import { getCurrentSession, openPreviewTab } from './right-panel-store'
import { openExternally } from './store'
import { baseName } from './deliverable-meta'

/** 工具名 → 运行中的动词（「正在编写…」）。 */
const RUNNING_VERBS: Record<string, string> = {
  write_file: 'writing',
  edit_file: 'editing',
  write: 'writing',
  edit: 'editing',
}

interface ToolCallOwnerProps {
  callId: string
  toolName: string
  block: unknown
  cwd?: string
  home?: string
  /** 标准 kit 下发的会话 id（解析相对路径 / 读文件用）。 */
  sessionId?: string
  openFile: (path: string) => void
  inspect?: () => void
}

interface RunningBlock {
  callId: string
  name: string
  /** 后端把 `arguments` 作为对象下发，框架原样带进 `argsRaw`。 */
  argsRaw: unknown
  turn: number
  step: number
  time: number
}

interface SettledBlock {
  kind: 'tool-result'
  callId: string
  call: { name: string; argsRaw: unknown } | null
  content: Array<{ type?: string; text?: string }>
  isError: boolean
  error?: { name: string; code: string }
}

function isSettled(block: unknown): block is SettledBlock {
  return typeof block === 'object' && block !== null && (block as { kind?: string }).kind === 'tool-result'
}

function isRunning(block: unknown): block is RunningBlock {
  return typeof block === 'object' && block !== null && !isSettled(block)
}

function parsePath(argsRaw: unknown): string | undefined {
  // 后端把 `arguments` 作为对象下发（`redactValue(call.arguments)`），框架的
  // `argsRaw` 因此可能是对象而不是 JSON 字符串；两者都要认。
  if (typeof argsRaw === 'string') {
    if (argsRaw === '') return undefined
    try {
      const parsed = JSON.parse(argsRaw) as { path?: unknown }
      return typeof parsed?.path === 'string' && parsed.path.length > 0 ? parsed.path : undefined
    } catch {
      return undefined
    }
  }
  if (typeof argsRaw === 'object' && argsRaw !== null) {
    const path = (argsRaw as { path?: unknown }).path
    return typeof path === 'string' && path.length > 0 ? path : undefined
  }
  return undefined
}

/** 工具结果正文（`content[0].text`）；失败时用作错误文案。 */
function resultText(block: SettledBlock): string {
  return block.content
    .map((item) => (typeof item?.text === 'string' ? item.text : ''))
    .join('')
    .trim()
}

/** P3-42：从工具结果正文里提取 unified diff（`--- ` 起）。 */
function diffOf(block: SettledBlock): string | undefined {
  const text = resultText(block)
  const index = text.indexOf('\n--- ')
  const start = index >= 0 ? index + 1 : text.startsWith('--- ') ? 0 : -1
  return start < 0 ? undefined : text.slice(start)
}

export function DeliverableToolView(props: ToolCallOwnerProps): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const { toolName, block, sessionId } = props
  const verb = tUi(RUNNING_VERBS[toolName] ?? 'generating')
  // 改动默认折叠：过程组里一次会话可能有几十处补丁，整段 diff 会把正文
  // 冲得看不清。用户点「查看改动」再展开。
  const [showDiff, setShowDiff] = React.useState(false)

  const settled = isSettled(block)
  const running = isRunning(block)
  const argsRaw = settled ? (block.call?.argsRaw ?? '') : running ? block.argsRaw : ''
  const path = parsePath(argsRaw)
  const failed = settled && block.isError
  const name = failed ? translate(WEXORA_PREVIEW_NS, 'generationFailed') : settled ? (path === undefined ? translate(WEXORA_PREVIEW_NS, 'deliverables2') : baseName(path)) : `${verb}…`
  const description = failed ? resultText(block) || '请检查参数后重试' : undefined
  const canOpen = settled && !failed && path !== undefined
  const activeSessionId = sessionId ?? getCurrentSession()
  const diff = settled && !failed ? diffOf(block) : undefined

  return (
    <>
      <FileCard
        path={path ?? tUi('deliverables')}
        name={name}
        description={description}
        compact
        loading={!settled && !failed}
        error={failed}
        onClick={canOpen ? () => openPreviewTab(path, activeSessionId) : undefined}
        onOpenExternal={canOpen ? () => void openExternally(path) : undefined}
        title={path ?? name}
      />
      {diff === undefined ? null : (
        <div className="wx-deliverable-diff">
          <button
            type="button"
            className="wx-deliverable-diff__toggle"
            aria-expanded={showDiff}
            onClick={() => setShowDiff((value) => !value)}
          >
            {showDiff ? tUi('collapseChanges') : tUi('viewChanges')}
          </button>
          {showDiff && (
            <pre data-deliverable-diff="" style={diffStyle}>
              {diff}
            </pre>
          )}
        </div>
      )}
    </>
  )
}

const diffStyle: React.CSSProperties = {
  margin: '6px 0 0',
  padding: '8px 10px',
  borderRadius: 8,
  background: 'var(--wx-bg-layer-2, rgba(127,127,127,0.08))',
  border: '1px solid var(--wx-border-l2, rgba(127,127,127,0.18))',
  fontFamily: 'var(--ds-font-family-code, monospace)',
  fontSize: 11.5,
  lineHeight: '17px',
  overflowX: 'auto',
  maxHeight: 220,
  overflowY: 'auto',
  whiteSpace: 'pre',
  color: 'var(--wx-label-secondary)',
}