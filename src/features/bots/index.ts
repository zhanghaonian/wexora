/**
 * bot 域统一出口。
 *
 * 名册入口：`@wexora/client-bots`（`src/features/chat/roster.ts`），
 * 由对话域装配层 apply 进 cordis 客户端运行时。
 */

export { apply, inject, botsInjected } from './client'
export type { BotsSectionInjected } from './client'
export { BotsSidebarSection } from './BotsSidebarSection'
export { NewBotDialog } from './NewBotDialog'
export { BotsPage } from './BotsPage'
export { BotHomePanel } from './BotHomePanel'
export { BotItemView } from './BotItemView'
export { BotAutomationsPanel } from './BotAutomationsPanel'
export { BotConnectorsPanel } from './BotConnectorsPanel'
export { BotMembersPanel } from './BotMembersPanel'
export { BotWorkersPanel } from './BotWorkersPanel'
export { BotRoomView } from './BotRoomView'
export { BotRoomsPanel } from './BotRoomsPanel'
export { getBotsRuntime, setBotsRuntime } from './runtime'
export { ensureBotsCss } from './styles'
export { getSelectedBotId, setSelectedBotId, subscribeSelectedBot, openBotsPage } from './page-state'
export { BOTS_NS, zh, en } from './locales'
export type { BotsDict, BotsKey, Translate } from './locales'
export {
  buildBotsHost,
  botsCallFromConnection,
  botsCallFromConnectionOrOrigin,
} from './host'
export type {
  BotAvatar,
  BotAutomation,
  BotAutomationKind,
  BotAutomationRun,
  BotAutomationSchedule,
  BotCall,
  BotChat,
  BotChatKind,
  BotConnector,
  BotConnectorKind,
  BotCreateInput,
  BotFolder,
  BotItem,
  BotItemCounts,
  BotItemEvent,
  BotItemLink,
  BotItemLinkKind,
  BotItemStatus,
  BotMember,
  BotMemoryView,
  BotPermissionMode,
  BotRecord,
  BotsHost,
  BotUpdatePatch,
  BotWorker,
  BotWorkerStatus,
  BotRoom,
  BotRoomMessage,
} from './host'
