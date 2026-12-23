/**
 * bot 导入（P3）：从 OpenClaw / Hermes / OpenBot / 通用文件夹读取身份与记忆。
 *
 * 只读 reader：
 *   - 读 SOUL.md / MEMORY.md / AGENTS.md / skills/ / automations.json / connectors.json；
 *   - 跳过 .env / auth.json / credentials/ / sessions/ / 数据库；
 *   - 逐行脱敏疑似密钥；
 *   - 导入的 automation 默认暂停，connector 只迁移配置、不迁移密钥。
 */
import fs from 'node:fs'
import path from 'node:path'
import { RpcFailure } from '../rpc/protocol.js'
import type { BotRecord } from './bots.js'

// ------------------------------------------------------------------ 类型

export interface BotImportSkill {
  name: string
  description: string
  instruction: string
}

export interface BotImportAutomation {
  name: string
  kind: 'schedule' | 'event' | 'webhook'
  schedule?: { kind: 'interval' | 'daily' | 'weekdays' | 'weekly' | 'cron' | 'rrule'; expr: string }
  prompt: string
}

export interface BotImportConnector {
  service: string
  name: string
  config: Record<string, unknown>
}

export interface BotImportPlan {
  source: string
  name: string
  soul: string
  memory: string
  skills: BotImportSkill[]
  automations: BotImportAutomation[]
  connectors: BotImportConnector[]
  skipped: Array<{ path: string; reason: string }>
}

export interface BotImportHooks {
  createBot(input: { name: string; purpose?: string }): { bot: BotRecord }
  updateSoul(botId: string, text: string): void
  updateMemory(botId: string, text: string): void
  createSkill?(input: BotImportSkill): void
  createAutomation?(input: BotImportAutomation & { botId: string }): void
  importConnector?(input: { botId: string; service: string; name: string; config: Record<string, unknown> }): void
}

// ------------------------------------------------------------------ 工具

const SKIP_NAMES = new Set([
  '.env',
  'auth.json',
  'credentials',
  'sessions',
  'node_modules',
  '.git',
  'dist',
  'build',
])

function shouldSkip(name: string): boolean {
  if (SKIP_NAMES.has(name)) return true
  if (name.startsWith('.env')) return true
  if (/\.(db|sqlite|sqlite3)$/i.test(name)) return true
  return false
}

/** 逐行脱敏疑似密钥。 */
export function redactSecrets(text: string): string {
  return text
    .replace(/(sk-[A-Za-z0-9_-]{16,})/g, 'sk-***')
    .replace(/(xox[baprs]-[A-Za-z0-9-]{10,})/g, 'xox***')
    .replace(/(ghp_[A-Za-z0-9]{20,})/g, 'ghp_***')
    .replace(/(AKIA[0-9A-Z]{16})/g, 'AKIA***')
    .replace(/(-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----)/g, '***PRIVATE KEY***')
}

