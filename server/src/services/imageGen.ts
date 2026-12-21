/**
 * 文生图（P7-15）。
 *
 * 默认走 OpenAI images API；可用 `WEXORA_IMAGE_API_KEY` / `WEXORA_IMAGE_URL`
 * 覆盖。没有密钥时明确报错，不假装生成成功。
 */
import fs from 'node:fs'
import path from 'node:path'

export interface ImageGenResult {
  ok: boolean
  path: string
  error?: string
}

export async function generateImage(input: {
  prompt: string
  path: string
  apiKey?: string
  url?: string
  model?: string
  size?: string
}): Promise<ImageGenResult> {
  const prompt = String(input.prompt ?? '').trim()
  if (prompt.length === 0) return { ok: false, path: input.path, error: 'prompt is required' }
  const apiKey = input.apiKey ?? process.env['WEXORA_IMAGE_API_KEY'] ?? process.env['OPENAI_API_KEY']
  if (apiKey === undefined || apiKey.length === 0) {
    return { ok: false, path: input.path, error: '缺少 WEXORA_IMAGE_API_KEY / OPENAI_API_KEY' }
  }
  const url = input.url ?? process.env['WEXORA_IMAGE_URL'] ?? 'https://api.openai.com/v1/images/generations'
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: input.model ?? 'gpt-image-1',
        prompt,
        n: 1,
        size: input.size ?? '1024x1024',
        response_format: 'b64_json',
      }),
      signal: AbortSignal.timeout(120_000),
    })
    if (!response.ok) {
      const text = await response.text()
      return { ok: false, path: input.path, error: `HTTP ${response.status}: ${text.slice(0, 300)}` }
    }
    const payload = (await response.json()) as {
      data?: Array<{ b64_json?: string; url?: string }>
    }
    const item = payload.data?.[0]
    if (item?.b64_json !== undefined) {
      fs.mkdirSync(path.dirname(input.path), { recursive: true })
      fs.writeFileSync(input.path, Buffer.from(item.b64_json, 'base64'))
      return { ok: true, path: input.path }
    }
    if (item?.url !== undefined) {
      const image = await fetch(item.url, { signal: AbortSignal.timeout(60_000) })
      if (!image.ok) return { ok: false, path: input.path, error: `download failed: HTTP ${image.status}` }
      fs.mkdirSync(path.dirname(input.path), { recursive: true })
      fs.writeFileSync(input.path, Buffer.from(await image.arrayBuffer()))
      return { ok: true, path: input.path }
    }
    return { ok: false, path: input.path, error: 'response has no image data' }
  } catch (error) {
    return { ok: false, path: input.path, error: error instanceof Error ? error.message : String(error) }
  }
}
