/**
 * 工具组合 / 宏（P3-12）。
 *
 * 一条宏 = 有序的工具调用序列。每一步的字符串参数支持
 * `{{steps.0.content}}` / `{{steps.1.output}}` 插值，引用前面步骤的结果。
 * 只做顺序执行，不做条件分支；复杂编排用 workflow。
 */
import { randomUUID } from 'node:crypto'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { ensureDataDir } from '../store/paths.js'
import path from 'node:path'
import fs from 'node:fs'

export interface MacroStep {
  tool: string
  args: Record<string, unknown>
}

export interface ToolMacro {
  id: string
  name: string
  description: string
  steps: MacroStep[]
  createdAt: number
}

export interface MacroRunResult {
  macroId: string
  status: 'finished' | 'failed'
  steps: Array<{ index: number; tool: string; ok: boolean; content: string; error?: string }>
  error?: string
}

export interface MacroRunner {
  run(name: string, args: Record<string, unknown>): Promise<{ content?: string; output?: unknown; isError?: boolean }>
}

const FILE = path.join(ensureDataDir(), 'tool-macros.json')

function load(): ToolMacro[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { macros?: ToolMacro[] }
    return Array.isArray(parsed.macros) ? parsed.macros : []
  } catch {
    return []
  }
}

let macros: ToolMacro[] = load()

function persist(): void {
  safeAtomicWriteFileSync(FILE, JSON.stringify({ macros }, null, 2), 'tool-macros')
}

export function listMacros(): ToolMacro[] {
  return macros.map((macro) => ({ ...macro, steps: macro.steps.map((step) => ({ ...step, args: { ...step.args } })) }))
}

export function createMacro(input: { name: string; description?: string; steps: MacroStep[] }): ToolMacro {
  const name = String(input.name ?? '').trim()
  if (name.length === 0) throw new Error('macro name is required')
  if (!Array.isArray(input.steps) || input.steps.length === 0) throw new Error('macro needs at least one step')
  const macro: ToolMacro = {
    id: `macro-${randomUUID()}`,
    name,
    description: String(input.description ?? '').trim(),
    steps: input.steps.map((step) => ({
      tool: String(step.tool ?? '').trim(),
      args: { ...(step.args ?? {}) },
    })),
    createdAt: Date.now(),
  }
  macros.push(macro)
  persist()
  return macro
}

export function removeMacro(id: string): boolean {
  const before = macros.length
  macros = macros.filter((macro) => macro.id !== id)
  if (macros.length === before) return false
  persist()
  return true
}

function interpolate(value: unknown, results: Array<{ content: string; output?: unknown }>): unknown {
  if (typeof value === 'string') {
    return value.replace(/\{\{steps\.(\d+)\.(content|output)\}\}/g, (match, index: string, field: string) => {
      const step = results[Number(index)]
      if (step === undefined) return match
      if (field === 'content') return step.content
      return typeof step.output === 'string' ? step.output : JSON.stringify(step.output ?? null)
    })
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, results))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = interpolate(item, results)
    }
    return out
  }
  return value
}

/** 顺序执行宏；默认遇到失败停止。 */
export async function runMacro(
  id: string,
  runner: MacroRunner,
  options: { continueOnError?: boolean } = {},
): Promise<MacroRunResult> {
  const macro = macros.find((item) => item.id === id)
  if (macro === undefined) throw new Error(`macro not found: ${id}`)
  const results: Array<{ content: string; output?: unknown }> = []
  const steps: MacroRunResult['steps'] = []
  for (let index = 0; index < macro.steps.length; index += 1) {
    const step = macro.steps[index] as MacroStep
    const args = interpolate(step.args, results) as Record<string, unknown>
    try {
      const result = await runner.run(step.tool, args)
      const content = result.content ?? (typeof result.output === 'string' ? result.output : JSON.stringify(result.output ?? null))
      results.push({ content, output: result.output })
      steps.push({ index, tool: step.tool, ok: result.isError !== true, content })
      if (result.isError === true && options.continueOnError !== true) {
        return { macroId: id, status: 'failed', steps, error: content }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      steps.push({ index, tool: step.tool, ok: false, content: message, error: message })
      if (options.continueOnError !== true) {
        return { macroId: id, status: 'failed', steps, error: message }
      }
    }
  }
  return { macroId: id, status: 'finished', steps }
}
