/**
 * 宿主插件清单 store（只读）。
 *
 * 事实来源：`@deepseek-ai/dsh-host-plugin-inventory` 的 Remote `pluginInventory/list`。
 * 该服务只在宿主装配了 host-plugin-inventory 时存在；Wexora 没有 host，
 * 因此 store 会如实进入 `unsupported`，UI 显示「未连接宿主」而不是空列表。
 *
 * 协议与框架的 inventory 设置页一致：调用返回 `{ ok, value, error }`，
 * `value.entries` 每项含 entryId / moduleName / enabled / fiberPhase。
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore, messageOf } from './snapshot'

export interface HostInventoryEntry {
  entryId: string
  moduleName: string
  enabled: boolean
  fiberPhase: 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null
}

export interface HostInventoryState {
  status: 'idle' | 'loading' | 'ready' | 'unsupported' | 'error'
  entries: readonly HostInventoryEntry[]
  error: string | null
}

export const emptyHostInventoryState: HostInventoryState = {
  status: 'idle',
  entries: [],
  error: null,
}

interface InventoryResult {
  ok: boolean
  value?: { entries?: readonly HostInventoryEntry[] }
  error?: { code?: string; message?: string }
}

interface InventoryRemoteFace {
  pluginInventory?: {
    list?: () => Promise<InventoryResult>
  }
}

export class HostInventoryStore {
  readonly store: SnapshotStore<HostInventoryState> = createSnapshotStore<HostInventoryState>({
    status: 'idle',
    entries: [],
    error: null,
  })

  constructor(private readonly remote: unknown) {}

  async load(): Promise<void> {
    const face = this.remote as InventoryRemoteFace | undefined
    if (face?.pluginInventory?.list === undefined) {
      this.store.set({ status: 'unsupported', entries: [], error: null })
      return
    }
    this.store.update((draft) => {
      draft.status = 'loading'
      draft.error = null
    })
    try {
      const result = await face.pluginInventory.list!()
      if (!result.ok) {
        throw new Error(result.error?.message ?? result.error?.code ?? 'pluginInventory.list failed')
      }
      this.store.set({
        status: 'ready',
        entries: result.value?.entries ?? [],
        error: null,
      })
    } catch (error) {
      this.store.update((draft) => {
        draft.status = 'error'
        draft.error = messageOf(error)
      })
    }
  }
}