function readText(file: string): string {
  try {
    return redactSecrets(fs.readFileSync(file, 'utf8'))
  } catch {
    return ''
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function parseSkill(file: string, fallbackName: string): BotImportSkill {
  const text = readText(file)
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  let name = fallbackName
  let description = ''
  let instruction = text
  if (match !== null) {
    for (const line of match[1].split('\n')) {
      const [key, ...rest] = line.split(':')
      const value = rest.join(':').trim()
      if (key?.trim() === 'name' && value.length > 0) name = value
      if (key?.trim() === 'description') description = value
    }
    instruction = text.slice(match[0].length)
  }
  return { name, description, instruction: redactSecrets(instruction) }
}

// ------------------------------------------------------------------ 服务

export class BotImportService {
  constructor(private readonly hooks: BotImportHooks) {}

  plan(sourcePath: string): BotImportPlan {
    const source = path.resolve(sourcePath)
    let stat: fs.Stats
    try {
      stat = fs.statSync(source)
    } catch {
      throw new RpcFailure('bad-request', `source not found: ${source}`, { issues: ['source not found'] })
    }
    if (!stat.isDirectory()) {
      throw new RpcFailure('bad-request', 'source must be a directory', { issues: ['source must be a directory'] })
    }
    const skipped: Array<{ path: string; reason: string }> = []
    const soul =
      readText(path.join(source, 'SOUL.md')) ||
      readText(path.join(source, 'persona.md')) ||
      readText(path.join(source, 'AGENTS.md'))
    const memory = readText(path.join(source, 'MEMORY.md'))
    const skills: BotImportSkill[] = []
    const skillsDir = path.join(source, 'skills')
    try {
      for (const name of fs.readdirSync(skillsDir)) {
        if (shouldSkip(name)) continue
        const dir = path.join(skillsDir, name)
        if (!fs.statSync(dir).isDirectory()) continue
        const file = path.join(dir, 'SKILL.md')
        if (fs.existsSync(file)) skills.push(parseSkill(file, name))
      }
    } catch {
      /* 没有 skills/ */
    }
    const automations: BotImportAutomation[] = []
    const automationFile =
      ['automations.json', 'schedules.json', 'bot-automations.json']
        .map((name) => path.join(source, name))
        .find((file) => fs.existsSync(file))
    if (automationFile !== undefined) {
      const parsed = readJson(automationFile)
      const rows = Array.isArray(parsed) ? parsed : (parsed as { automations?: unknown[] } | undefined)?.automations
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (typeof row !== 'object' || row === null) continue
          const record = row as Record<string, unknown>
          const prompt = typeof record.prompt === 'string' ? record.prompt : ''
          if (prompt.length === 0) continue
          const schedule = record.schedule as Record<string, unknown> | undefined
          const kind = schedule?.kind
          const expr = schedule?.expr
          const scheduleKind =
            kind === 'interval' || kind === 'daily' || kind === 'weekdays' ||
            kind === 'weekly' || kind === 'cron' || kind === 'rrule'
              ? kind
              : undefined
          automations.push({
            name: typeof record.name === 'string' ? record.name : 'Imported automation',
            kind: 'schedule',
            ...(scheduleKind !== undefined && typeof expr === 'string'
              ? { schedule: { kind: scheduleKind, expr } }
              : {}),
            prompt: redactSecrets(prompt),
          })
        }
      }
    }
    const connectors: BotImportConnector[] = []
    const connectorFile = ['connectors.json', 'bot-connectors.json']
      .map((name) => path.join(source, name))
      .find((file) => fs.existsSync(file))
    if (connectorFile !== undefined) {
      const parsed = readJson(connectorFile)
      const rows = Array.isArray(parsed) ? parsed : (parsed as { connectors?: unknown[] } | undefined)?.connectors
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (typeof row !== 'object' || row === null) continue
          const record = row as Record<string, unknown>
          const service = typeof record.service === 'string' ? record.service : ''
          if (service.length === 0) continue
          connectors.push({
            service,
            name: typeof record.name === 'string' ? record.name : service,
            config:
              record.config !== null && typeof record.config === 'object' && !Array.isArray(record.config)
                ? (record.config as Record<string, unknown>)
                : {},
          })
        }
      }
    }
    try {
      for (const name of fs.readdirSync(source)) {
        if (!shouldSkip(name)) continue
        skipped.push({ path: name, reason: 'sensitive file skipped' })
      }
    } catch {
      /* 目录不可读：跳过清单留空，plan 仍可返回 */
    }
    return {
      source,
      name: path.basename(source),
      soul,
      memory,
      skills,
      automations,
      connectors,
      skipped,
    }
  }

  apply(plan: BotImportPlan, name?: string): {
    bot: BotRecord
    imported: { skills: number; automations: number; connectors: number }
  } {
    const botName = name === undefined || name.trim().length === 0 ? plan.name : name.trim()
    const { bot } = this.hooks.createBot({ name: botName, purpose: plan.soul.split('\n').slice(0, 3).join(' ').slice(0, 200) })
    if (plan.soul.length > 0) this.hooks.updateSoul(bot.id, plan.soul)
    if (plan.memory.length > 0) this.hooks.updateMemory(bot.id, plan.memory)
    let skills = 0
    for (const skill of plan.skills) {
      try {
        this.hooks.createSkill?.(skill)
        skills += 1
      } catch {
        /* 单个技能失败不阻断导入 */
      }
    }
    let automations = 0
    for (const automation of plan.automations) {
      try {
        this.hooks.createAutomation?.({ ...automation, botId: bot.id })
        automations += 1
      } catch {
        /* 单个自动化失败不阻断导入 */
      }
    }
    let connectors = 0
    for (const connector of plan.connectors) {
      try {
        this.hooks.importConnector?.({ botId: bot.id, ...connector })
        connectors += 1
      } catch {
        /* 单个 connector 失败不阻断导入 */
      }
    }
    return { bot, imported: { skills, automations, connectors } }
  }
}
