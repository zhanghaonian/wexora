/**
 * bot 成员 / who-can-ask（P2）。
 *
 * owner 永远可以；`bot.members` 里命中 `source + id`（有 workspaceId 时还要
 * 匹配 workspace）的 sender 可以。未授权请求由 connector 回一条 note，并在
 * bot Home Chat 建一条 owner 审批 item。
 */
import type { BotMember, BotRecord } from './bots.js'
import type { BotInboundMessage } from './botConnectors.js'

export function isOwnerSender(sender: BotInboundMessage['sender']): boolean {
  return sender.id === 'owner'
}

export function canAsk(bot: BotRecord, sender: BotInboundMessage['sender']): boolean {
  if (isOwnerSender(sender)) return true
  return bot.members.some((member) => {
    if (member.source !== sender.source) return false
    if (member.id !== sender.id) return false
    if (member.workspaceId === undefined || sender.workspaceId === undefined) return true
    return member.workspaceId === sender.workspaceId
  })
}

export function memberKey(member: BotMember): string {
  return `${member.source}:${member.id}${member.workspaceId === undefined ? '' : `:${member.workspaceId}`}`
}

export function findMember(
  members: BotMember[],
  memberId: string,
  source: string,
): BotMember | undefined {
  return members.find((member) => member.id === memberId && member.source === source)
}
