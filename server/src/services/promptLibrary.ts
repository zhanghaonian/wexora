/**
 * 提示词库（P2-2）。
 *
 * 对齐 FastPlan 的提示词发布门禁：
 *   - 提示词是**产品资产**：改坏不可回滚、无法灰度、无法审计；
 *   - 每次编辑生成一个**不可变版本**（内容哈希 + 作者 + 时间）；
 *   - 发布 / 归档 / 回滚都是显式动作，发布记录进审计；
 *   - 会话可以绑定某个已发布版本，避免「改了提示词线上行为漂移」。
 *
 * 存储：`prompt_library.json`（单文件，版本数组）。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'
import { auditLog } from './audit.js'

export type PromptPackStatus = 'draft' | 'published' | 'archived'
export type PromptLayer = 'system' | 'project' | 'session'

export interface PromptPackVersion {
  version: number
  at: number
  by: string
  layers: Partial<Record<PromptLayer, string>>
  /** 内容哈希（sha256 前 16 位）。 */
  hash: string
  note?: string
}

export interface PromptPack {
  id: string
  name: string
  description: string
  status: PromptPackStatus
  currentVersion: number
  versions: PromptPackVersion[]
  createdAt: number
  updatedAt: number
  publishedAt?: number
  publishedBy?: string
}

interface LibraryFile {
  packs?: PromptPack[]
}

function hashLayers(layers: Partial<Record<PromptLayer, string>>): string {
  return createHash('sha256').update(JSON.stringify(layers)).digest('hex').slice(0, 16)
}

function clonePack(pack: PromptPack): PromptPack {
  return {
    ...pack,
    versions: pack.versions.map((version) => ({ ...version, layers: { ...version.layers } })),
  }
}

export class PromptLibrary {
  private readonly file = path.join(ensureDataDir(), 'prompt_library.json')
  private packs: PromptPack[] = []

  constructor() {
    this.load()
  }

  private load(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as LibraryFile
      this.packs = Array.isArray(parsed.packs) ? parsed.packs : []
    } catch {
      this.packs = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ packs: this.packs }, null, 2), 'prompt-library')
  }

  private find(id: string): PromptPack {
    const pack = this.packs.find((item) => item.id === id)
    if (pack === undefined) {
      throw new RpcFailure('prompt-pack-not-found', `prompt pack "${id}" not found`, { packId: id })
    }
    return pack
  }

  list(): { packs: PromptPack[] } {
    return { packs: this.packs.map(clonePack) }
  }

  get(id: string): PromptPack {
    return clonePack(this.find(id))
  }

  create(input: { name: string; description?: string; layers?: Partial<Record<PromptLayer, string>>; by?: string }): PromptPack {
    const name = String(input.name ?? '').trim()
    if (name.length === 0) {
      throw new RpcFailure('bad-request', 'name is required', { issues: ['name is required'] })
    }
    const now = Date.now()
    const layers = input.layers ?? {}
    const pack: PromptPack = {
      id: `pack-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      description: String(input.description ?? '').trim(),
      status: 'draft',
      currentVersion: 1,
      versions: [
        {
          version: 1,
          at: now,
          by: input.by ?? 'user',
          layers: { ...layers },
          hash: hashLayers(layers),
        },
      ],
      createdAt: now,
      updatedAt: now,
    }
    this.packs.push(pack)
    this.persist()
    auditLog.record({ type: 'prompt-library.create', actor: pack.versions[0]!.by, target: pack.id, outcome: 'ok' })
    return clonePack(pack)
  }

  /** 编辑：生成一个新版本（不直接改当前发布版）。 */
  update(id: string, layers: Partial<Record<PromptLayer, string>>, note?: string, by = 'user'): PromptPack {
    const pack = this.find(id)
    const version: PromptPackVersion = {
      version: pack.currentVersion + 1,
      at: Date.now(),
      by,
      layers: { ...layers },
      hash: hashLayers(layers),
      ...(note === undefined || note.trim().length === 0 ? {} : { note: note.trim().slice(0, 500) }),
    }
    pack.versions.push(version)
    pack.currentVersion = version.version
    pack.updatedAt = version.at
    // 编辑后回到草稿：已发布版本仍是历史，但当前内容需要重新发布。
    pack.status = 'draft'
    this.persist()
    auditLog.record({ type: 'prompt-library.update', actor: by, target: id, outcome: 'ok', data: { version: version.version } })
    return clonePack(pack)
  }

  publish(id: string, by = 'user'): PromptPack {
    const pack = this.find(id)
    pack.status = 'published'
    pack.publishedAt = Date.now()
    pack.publishedBy = by
    pack.updatedAt = pack.publishedAt
    this.persist()
    auditLog.record({ type: 'prompt-library.publish', actor: by, target: id, outcome: 'ok', data: { version: pack.currentVersion } })
    return clonePack(pack)
  }

  archive(id: string, by = 'user'): PromptPack {
    const pack = this.find(id)
    pack.status = 'archived'
    pack.updatedAt = Date.now()
    this.persist()
    auditLog.record({ type: 'prompt-library.archive', actor: by, target: id, outcome: 'ok' })
    return clonePack(pack)
  }

  /** 回滚到某个历史版本：生成一个**新版本**，内容等于目标版本。 */
  rollback(id: string, version: number, by = 'user'): PromptPack {
    const pack = this.find(id)
    const target = pack.versions.find((item) => item.version === version)
    if (target === undefined) {
      throw new RpcFailure('prompt-version-not-found', `version ${version} not found`, { packId: id, version })
    }
    return this.update(id, { ...target.layers }, `rollback to v${version}`, by)
  }

  /** 两个版本的文本 diff（行级，简单实现）。 */
  diff(id: string, fromVersion: number, toVersion: number): { from: PromptPackVersion; to: PromptPackVersion; lines: Array<{ kind: 'same' | 'add' | 'remove'; text: string }> } {
    const pack = this.find(id)
    const from = pack.versions.find((item) => item.version === fromVersion)
    const to = pack.versions.find((item) => item.version === toVersion)
    if (from === undefined || to === undefined) {
      throw new RpcFailure('prompt-version-not-found', 'version not found', { packId: id, fromVersion, toVersion })
    }
    const fromText = JSON.stringify(from.layers, null, 2).split('\n')
    const toText = JSON.stringify(to.layers, null, 2).split('\n')
    const lines: Array<{ kind: 'same' | 'add' | 'remove'; text: string }> = []
    const max = Math.max(fromText.length, toText.length)
    for (let index = 0; index < max; index += 1) {
      const a = fromText[index]
      const b = toText[index]
      if (a === b) {
        if (a !== undefined) lines.push({ kind: 'same', text: a })
      } else {
        if (a !== undefined) lines.push({ kind: 'remove', text: a })
        if (b !== undefined) lines.push({ kind: 'add', text: b })
      }
    }
    return { from, to, lines }
  }
}
