/**
 * 智能体页的共享件：文案解析、状态标签、按钮 / 空态 / 错误文本与整页 CSS。
 *
 * 视觉走 `--wx-*`（桥接框架的 `--dsw-*`），与「智能体 / 机器人 / MCP 与技能」
 * 同一条流：卡片圆角 12、标题 15/22、说明 12.5/19、空态虚线框。
 */

import React from 'react'
import { zh , AgentKey } from '../locales'
import type {
  PermissionCategory,
  PlanItemStatus,
  PlanStatus,
  TaskStatus,
  ToolPermissionMode,
} from '../host'

export type Translate = (key: AgentKey, params?: Record<string, string>) => string

/** 运行 `t(key, params)`：把 `{name}` 之类的占位替换掉。 */
export function formatText(template: string, params?: Record<string, string>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] !== undefined ? params[key] : match,
  )
}

export function translateFactory(locale: string): Translate {
  const table = locale.startsWith('zh') ? zh : undefined
  return (key, params) => {
    const template = table?.[key] ?? zh[key]
    return formatText(template, params)
  }
}

export function messageOf(error: unknown, t: Translate): string {
  if (error instanceof Error) {
    if (error.message === 'backend-unavailable') return t('unavailable')
    return error.message
  }
  return String(error)
}

// ------------------------------------------------------------------ 会话投影

/** 框架会话投影的 key 面（`session.projections.faceOf(key)`）。 */
export interface ProjectionFace {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

export type ProjectionFaceResolver = (
  sessionId: string | undefined,
  key: string,
) => ProjectionFace | undefined

/**
 * 订阅框架会话投影（`session/projection` 帧：host 侧计算、last-wins）。
 * 返回 `undefined` 表示该 key 还没有值（能力缺失，或该域尚无数据）。
 *
 * 计划 / 任务 / 目标在对话里被 agent 改动时，这里会即时收到新值，
 * 不必等页面刷新。
 */
export function useProjection<T>(
  resolve: ProjectionFaceResolver | undefined,
  sessionId: string | undefined,
  key: string,
): T | undefined {
  const getSnapshot = React.useCallback((): T | undefined => {
    if (resolve === undefined) return undefined
    return resolve(sessionId, key)?.getSnapshot() as T | undefined
  }, [resolve, sessionId, key])
  const subscribe = React.useCallback((listener: () => void): (() => void) => {
    if (resolve === undefined) return () => {}
    const face = resolve(sessionId, key)
    if (face === undefined) return () => {}
    return face.subscribe(listener)
  }, [resolve, sessionId, key])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

// ------------------------------------------------------------------ 状态词

export function planStatusLabel(t: Translate, status: PlanStatus): string {
  switch (status) {
    case 'pending':
      return t('planStatusPending')
    case 'approved':
      return t('planStatusApproved')
    case 'rejected':
      return t('planStatusRejected')
    default:
      return t('planStatusCancelled')
  }
}

export function planStatusColor(status: PlanStatus): string {
  switch (status) {
    case 'approved':
      return 'var(--wx-success)'
    case 'rejected':
      return 'var(--wx-error)'
    case 'cancelled':
      return 'var(--wx-label-tertiary)'
    default:
      return 'var(--wx-state-business-primary)'
  }
}

export function planItemStatusLabel(t: Translate, status: PlanItemStatus): string {
  switch (status) {
    case 'in_progress':
      return t('planItemStatusInProgress')
    case 'completed':
      return t('planItemStatusCompleted')
    case 'blocked':
      return t('planItemStatusBlocked')
    default:
      return t('planItemStatusPending')
  }
}

export function taskStatusLabel(t: Translate, status: TaskStatus): string {
  switch (status) {
    case 'in_progress':
      return t('taskStatusDoing')
    case 'completed':
      return t('taskStatusDone')
    case 'blocked':
      return t('taskStatusBlocked')
    default:
      return t('taskStatusTodo')
  }
}

export function taskStatusColor(status: TaskStatus): string {
  switch (status) {
    case 'completed':
      return 'var(--wx-success)'
    case 'in_progress':
      return 'var(--wx-state-business-primary)'
    case 'blocked':
      return 'var(--wx-error)'
    default:
      return 'var(--wx-label-tertiary)'
  }
}

export function permissionModeLabel(t: Translate, mode: ToolPermissionMode): string {
  switch (mode) {
    case 'allow':
      return t('permissionAllow')
    case 'ask':
      return t('permissionAsk')
    case 'deny':
      return t('permissionDeny')
    default:
      return t('permissionDefault')
  }
}

export function categoryLabel(category: PermissionCategory): string {
  return category
}

// ------------------------------------------------------------------ 小组件

export function StatusChip(props: { label: string; color: string }): React.ReactNode {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        height: 20,
        padding: '0 8px',
        borderRadius: 999,
        background: 'var(--wx-bg-layer-1)',
        color: props.color,
        fontSize: 11,
        lineHeight: '20px',
        whiteSpace: 'nowrap',
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: props.color, flex: 'none' }} />
      {props.label}
    </span>
  )
}

