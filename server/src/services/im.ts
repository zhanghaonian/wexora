/**
 * IM webhook 集成（P7-12，最小版）。
 *
 * 支持飞书 / 钉钉 / 企微常见的 text 消息 webhook；不处理签名 / 加密。
 */
import { assertToolNetworkTarget } from './networkPolicy.js'
import { ToolError } from './urlGuard.js'

export async function sendImWebhook(
  url: string,
  text: string,
  opts?: { allowPrivate?: boolean; allowLoopback?: boolean },
): Promise<{ ok: boolean; status?: number; code?: string; error?: string }> {
  const target = String(url ?? '').trim()
  try {
    // T-11：默认拒绝回环 / 内网 / 云元数据（模型直接调 im_send 不自带 allowPrivate / allowLoopback）；
    // 本地桥接 webhook 调用方可显式传 allowLoopback: true，仍受 isHostAllowed 白名单约束。
    await assertToolNetworkTarget(target, opts)
  } catch (error) {
    if (error instanceof ToolError) {
      return { ok: false, code: error.code, error: error.message }
    }
    return { ok: false, code: 'NETWORK_BLOCKED', error: error instanceof Error ? error.message : String(error) }
  }
  try {
    const response = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', msgtype: 'text', content: { text }, text: { content: text } }),
      signal: AbortSignal.timeout(15_000),
    })
    return { ok: response.ok, status: response.status }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}
