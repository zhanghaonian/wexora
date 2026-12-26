/**
 * U-11：智能体页全部标签的目录（供命令面板深链与导航过滤共用）。
 * 与 `AgentSection.tsx` 的 `TABS` 一一对应，避免面板只暴露其中 3 个标签。
 */
import type { AgentKey } from './locales'

export interface AgentTabCatalogItem {
  id: string
  key: AgentKey
}

export const AGENT_TAB_CATALOG: ReadonlyArray<AgentTabCatalogItem> = [
  { id: 'plans', key: 'tabPlans' },
  { id: 'tasks', key: 'tabTasks' },
  { id: 'goals', key: 'tabGoals' },
  { id: 'subagents', key: 'tabSubagents' },
  { id: 'workflow', key: 'tabWorkflow' },
  { id: 'presets', key: 'tabPresets' },
  { id: 'tools', key: 'tabTools' },
  { id: 'permissions', key: 'tabPermissions' },
  { id: 'approvals', key: 'tabApprovals' },
  { id: 'rules', key: 'tabRules' },
  { id: 'hooks', key: 'tabHooks' },
  { id: 'memory', key: 'tabMemory' },
  { id: 'git', key: 'tabGit' },
  { id: 'audit', key: 'tabAudit' },
  { id: 'backup', key: 'tabBackup' },
  { id: 'usage', key: 'tabUsage' },
  { id: 'compare', key: 'tabCompare' },
  { id: 'trace', key: 'tabTrace' },
]
