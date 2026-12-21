/**
 * 模型对比 / A/B（P9-06）。
 */
export interface CompareResult {
  provider: string
  model: string
  text: string
  durationMs: number
  tokens?: number
  error?: string
}

export async function runModelCompare(input: {
  prompt: string
  models: Array<{ provider: string; model: string }>
  runner: (provider: string, model: string, prompt: string) => Promise<{ text: string; tokens?: number }>
}): Promise<{ results: CompareResult[] }> {
  const prompt = String(input.prompt ?? '').trim()
  if (prompt.length === 0) throw new Error('prompt is required')
  const models = (Array.isArray(input.models) ? input.models : []).filter(
    (item) => item !== null && typeof item === 'object' && typeof item.provider === 'string' && typeof item.model === 'string',
  )
  if (models.length === 0) throw new Error('at least one model is required')
  const results: CompareResult[] = []
  for (const model of models.slice(0, 6)) {
    const started = Date.now()
    try {
      const reply = await input.runner(model.provider, model.model, prompt)
      results.push({
        provider: model.provider,
        model: model.model,
        text: reply.text,
        durationMs: Date.now() - started,
        ...(reply.tokens === undefined ? {} : { tokens: reply.tokens }),
      })
    } catch (error) {
      results.push({
        provider: model.provider,
        model: model.model,
        text: '',
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { results }
}
