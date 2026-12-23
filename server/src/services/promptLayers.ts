/**
 * 提示词分层注入（P1-7）。
 *
 * 对齐 FastPlan 的提示词注入框架：
 *   - **contract / identity**：内核或完整替换包提供，项目 / 会话不能改；
 *   - **guidance（operator）**：系统管理员 / 租户管理员，稳定、可版本化；
 *   - **guidance（trusted project）**：项目维护者 + 管理员显式信任；
 *   - **data（untrusted project）**：仓库内容，默认走 **user** 通道；
 *   - **session note**：会话所有者，默认走 user；
 *   - **hook prompt**：可编辑的提示词段，按信任决定通道；
 *   - **runtime facts**：网关 / 内核 / 工具，按 kind 决定通道。
 *
 * 七条硬规则（与 FastPlan 一致）：
 *   1. base 只有 inherit / replace 两态；补充内容永不进 base；
 *   2. 同一份内容只有一个通道；
 *   3. 不自动提升：项目 / 会话 / hook 默认 user，提升为 developer 需要显式信任；
 *   4. contract 与 identity 不参与合并；
 *   5. 稳定内容前置，易变内容尾部；
 *   6. 每次 resume 重新下发 developer；
 *   7. 项目文件是「输入」，不是「授权」。
 *
 * 本模块只做**组装**，不做存储 / 版本 / 审计（那些在 settings / audit 域）。
 */

export type PromptSlot = 'contract' | 'identity' | 'guidance' | 'hook' | 'sessionNote' | 'runtime'

/** 项目文件的通道：默认 user（不可信），显式信任后 developer。 */
export type ProjectChannel = 'user' | 'developer'

export interface PromptFile {
  contract?: string
  identity?: string
  guidance?: string
  hook?: string
}

export interface BuildPromptInput {
  preset?: string
  skills?: string
  memory?: string
  bot?: string
  env?: string
  project?: PromptFile
  projectChannel?: ProjectChannel
  sessionNote?: string
  runtime?: string
}

export interface BuiltPrompt {
  /** 进 developer / base 通道的内容。 */
  system: string
  /** 进 user 通道的内容（项目 guidance / hook / 会话备注）。 */
  user: string
}

const SLOT_HEADINGS: Record<string, keyof PromptFile> = {
  contract: 'contract',
  identity: 'identity',
  guidance: 'guidance',
  hook: 'hook',
}

/**
 * 解析 `WEXORA.md` / `AGENTS.md` 的槽位文件。
 *
 * 只认顶层 `##` 标题；`###` 及以下属于该槽位正文。未知标题记 warning、
 * 不上送。禁止 `@import` / include / 变量展开（不做自由 Markdown 拼接）。
 */
export function parsePromptFile(text: string): PromptFile {
  const out: PromptFile = {}
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let current: keyof PromptFile | undefined
  let buffer: string[] = []
  const flush = (): void => {
    if (current === undefined) return
    const value = buffer.join('\n').trim()
    if (value.length > 0) out[current] = value
    buffer = []
  }
  for (const line of lines) {
    const match = line.match(/^##\s+(.+?)\s*$/)
    if (match !== null) {
      flush()
      const key = SLOT_HEADINGS[match[1]!.toLowerCase()]
      current = key
      continue
    }
    if (current !== undefined) buffer.push(line)
  }
  flush()
  return out
}

function join(parts: readonly string[]): string {
  return parts.filter((part) => part.trim().length > 0).join('\n\n')
}

/**
 * 组装提示词。返回 `{ system, user }`：
 *   - `system` 进 developer / base；
 *   - `user` 进 user 通道（项目 guidance / hook / 会话备注）。
 *
 * 项目内容默认走 user；只有 `projectChannel === 'developer'`（管理员显式
 * 信任）才进 system。这样「项目文件里的指令」不会自动获得更高权限。
 */
export function buildPrompt(input: BuildPromptInput): BuiltPrompt {
  const systemParts: string[] = []
  const userParts: string[] = []

  // 稳定内容前置：预设 / 技能 / 记忆 / bot 身份。
  if (input.preset !== undefined) systemParts.push(input.preset)
  if (input.skills !== undefined) systemParts.push(input.skills)
  if (input.memory !== undefined) systemParts.push(input.memory)
  if (input.bot !== undefined) systemParts.push(input.bot)

  const project = input.project
  if (project !== undefined) {
    const guidance = project.guidance
    const hook = project.hook
    if (input.projectChannel === 'developer') {
      if (guidance !== undefined) systemParts.push(guidance)
      if (hook !== undefined) systemParts.push(hook)
    } else {
      if (guidance !== undefined) userParts.push(guidance)
      if (hook !== undefined) userParts.push(hook)
    }
    // contract / identity 不参与合并：项目文件里的同名单纯忽略。
  }

  if (input.sessionNote !== undefined) userParts.push(input.sessionNote)

  // 易变内容尾部：运行时环境 / 工具清单。
  if (input.env !== undefined) systemParts.push(input.env)
  if (input.runtime !== undefined) systemParts.push(input.runtime)

  return { system: join(systemParts), user: join(userParts) }
}

/** 只取 system 通道（给只需要系统提示的调用方）。 */
export function buildSystemPrompt(input: BuildPromptInput): string {
  return buildPrompt(input).system
}
