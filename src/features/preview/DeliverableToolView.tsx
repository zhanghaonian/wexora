/**
 * 交付物工具卡片（内联在模型输出流里）。
 *
 * 官方 `ui-tool` 的 `tool.call.toolview` 是 keyed 插槽：按工具名分发，运行中
 * 与已结束都渲染。Wexora 的变更类工具（`write_file` / `edit_file`，框架别名
 * `write` / `edit`）写出的文件就是「交付物」——文档、图片、代码等。这里为它们
 * 自绘一张卡片：
 *
 *   - 运行中：spinner + 「正在编写/编辑…」+ 类型标签 + 「查看」按钮（文件还没
 *     落盘，按钮禁用）；
 *   - 已完成：类型图标（图片显示缩略图）+ 文件名 + 大小 + 类型标签 + 「查看」
 *     按钮（点击 → 右侧预览面板）；
 *   - 失败：错误态 + 失败文案。
 *
 * 卡片放在工具调用所在的位置（模型输出流内），所以生成过程中就能看到占位，
 * 结束后原地变成可打开的交付物卡片。
 */

import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { openPreviewTab } from './right-panel-store'
import { callPreviewRpc } from './rpc'
import { openExternally } from './store'
import { KIND_LABELS, KindIcon, baseName, formatSize, kindOf } from './deliverable-meta'

/** 工具名 → 运行中的动词（「正在编写…」）。 */
const RUNNING_VERBS: Record<string, string> = {
  write_file: '正在编写',
  edit_file: '正在编辑',
  write: '正在编写',
  edit: '正在编辑',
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

export function DeliverableToolView(props: ToolCallOwnerProps): React.JSX.Element {
  const { toolName, block, sessionId } = props
  const verb = RUNNING_VERBS[toolName] ?? '正在生成'

  const settled = isSettled(block)
  const running = isRunning(block)
  const argsRaw = settled ? (block.call?.argsRaw ?? '') : running ? block.argsRaw : ''
  const path = parsePath(argsRaw)
  const failed = settled && block.isError
  const kind = path === undefined ? 'other' : kindOf(path)
  const name = path === undefined ? '交付物' : baseName(path)

  const open = (): void => {
    if (path === undefined) return
    openPreviewTab(path, sessionId)
  }

  return (
    <div
      className="wx-deliverable"
      data-state={failed ? 'error' : settled ? 'done' : 'running'}
      data-wexora-deliverable=""
    >
      <span className="wx-deliverable__thumb" aria-hidden="true">
        {kind === 'image' && settled && !failed && path !== undefined ? (
          <DeliverableThumb path={path} sessionId={sessionId} />
        ) : failed ? (
          <P.IconWarningOutline16 size={16} />
        ) : settled ? (
          <KindIcon kind={kind} size={16} />
        ) : (
          <span className="wx-deliverable__spinner" />
        )}
      </span>

      <span className="wx-deliverable__text">
        <span className="wx-deliverable__title">
          {failed ? '生成失败' : settled ? name : `${verb}…`}
        </span>
        {failed ? (
          <span className="wx-deliverable__detail">{resultText(block) || '请检查参数后重试'}</span>
        ) : (
          <span className="wx-deliverable__detail">
            {path ?? '正在准备文件…'}
            {settled && path !== undefined && <DeliverableSize path={path} sessionId={sessionId} />}
          </span>
        )}
      </span>

      <span className="wx-deliverable__tag">{KIND_LABELS[kind]}</span>

      {settled && !failed && path !== undefined && (
        <button
          type="button"
          className="wx-deliverable__open"
          title="在应用中打开"
          onClick={() => void openExternally(path)}
        >
          <P.IconRightUpOutline14 size={12} />
        </button>
      )}

      <button
        type="button"
        className="wx-deliverable__open"
        disabled={path === undefined || (!settled && !failed)}
        title={!settled && !failed ? '文件生成完成后可查看' : undefined}
        onClick={open}
      >
        {settled || failed ? '查看' : '生成中'}
      </button>
    </div>
  )
}

/** 文件大小（经 `workspaceFiles.stat` 读；失败时不显示）。 */
function DeliverableSize({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element | null {
  const [size, setSize] = React.useState<number | null>(null)

  React.useEffect(() => {
    let alive = true
    void callPreviewRpc<{ size: number }>('workspaceFiles.stat', { path, sessionId })
      .then((value) => {
        if (alive && typeof value?.size === 'number') setSize(value.size)
      })
      .catch(() => {
        /* 读不到大小就不显示 */
      })
    return () => {
      alive = false
    }
  }, [path, sessionId])

  if (size === null) return null
  const text = formatSize(size)
  if (text === '') return null
  return <span className="wx-deliverable__size"> · {text}</span>
}

/** 图片交付物的缩略图：经预览器 RPC 读字节，失败时回退到通用图标。 */
function DeliverableThumb({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element {
  const [url, setUrl] = React.useState<string | null>(null)
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    let alive = true
    let objectUrl: string | null = null
    void callPreviewRpc<{ base64: string; mime: string }>('workspaceFiles.readBytes', { path, sessionId })
      .then((value) => {
        if (!alive) return
        const binary = atob(value.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: value.mime || 'image/png' }))
        setUrl(objectUrl)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [path, sessionId])

  if (failed || url === null) return <KindIcon kind="image" size={16} />
  return <img className="wx-deliverable__thumbImg" src={url} alt="" />
}
