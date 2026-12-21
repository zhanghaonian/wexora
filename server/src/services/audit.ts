/**
 * 审计日志：审批、权限变更、凭据、插件、MCP 等安全相关动作的追加式记录。
 *
 * 形态：`<dataDir>/audit.jsonl`，一行一个 JSON 对象，便于 `tail` / grep /
 * 后续接 SIEM。写入失败只打日志，不影响主流程（审计是旁路，不能因为磁盘
 * 满了让对话失败）。
 *
 * 轮换：超过 8MB 时改名为 `audit.jsonl.1`（覆盖上一份），新文件从头写。
 * 不做压缩，保持零依赖；P0 阶段足够。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'

export interface AuditEntry {
  time: number
  type: string
  /** 相关会话（如果有）。 */
  sessionId?: string
  /** 动作主体：本地用户 / 模型 / 插件 id / MCP 服务器名。 */
  actor?: string
  /** 动作对象（工具名 / 插件 id / 服务器 id / 凭据 ref）。 */
  target?: string
  /** 结果：asked / allowed-once / rejected / ok / failed。 */
  outcome?: string
  /** 结构化细节（不要放密钥明文；调用方负责脱敏）。 */
  data?: Record<string, unknown>
}

const MAX_BYTES = 8 * 1024 * 1024

class AuditLog {
  private readonly file = path.join(ensureDataDir(), 'audit.jsonl')

  /** 追加一条审计记录；失败静默（只 console.error）。 */
  record(entry: Omit<AuditEntry, 'time'> & { time?: number }): void {
    const line = JSON.stringify({ ...entry, time: entry.time ?? Date.now() })
    try {
      let size = 0
      try {
        size = fs.statSync(this.file).size
      } catch {
        size = 0
      }
      if (size + line.length + 1 > MAX_BYTES) {
        try {
          fs.renameSync(this.file, `${this.file}.1`)
        } catch {
          /* 目标被占用时直接截断，避免审计停摆 */
          try {
            fs.writeFileSync(this.file, '', 'utf8')
          } catch {
            /* ignore */
          }
        }
      }
      fs.appendFileSync(this.file, `${line}\n`, 'utf8')
    } catch (error) {
      console.error('[wexora-server] 审计日志写入失败：', error)
    }
  }

  /** 读最近 limit 条（按时间倒序）；type 为空表示全部。 */
  list(limit = 200, type?: string): AuditEntry[] {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch {
      return []
    }
    const lines = text.split('\n')
    const out: AuditEntry[] = []
    for (let index = lines.length - 1; index >= 0 && out.length < limit; index -= 1) {
      const line = lines[index]?.trim()
      if (line === undefined || line.length === 0) continue
      try {
        const entry = JSON.parse(line) as AuditEntry
        if (type !== undefined && type.length > 0 && entry.type !== type) continue
        out.push(entry)
      } catch {
        /* 跳过损坏行 */
      }
    }
    return out
  }

  /** 导出原始 JSONL（给 `audit.export` / 运维用）。 */
  export(): string {
    try {
      return fs.readFileSync(this.file, 'utf8')
    } catch {
      return ''
    }
  }
}

export const auditLog = new AuditLog()