export function EmptyState(props: { text: string }): React.ReactNode {
  return <div className="wx-agent-empty">{props.text}</div>
}

export function ErrorText(props: { text: string }): React.ReactNode {
  if (props.text.length === 0) return null
  return <p className="wx-agent-error">{props.text}</p>
}

export function Hint(props: { text: string }): React.ReactNode {
  return <p className="wx-agent-hint">{props.text}</p>
}

export function AgentButton(props: {
  label: string
  onClick: () => void
  variant?: 'default' | 'primary' | 'danger'
  disabled?: boolean
  title?: string
}): React.ReactNode {
  const variant = props.variant ?? 'default'
  return (
    <button
      type="button"
      className={`wx-agent-btn${variant === 'default' ? '' : ` wx-agent-btn-${variant}`}`}
      onClick={props.onClick}
      disabled={props.disabled}
      title={props.title ?? props.label}
      aria-label={props.label}
    >
      {props.label}
    </button>
  )
}

export function IconButton(props: {
  label: string
  onClick: () => void
  disabled?: boolean
  children?: React.ReactNode
}): React.ReactNode {
  return (
    <button
      type="button"
      className="wx-agent-icon-btn"
      onClick={props.onClick}
      disabled={props.disabled}
      title={props.label}
      aria-label={props.label}
    >
      {props.children ?? '×'}
    </button>
  )
}

export function AgentIcon(props: { size?: number }): React.ReactNode {
  const size = props.size ?? 16
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3.5 13.9 8l4.6 1.2-3.4 3.2.8 4.7L12 15l-3.9 2.1.8-4.7-3.4-3.2L10.1 8 12 3.5Z"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M5 18.5h14" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
    </svg>
  )
}

// ------------------------------------------------------------------ CSS

