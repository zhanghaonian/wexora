/**
 * MCP 与技能域统一出口。
 *
 * 名册入口：`@wexora/client-mcp-skills`（在 `src/features/chat/roster.ts` 里），
 * 由对话域装配层 apply 进 cordis 客户端运行时。此处只导出域内能力，不自带 boot。
 */

export { apply, inject, mcpSkillsInjected } from './client'
export { McpSkillsSection, formatText } from './McpSkillsSection'
export type { McpSkillsSectionInjected, McpSkillsSectionProps } from './McpSkillsSection'
export { MCPSKILLS_NS, zh, en } from './locales'
export type { McpSkillsKey } from './locales'
export {
  buildMcpSkillsHost,
  mcpSkillsCallFromConnection,
  mcpSkillsCallFromConnectionOrOrigin,
} from './host'
export type {
  InstalledSkill,
  MarketConnectInput,
  MarketInstallInput,
  MarketListInput,
  MarketMcpEntry,
  MarketMcpTool,
  MarketPage,
  MarketParam,
  MarketSkillEntry,
  MarketSourceInfo,
  McpCreateInput,
  McpRefreshResult,
  McpServerView,
  McpSkillsCall,
  McpSkillsHost,
  McpSkillsSearchHit,
  McpSkillsSearchInput,
  McpSkillsSearchResult,
  McpSkillsSearchScope,
  McpTestResult,
  McpToolInfo,
  McpTransport,
  McpUpdatePatch,
  SkillDirectoryEntry,
  SkillImportResult,
} from './host'
