import { registerLocalDict } from '../i18n-bridge'
/** U-15：侧栏导航命名空间字典（中英键集严格一致）。 */
import { translate } from '@/features/i18n-bridge'

export const WEXORA_SIDEBAR_NS = 'wexora-sidebar'

export const zh = {
  navAgent: '智能体',
  navBots: '机器人',
  navMcp: 'MCP 与技能',
  expandLeft: '展开左栏',
  collapseLeft: '收起左栏',
  exitFocus: '退出专注模式',
  focusMode: '专注模式（隐藏左右栏）',
  collapseRightPanel: '收起右侧面板',
  expandRightPanel: '展开右侧面板（开始）',
}

export const en: typeof zh = {
  navAgent: 'Agents',
  navBots: 'Bots',
  navMcp: 'MCP & Skills',
  expandLeft: 'Expand sidebar',
  collapseLeft: 'Collapse sidebar',
  exitFocus: 'Exit focus mode',
  focusMode: 'Focus mode (hide sidebars)',
  collapseRightPanel: 'Collapse right panel',
  expandRightPanel: 'Expand right panel (Start)',
}

export type SidebarKey = keyof typeof zh
export const sidebarT = (key: SidebarKey): string => translate(WEXORA_SIDEBAR_NS, key)

registerLocalDict(WEXORA_SIDEBAR_NS, zh, en)
