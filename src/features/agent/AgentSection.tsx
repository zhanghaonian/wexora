/**
 * 「智能体」页（侧栏入口在「插件」上方）。
 *
 * 形态对齐桌面版的管理页：页标题 + 五个标签页（计划 / 任务 / 工具 /
 * 工具权限 / 记忆），数据来自 Wexora 后端（`plan.*` / `task.*` / `tool.*` /
 * `toolPermission.*` / `memory.*`，见 `host.ts`）。
 *
 * 视觉走 `--wx-*`（桥接框架的 `--dsw-*`），与「智能体 / 机器人 / MCP 与技能」
 * 同一条流：卡片圆角 12、标题 15/22、说明 12.5/19、空态虚线框。
 */

import React from 'react'
import { AGENT_NS } from './locales'
import type { AgentKey } from './locales'
import type { AgentHost } from './host'
import { PlansTab } from './tabs/PlansTab'
import { TasksTab } from './tabs/TasksTab'
import { ToolsTab } from './tabs/ToolsTab'
import { PermissionsTab } from './tabs/PermissionsTab'
import { ApprovalsTab } from './tabs/ApprovalsTab'
import { AuditTab } from './tabs/AuditTab'
import { BackupTab } from './tabs/BackupTab'
import { WorkflowTab } from './tabs/WorkflowTab'
import { UsageTab } from './tabs/UsageTab'
import { CompareTab } from './tabs/CompareTab'
import { GitTab } from './tabs/GitTab'
import { TraceTab } from './tabs/TraceTab'
import { GoalTab } from './tabs/GoalTab'
import { SubagentsTab } from './tabs/SubagentsTab'
import { MemoryTab } from './tabs/MemoryTab'
import { PresetsTab } from './tabs/PresetsTab'
import {
  AGENT_CSS,
  AgentIcon,
  Hint,
  translateFactory,
  type ProjectionFaceResolver,
  type Translate,
} from './tabs/shared'

export interface AgentSectionInjected {
  t: Translate
  /** 当前 active locale（`zh` / `en`）。 */
  getLocale: () => string
  host: AgentHost
  /** 当前会话 id（计划 / 任务 / 目标 / 会话态记忆要用）。 */
  currentSessionId: () => string | undefined
  subscribeSessions: (listener: () => void) => () => void
  /** 当前工作区 id（工作区作用域记忆要用）。 */
  currentWorkspaceId: () => string | undefined
  /** 订阅框架会话投影（计划 / 任务 / 目标实时刷新）。 */
  projectionFace: ProjectionFaceResolver
}

export interface AgentSectionProps extends Partial<AgentSectionInjected> {}

type TabId = 'plans' | 'tasks' | 'goals' | 'subagents' | 'tools' | 'permissions' | 'approvals' | 'audit' | 'backup' | 'workflow' | 'usage' | 'trace' | 'memory' | 'compare' | 'git' | 'presets'

/** P3-46：标签按「概览 / 行为 / 安全 / 数据」分组，避免平铺（P1-2 起 16 个）。 */
const GROUPS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'behavior', label: '行为' },
  { id: 'security', label: '安全' },
  { id: 'data', label: '数据' },
]

const TABS: Array<{ id: TabId; key: AgentKey; group: string }> = [
  { id: 'plans', key: 'tabPlans', group: 'overview' },
  { id: 'tasks', key: 'tabTasks', group: 'overview' },
  { id: 'goals', key: 'tabGoals', group: 'overview' },
  { id: 'subagents', key: 'tabSubagents', group: 'overview' },
  { id: 'workflow', key: 'tabWorkflow', group: 'overview' },
  { id: 'presets', key: 'tabPresets', group: 'overview' },
  { id: 'tools', key: 'tabTools', group: 'behavior' },
  { id: 'permissions', key: 'tabPermissions', group: 'behavior' },
  { id: 'approvals', key: 'tabApprovals', group: 'behavior' },
  { id: 'memory', key: 'tabMemory', group: 'behavior' },
  { id: 'git', key: 'tabGit', group: 'security' },
  { id: 'audit', key: 'tabAudit', group: 'security' },
  { id: 'backup', key: 'tabBackup', group: 'security' },
  { id: 'usage', key: 'tabUsage', group: 'data' },
  { id: 'compare', key: 'tabCompare', group: 'data' },
  { id: 'trace', key: 'tabTrace', group: 'data' },
]

