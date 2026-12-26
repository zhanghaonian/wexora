/**
 * Diff 卡使用的轻量桥接助手（独立成小模块，便于复用现有 RPC 桥与当前会话查询）。
 */
import { getCurrentSession } from '@/features/preview/right-panel-store'
import { callRpc as bridgeCallRpc } from './rpc-bridge'

export function getCurrentSessionSafe(): string | undefined {
  return getCurrentSession()
}

export async function callRpc(endpoint: string, payload: unknown): Promise<unknown> {
  return bridgeCallRpc(endpoint, payload)
}
