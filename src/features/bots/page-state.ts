/**
 * 「机器人」页面状态：当前选中的 bot。
 *
 * 侧栏 Bots 区点「设置」→ 打开 bots 页面并选中该 bot；页面刷新后
 * `BotsPage` 从 `getSelectedBotId()` 恢复选择。状态挂 window，避免
 * 动态 import 拆包后多实例。
 */

import { openPage } from '@/features/pages/store'

interface SelectedState {
  botId: string | undefined
  listeners: Set<() => void>
}

const globalRef = window as unknown as { __wexoraBotsSelected?: SelectedState }

function ensureState(): SelectedState {
  if (globalRef.__wexoraBotsSelected === undefined) {
    globalRef.__wexoraBotsSelected = { botId: undefined, listeners: new Set() }
  }
  return globalRef.__wexoraBotsSelected
}

export function getSelectedBotId(): string | undefined {
  return ensureState().botId
}

export function setSelectedBotId(botId: string | undefined): void {
  const state = ensureState()
  if (state.botId === botId) return
  state.botId = botId
  for (const listener of [...state.listeners]) listener()
}

export function subscribeSelectedBot(listener: () => void): () => void {
  const state = ensureState()
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

/** 打开 bots 页面并选中某个 bot（不传则保留当前选择）。 */
export function openBotsPage(botId?: string): void {
  if (botId !== undefined) setSelectedBotId(botId)
  openPage('bots')
}