const noopSubscribe = (): (() => void) => () => {}

export function AgentSection(props: AgentSectionProps): React.ReactNode {
  const locale = props.getLocale?.() ?? 'zh'
  const t = props.t ?? translateFactory(locale)
  const host = props.host
  const subscribe = props.subscribeSessions ?? noopSubscribe
  const getSessionId = props.currentSessionId ?? ((): string | undefined => undefined)
  const getWorkspaceId = props.currentWorkspaceId ?? ((): string | undefined => undefined)
  const projectionFace = props.projectionFace
  const sessionId = React.useSyncExternalStore(subscribe, getSessionId, getSessionId)
  const workspaceId = React.useSyncExternalStore(subscribe, getWorkspaceId, getWorkspaceId)
  const [tab, setTab] = React.useState<TabId>('plans')

  return (
    <div className="wx-agent-page">
      <style>{AGENT_CSS}</style>
      <div className="wx-agent-title-row">
        <span className="wx-agent-title-icon"><AgentIcon size={18} /></span>
        <div>
          <h1 className="wx-agent-title">{t('title')}</h1>
          <p className="wx-agent-subtitle">{t('subtitle')}</p>
        </div>
      </div>

      <div className="wx-agent-tabs" role="tablist" aria-label="智能体管理">
        {GROUPS.map((group) => {
          const items = TABS.filter((item) => item.group === group.id)
          if (items.length === 0) return null
          return (
            <div key={group.id} className="wx-agent-tab-group" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span
                style={{
                  fontSize: 11,
                  lineHeight: '20px',
                  color: 'var(--wx-label-tertiary)',
                  padding: '0 4px',
                  flex: 'none',
                }}
              >
                {group.label}
              </span>
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  className="wx-agent-tab"
                  data-active={tab === item.id}
                  onClick={() => setTab(item.id)}
                >
                  {t(item.key)}
                </button>
              ))}
            </div>
          )
        })}
      </div>

      {host === undefined ? (
        <section className="wx-agent-section">
          <Hint text={t('unavailable')} />
        </section>
      ) : tab === 'plans' ? (
        <PlansTab host={host} t={t} sessionId={sessionId} projectionFace={projectionFace} />
      ) : tab === 'tasks' ? (
        <TasksTab host={host} t={t} sessionId={sessionId} workspaceId={workspaceId} projectionFace={projectionFace} />
      ) : tab === 'goals' ? (
        <GoalTab host={host} t={t} sessionId={sessionId} projectionFace={projectionFace} />
      ) : tab === 'subagents' ? (
        <SubagentsTab host={host} t={t} sessionId={sessionId} />
      ) : tab === 'workflow' ? (
        <WorkflowTab host={host} t={t} sessionId={sessionId} />
      ) : tab === 'presets' ? (
        <PresetsTab host={host} t={t} sessionId={sessionId} />
      ) : tab === 'git' ? (
        <GitTab host={host} t={t} sessionId={sessionId} />
      ) : tab === 'usage' ? (
        <UsageTab host={host} t={t} />
      ) : tab === 'compare' ? (
        <CompareTab host={host} t={t} sessionId={sessionId} />
      ) : tab === 'trace' ? (
        <TraceTab host={host} t={t} sessionId={sessionId} />
      ) : tab === 'tools' ? (
        <ToolsTab host={host} t={t} />
      ) : tab === 'permissions' ? (
        <PermissionsTab host={host} t={t} />
      ) : tab === 'approvals' ? (
        <ApprovalsTab host={host} t={t} sessionId={sessionId} />
      ) : tab === 'audit' ? (
        <AuditTab host={host} t={t} />
      ) : tab === 'backup' ? (
        <BackupTab host={host} t={t} />
      ) : (
        <MemoryTab host={host} t={t} sessionId={sessionId} workspaceId={workspaceId} />
      )}
    </div>
  )
}

export { AGENT_NS }
