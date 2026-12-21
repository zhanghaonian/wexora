/**
 * IM webhook 集成（P7-12，最小版）。
 *
 * 支持飞书 / 钉钉 / 企微常见的 text 消息 webhook；不处理签名 / 加密。
 */
import { isHostAllowed } from './networkPolicy.js'

export async function sendImWebhook(
  url: string,
  text: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const target = String(url ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    return { ok: false, error: 'invalid webhook url' }
  }
  if (!isHostAllowed(parsed.hostname)) return { ok: false, error: `host not allowed: ${parsed.hostname}` }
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