export const AGENT_CSS = `
.wx-agent-page{display:flex;flex-direction:column;gap:0;color:var(--wx-label-primary)}
.wx-agent-title-row{display:flex;align-items:center;gap:10px}
.wx-agent-title-icon{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;
  border-radius:9px;background:var(--wx-bg-layer-1);color:var(--wx-label-secondary);flex:none}
.wx-agent-title{margin:0;font-size:20px;line-height:28px;font-weight:650;letter-spacing:-.01em}
.wx-agent-subtitle{margin:2px 0 0;color:var(--wx-label-tertiary);font-size:12.5px;line-height:18px}
.wx-agent-tabs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px 20px;margin-top:20px;padding-bottom:14px;border-bottom:1px solid var(--wx-border-l2)}
.wx-agent-tab-group{display:flex;flex-direction:column;align-items:flex-start;gap:7px;min-width:0}
.wx-agent-tab-group__label{font-size:11.5px;line-height:18px;font-weight:600;color:var(--wx-label-tertiary);letter-spacing:.03em;padding-left:2px}
.wx-agent-tab-group__items{display:flex;flex-wrap:wrap;gap:5px}
@media (max-width:1100px){.wx-agent-tabs{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:640px){.wx-agent-tabs{grid-template-columns:1fr}}
.wx-agent-tab{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 10px;
  border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wx-label-secondary);
  font:inherit;font-size:12.5px;line-height:26px;font-weight:400;cursor:pointer;white-space:nowrap}
.wx-agent-tab:hover{color:var(--wx-label-primary);background:var(--wx-interactive-bg-hover)}
.wx-agent-tab[data-active="true"]{color:var(--wx-state-business-primary);font-weight:500;
  border-color:color-mix(in srgb,var(--wx-state-business-primary) 25%,transparent);
  background:color-mix(in srgb,var(--wx-state-business-primary) 12%,transparent)}
.wx-agent-count{font-size:12px;line-height:18px;padding:0 8px;border-radius:999px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-tertiary)}
.wx-agent-section{margin-top:16px;display:flex;flex-direction:column;gap:12px}
.wx-agent-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;
  margin-bottom:2px;flex-wrap:wrap}
.wx-agent-section-head--start{justify-content:flex-start;gap:8px}
.wx-agent-section-head--start .wx-agent-select{max-width:210px;height:32px}
.wx-agent-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wx-agent-search{box-sizing:border-box;width:230px;height:34px;padding:0 12px;border-radius:10px;
  border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  font:inherit;font-size:13px;outline:none}
.wx-agent-search::placeholder{color:var(--wx-label-tertiary)}
.wx-agent-search:focus{border-color:var(--wx-label-primary)}
.wx-agent-field{box-sizing:border-box;width:100%;height:36px;padding:0 12px;border-radius:10px;
  border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  font:inherit;font-size:13px;outline:none}
.wx-agent-field:focus{border-color:var(--wx-label-primary)}
.wx-agent-textarea{min-height:88px;padding:10px 12px;resize:vertical;line-height:19px}
.wx-agent-select{box-sizing:border-box;height:34px;padding:0 10px;border-radius:10px;
  border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  font:inherit;font-size:13px;outline:none;cursor:pointer}
.wx-agent-card{border:1px solid var(--wx-border-l2);border-radius:12px;background:var(--wx-bg-layer-2);
  padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.wx-agent-card-head{display:flex;align-items:flex-start;gap:10px;min-width:0}
.wx-agent-card-body{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.wx-agent-card-title{margin:0;font-size:15px;line-height:22px;font-weight:600;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-agent-card-desc{margin:0;color:var(--wx-label-tertiary);font-size:12.5px;line-height:19px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-agent-row{display:flex;align-items:center;gap:10px;padding:9px 0;min-width:0}
.wx-agent-row+.wx-agent-row{border-top:1px solid var(--wx-border-l2)}
.wx-agent-row-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.wx-agent-row-title{font-size:13.5px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-agent-row-meta{color:var(--wx-label-tertiary);font-size:11.5px;line-height:17px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-agent-approval-args{margin-top:2px}
.wx-agent-approval-args>summary{cursor:pointer;color:var(--wx-label-tertiary);font-size:11.5px;line-height:17px}
.wx-agent-approval-args>pre{margin:6px 0 0;padding:8px 10px;max-height:180px;overflow:auto;
  background:var(--wx-bg-layer-1);border:1px solid var(--wx-border-l2);border-radius:8px;
  font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-word}
.wx-agent-rule-form{display:grid;grid-template-columns:minmax(120px,1fr) 110px minmax(140px,1.2fr) 110px minmax(140px,1fr) auto;
  gap:8px;padding:10px 0 12px;border-bottom:1px solid var(--wx-border-l2)}
.wx-agent-input{height:30px;padding:0 10px;border:1px solid var(--wx-border-l2);border-radius:8px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-primary);font-size:12.5px;min-width:0}
.wx-agent-input:focus{outline:none;border-color:var(--wx-state-business-primary)}
.wx-agent-backup-check{display:inline-flex;align-items:center;gap:6px;color:var(--wx-label-secondary);
  font-size:12px;line-height:18px;white-space:nowrap}
.wx-agent-backup-check input{accent-color:var(--wx-state-business-primary)}
.wx-agent-workflow-editor{width:100%;min-height:320px;padding:12px;border:1px solid var(--wx-border-l2);
  border-radius:12px;background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:18px;
  resize:vertical;tab-size:2}
.wx-agent-workflow-editor:focus{outline:none;border-color:var(--wx-state-business-primary)}
@media (max-width:900px){.wx-agent-rule-form{grid-template-columns:1fr 1fr}}
.wx-agent-chip{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-tertiary);font-size:11px;line-height:20px;white-space:nowrap}
.wx-agent-empty{padding:38px 20px;text-align:center;color:var(--wx-label-tertiary);
  font-size:13px;border:1px dashed var(--wx-border-l2);border-radius:12px}
.wx-agent-notice{margin:0;color:var(--wx-success);font-size:12px;line-height:18px}
.wx-agent-error{margin:0;color:var(--wx-error);font-size:12px;line-height:18px}
.wx-agent-hint{margin:0;color:var(--wx-label-tertiary);font-size:12px;line-height:18px}
.wx-agent-btn{box-sizing:border-box;height:30px;padding:0 12px;border:1px solid var(--wx-border-l2);
  background:0 0;color:var(--wx-label-primary);border-radius:8px;font-size:13px;line-height:20px;
  font-family:inherit;cursor:pointer;white-space:nowrap}
.wx-agent-btn:hover:not(:disabled){background:var(--wx-interactive-bg-hover)}
.wx-agent-btn:disabled{opacity:.4;cursor:default}
.wx-agent-btn-primary{border-color:var(--wx-button-primary-fill);background:var(--wx-button-primary-fill);
  color:var(--wx-label-primary-foreground)}
.wx-agent-btn-primary:hover:not(:disabled){background:var(--wx-button-primary-fill);filter:brightness(1.04)}
.wx-agent-btn-danger{border-color:transparent;color:var(--wx-error)}
.wx-agent-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--wx-error) 10%,transparent)}
.wx-agent-icon-btn{flex:none;width:28px;height:28px;border-radius:8px;border:1px solid transparent;
  background:transparent;color:var(--wx-label-tertiary);font-size:16px;line-height:1;cursor:pointer}
.wx-agent-icon-btn:hover:not(:disabled){background:var(--wx-bg-layer-1);color:var(--wx-label-primary)}
.wx-agent-icon-btn:disabled{opacity:.4;cursor:default}
.wx-agent-switch{box-sizing:border-box;flex:none;width:40px;height:24px;padding:2px;border:0;border-radius:999px;
  background:var(--wx-border-l3);cursor:pointer;transition:background .16s var(--wx-ease-in-out);
  display:inline-flex;align-items:center}
.wx-agent-switch[data-on="true"]{background:var(--wx-success);justify-content:flex-end}
.wx-agent-switch:disabled{opacity:.4;cursor:default}
.wx-agent-switch-dot{width:20px;height:20px;border-radius:999px;background:#fff;
  box-shadow:var(--wx-shadow-lv1,0 1px 2px rgba(0,0,0,.2))}
.wx-agent-tags{display:flex;flex-wrap:wrap;gap:4px}
.wx-agent-tag{display:inline-flex;align-items:center;border-radius:5px;padding:1px 6px;font-size:11px;
  line-height:16px;white-space:nowrap;border:1px solid var(--wx-border-l3);color:var(--wx-label-secondary);
  background:0 0}
.wx-agent-prompt{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;
  padding:24px;background:var(--wx-bg-mask-3,rgba(15,17,21,.32))}
.wx-agent-prompt-card{box-sizing:border-box;width:100%;max-width:720px;max-height:84vh;overflow:auto;
  border:1px solid var(--wx-border-l2);border-radius:16px;background:var(--wx-bg-layer-3);
  box-shadow:var(--wx-shadow-lv3,0 18px 48px rgba(0,0,0,.3));padding:18px 20px;color:var(--wx-label-primary)}
.wx-agent-prompt-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.wx-agent-prompt-title{margin:0;font-size:17px;line-height:24px;font-weight:650}
.wx-agent-prompt-body{margin:12px 0 0;padding:14px;border-radius:12px;background:var(--wx-bg-layer-1);
  font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;line-height:19px;
  white-space:pre-wrap;overflow-wrap:anywhere;max-height:56vh;overflow:auto}
`
