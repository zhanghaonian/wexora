/**
 * 「MCP 与技能」页（侧栏入口在「插件市场」下方）。
 *
 * 形态对齐桌面版的「MCP 与技能」页：页标题 + 两个标签页
 * （MCP 服务器 / 本地技能），搜索框与动作按钮在标签页内容顶部，条目是卡片网格。
 * 数据来自 Wexora 后端（`mcp.*` / `skillDir.*`，见 `host.ts`）。
 *
 * 视觉走 `--wx-*`（桥接框架的 `--dsw-*`），与「插件 / 插件市场」页同一条流：
 * 卡片圆角 12、标题 15/22、说明 12.5/19、空态虚线框。
 */

import React from 'react'
import { MCPSKILLS_NS, zh } from './locales'
import type { McpSkillsKey } from './locales'
import type {
  McpCreateInput,
  McpServerView,
  McpSkillsHost,
  SkillDirectoryEntry,
} from './host'

type Translate = (key: McpSkillsKey, params?: Record<string, string>) => string

/** 运行 `t(key, params)`：把 `{name}` 之类的占位替换掉。 */
export function formatText(template: string, params?: Record<string, string>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] !== undefined ? params[key] : match,
  )
}

function translateFactory(locale: string): Translate {
  const table = locale.startsWith('zh') ? zh : undefined
  return (key, params) => {
    const template = table?.[key] ?? zh[key]
    return formatText(template, params)
  }
}

export interface McpSkillsSectionInjected {
  t: Translate
  /** 当前 active locale（`zh` / `en`）。 */
  getLocale: () => string
  host: McpSkillsHost
}

export interface McpSkillsSectionProps extends Partial<McpSkillsSectionInjected> {}

const CSS = `
.wx-mcp-page{display:flex;flex-direction:column;gap:0;color:var(--wx-label-primary)}
.wx-mcp-title-row{display:flex;align-items:center;gap:10px}
.wx-mcp-title-icon{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;
  border-radius:9px;background:var(--wx-bg-layer-1);color:var(--wx-label-secondary)}
.wx-mcp-title{margin:0;font-size:20px;line-height:28px;font-weight:650;letter-spacing:-.01em}
.wx-mcp-tabs{display:flex;gap:24px;margin-top:22px;border-bottom:1px solid var(--wx-border-l2)}
.wx-mcp-tab{display:inline-flex;align-items:center;gap:8px;height:38px;padding:0 2px;border:0;
  border-bottom:2px solid transparent;margin-bottom:-1px;background:transparent;color:var(--wx-label-tertiary);
  font:inherit;font-size:15px;font-weight:500;cursor:pointer}
.wx-mcp-tab:hover{color:var(--wx-label-primary)}
.wx-mcp-tab[data-active="true"]{color:var(--wx-label-primary);border-bottom-color:var(--wx-label-primary)}
.wx-mcp-count{font-size:12px;line-height:18px;padding:0 8px;border-radius:999px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-tertiary)}
.wx-mcp-section{margin-top:16px}
.wx-mcp-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;
  margin-bottom:14px;flex-wrap:wrap}
.wx-mcp-hint{margin:0;color:var(--wx-label-tertiary);font-size:12px;line-height:18px}
.wx-mcp-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wx-mcp-search{box-sizing:border-box;width:230px;height:34px;padding:0 12px;border-radius:10px;
  border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  font:inherit;font-size:13px;outline:none}
.wx-mcp-search::placeholder{color:var(--wx-label-tertiary)}
.wx-mcp-search:focus{border-color:var(--wx-label-primary)}
.wx-mcp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(248px,1fr));gap:12px}
.wx-mcp-card{position:relative;display:flex;flex-direction:column;gap:12px;padding:16px;
  border:1px solid var(--wx-border-l2);border-radius:12px;background:var(--wx-bg-layer-2)}
.wx-mcp-card[data-clickable="true"]{cursor:pointer}
.wx-mcp-card[data-clickable="true"]:hover{border-color:var(--wx-border-l3);box-shadow:var(--wx-shadow-lv1,0 6px 18px rgba(0,0,0,.06))}
.wx-mcp-card-head{display:flex;align-items:flex-start;gap:12px;min-width:0}
.wx-mcp-avatar{flex:none;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:600}
.wx-mcp-card-body{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.wx-mcp-card-title{margin:0;font-size:15px;line-height:22px;font-weight:600;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-mcp-card-desc{margin:0;color:var(--wx-label-tertiary);font-size:12.5px;line-height:19px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-mcp-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto}
.wx-mcp-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;min-width:0}
.wx-mcp-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:none}
.wx-mcp-badge{align-self:flex-start;font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-tertiary);white-space:nowrap}
.wx-mcp-icon-btn{flex:none;width:28px;height:28px;border-radius:8px;border:1px solid transparent;
  background:transparent;color:var(--wx-label-tertiary);font-size:16px;line-height:1;cursor:pointer}
.wx-mcp-icon-btn:hover{background:var(--wx-bg-layer-1);color:var(--wx-label-primary)}
.wx-mcp-icon-btn:disabled{opacity:.4;cursor:default}
.wx-mcp-empty{grid-column:1/-1;padding:38px 20px;text-align:center;color:var(--wx-label-tertiary);
  font-size:13px;border:1px dashed var(--wx-border-l2);border-radius:12px}
.wx-mcp-notice{margin:0;color:var(--wx-success);font-size:12px;line-height:18px}
.wx-mcp-error{margin:0;color:var(--wx-error);font-size:12px;line-height:18px}
.wx-mcp-mask{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;
  padding:24px;background:var(--wx-bg-mask-3,rgba(15,17,21,.32))}
.wx-mcp-modal{box-sizing:border-box;width:100%;max-width:560px;max-height:86vh;overflow:auto;
  border:1px solid var(--wx-border-l2);border-radius:16px;background:var(--wx-bg-layer-3);
  box-shadow:var(--wx-shadow-lv3,0 18px 48px rgba(0,0,0,.3));padding:18px 20px;color:var(--wx-label-primary)}
.wx-mcp-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.wx-mcp-modal-title{margin:0;font-size:17px;line-height:24px;font-weight:650}
.wx-mcp-modal-sub{margin:6px 0 0;color:var(--wx-label-tertiary);font-size:12.5px;line-height:18px}
.wx-mcp-modal-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:18px;flex-wrap:wrap}
.wx-mcp-field{box-sizing:border-box;width:100%;height:36px;padding:0 12px;border-radius:10px;
  border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  font:inherit;font-size:13px;outline:none}
.wx-mcp-field:focus{border-color:var(--wx-label-primary)}
.wx-mcp-textarea{min-height:120px;padding:10px 12px;resize:vertical;line-height:19px;
  font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.wx-mcp-form{display:grid;gap:10px;grid-template-columns:1fr 1fr;margin-top:14px}
.wx-mcp-form .full{grid-column:1/-1}
.wx-mcp-detail-path{margin:14px 0 0;color:var(--wx-label-tertiary);font-size:12px;overflow-wrap:anywhere}
.wx-mcp-detail-content{margin:12px 0 0;padding:14px;border-radius:12px;background:var(--wx-bg-layer-1);
  font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;line-height:19px;
  white-space:pre-wrap;overflow-wrap:anywhere;max-height:52vh;overflow:auto}
.wx-mcp-detail-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px}
.wx-mcp-tool-list{margin:10px 0 0;padding-left:18px;color:var(--wx-label-secondary);
  font-size:12.5px;line-height:20px;max-height:240px;overflow:auto}
`

const AVATAR_COLORS = ['#5b8def', '#38a169', '#d97706', '#7c6cf2', '#d6456b', '#0d9488', '#c05621', '#4f46e5']

function avatarColor(name: string): string {
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) >>> 0
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? AVATAR_COLORS[0]!
}

function McpSkillsIcon(props: { size?: number }): React.ReactNode {
  const size = props.size ?? 16
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0V7ZM12 16v5"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function Avatar(props: { name: string; size?: number }): React.ReactNode {
  const size = props.size ?? 42
  const letter = (props.name || '?').trim().slice(0, 1).toUpperCase() || '?'
  return (
    <span
      className="wx-mcp-avatar"
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.3),
        fontSize: Math.round(size * 0.42),
        background: avatarColor(props.name || ''),
      }}
    >
      {letter}
    </span>
  )
}

/** 顶部「＋ 添加 MCP」的加号用全角，和参考实现一致。 */
function AddButton(props: { label: string; onClick: () => void; disabled?: boolean }): React.ReactNode {
  return (
    <button type="button" className="wx-button wx-button-primary" onClick={props.onClick} disabled={props.disabled}>
      {'＋ '}
      {props.label}
    </button>
  )
}

export function McpSkillsSection(props: McpSkillsSectionProps): React.ReactNode {
  const { host } = props
  const locale = props.getLocale?.() ?? 'zh'
  const t = props.t ?? translateFactory(locale)

  const [servers, setServers] = React.useState<McpServerView[]>([])
  const [skills, setSkills] = React.useState<SkillDirectoryEntry[]>([])
  const [view, setView] = React.useState<'mcp' | 'skills'>('mcp')
  const [mcpQuery, setMcpQuery] = React.useState('')
  const [skillQuery, setSkillQuery] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [skillNotice, setSkillNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [modal, setModal] = React.useState<null | 'add'>(null)
  const [tab, setTab] = React.useState<'form' | 'json'>('form')
  const [form, setForm] = React.useState({
    name: '',
    transport: 'stdio' as 'stdio' | 'http',
    command: '',
    args: '',
    url: '',
    allowedTools: '',
  })
  const [jsonText, setJsonText] = React.useState('')
  const [detail, setDetail] = React.useState<
    | null
    | { type: 'mcp'; id: string; name: string; config: McpServerView }
    | { type: 'skill'; name: string; description: string; path: string; file?: string; content?: string; loading?: boolean }
  >(null)
  const [probe, setProbe] = React.useState<null | { loading: boolean; tools?: string[]; error?: string }>(null)
  const [confirming, setConfirming] = React.useState<
    null | { type: 'mcp' | 'skill'; id?: string; name: string; path?: string }
  >(null)

  const loadServers = React.useCallback(async (): Promise<void> => {
    if (host === undefined) return
    try {
      setServers(await host.listMcp())
      setError('')
    } catch (cause) {
      setError(messageOf(cause))
    }
  }, [host])

  const loadSkills = React.useCallback(async (): Promise<void> => {
    if (host === undefined) return
    try {
      setSkills(await host.listSkills())
      setError('')
    } catch (cause) {
      setError(messageOf(cause))
    }
  }, [host])

  React.useEffect(() => {
    void loadServers()
  }, [loadServers])
  React.useEffect(() => {
    void loadSkills()
  }, [loadSkills])

  if (host === undefined) {
    return (
      <div className="wx-mcp-page">
        <style>{CSS}</style>
        <p className="wx-mcp-error">{t('unavailable')}</p>
      </div>
    )
  }

  const mcpFilter = mcpQuery.trim().toLowerCase()
  const visibleServers = servers.filter((row) =>
    mcpFilter.length === 0
    || row.name.toLowerCase().includes(mcpFilter)
    || `${row.command} ${row.url}`.toLowerCase().includes(mcpFilter),
  )
  const skillFilter = skillQuery.trim().toLowerCase()
  const visibleSkills = skills.filter((row) =>
    skillFilter.length === 0
    || row.name.toLowerCase().includes(skillFilter)
    || row.description.toLowerCase().includes(skillFilter),
  )

  const flash = (setter: (value: string) => void, message: string): void => {
    setter(message)
    window.setTimeout(() => setter(''), 3200)
  }

  const statusMeta = (row: McpServerView): { label: string; color: string } => {
    if (!row.enabled) return { label: t('statusDisabled'), color: '#8a8a8a' }
    switch (row.status) {
      case 'ready':
        return {
          label: `${t('statusReady')}${row.tool_count > 0 ? ` · ${row.tool_count} ${t('tools')}` : ''}`,
          color: '#2e7d32',
        }
      case 'error':
        return { label: t('statusError'), color: '#c0392b' }
      default:
        return { label: t('statusUnknown'), color: '#8a8a8a' }
    }
  }

  const run = async (action: () => Promise<void>, onDone?: () => void): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      await Promise.all([loadServers(), loadSkills()])
      onDone?.()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  const openAdd = (nextTab: 'form' | 'json'): void => {
    setTab(nextTab)
    setForm({ name: '', transport: 'stdio', command: '', args: '', url: '', allowedTools: '' })
    setJsonText('')
    setError('')
    setModal('add')
  }

  const addServer = async (): Promise<void> => {
    const name = form.name.trim()
    if (name.length === 0 || (form.transport === 'stdio' ? form.command.trim().length === 0 : form.url.trim().length === 0)) {
      setError(t('invalid'))
      return
    }
    if (servers.some((row) => row.name.toLowerCase() === name.toLowerCase())) {
      setError(t('duplicate'))
      return
    }
    const input: McpCreateInput = { name, transport: form.transport }
    if (form.transport === 'stdio') {
      input.command = form.command.trim()
      const args = form.args.trim().split(/\s+/u).filter(Boolean)
      if (args.length > 0) input.args = args
    } else {
      input.url = form.url.trim()
    }
    const allowedTools = form.allowedTools
      .split(/[\s,，]+/u)
      .map((item) => item.trim())
      .filter(Boolean)
    if (allowedTools.length > 0) input.allowedTools = allowedTools
    await run(async () => {
      await host.createMcp(input)
      flash(setNotice, t('applied'))
    }, () => setModal(null))
  }

  const importJson = async (): Promise<void> => {
    const text = jsonText.trim()
    if (text.length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      setError(t('invalidJson'))
      return
    }
    const candidate =
      typeof parsed === 'object' && parsed !== null
        ? ((parsed as Record<string, unknown>).mcpServers ?? (parsed as Record<string, unknown>).servers ?? parsed)
        : undefined
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      setError(t('invalidJson'))
      return
    }
    const entries = Object.entries(candidate as Record<string, unknown>)
    const created: string[] = []
    let skipped = 0
    // 逐个建：JSON 导入没有批量 RPC，失败的那条跳过并计数（不整批回滚）。
    try {
      for (const [rawName, rawConfig] of entries) {
        const name = String(rawName).trim()
        if (!/^[A-Za-z0-9_.-]{1,48}$/u.test(name)) { skipped += 1; continue }
        if (servers.some((row) => row.name.toLowerCase() === name.toLowerCase())) { skipped += 1; continue }
        const config = (typeof rawConfig === 'object' && rawConfig !== null ? rawConfig : {}) as Record<string, unknown>
        const command = typeof config.command === 'string' ? config.command.trim() : ''
        const url = typeof config.url === 'string' ? config.url.trim() : ''
        const declaredType = typeof config.type === 'string' ? config.type.toLowerCase() : ''
        const preferHttp = declaredType === 'http' || declaredType === 'streamable-http' || declaredType === 'sse'
        const input: McpCreateInput = { name, ...(config.disabled === true ? { enabled: false } : {}) }
        const rawAllowed = config.allowedTools ?? config.allowed_tools
        if (Array.isArray(rawAllowed)) {
          const allowed = rawAllowed.map(String).map((item) => item.trim()).filter(Boolean)
          if (allowed.length > 0) input.allowedTools = allowed
        }
        if (preferHttp && url.length > 0) {
          input.transport = 'http'
          input.url = url
          if (typeof config.headers === 'object' && config.headers !== null && !Array.isArray(config.headers)) {
            input.headers = Object.fromEntries(
              Object.entries(config.headers as Record<string, unknown>)
                .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            )
          }
          if (typeof config.env === 'object' && config.env !== null && !Array.isArray(config.env)) {
            input.env = Object.fromEntries(
              Object.entries(config.env as Record<string, unknown>)
                .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            )
          }
        } else if (command.length > 0) {
          input.transport = 'stdio'
          input.command = command
          if (Array.isArray(config.args)) input.args = config.args.map(String)
          if (typeof config.env === 'object' && config.env !== null && !Array.isArray(config.env)) {
            input.env = Object.fromEntries(
              Object.entries(config.env as Record<string, unknown>)
                .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            )
          }
        } else if (url.length > 0) {
          input.transport = 'http'
          input.url = url
          if (typeof config.headers === 'object' && config.headers !== null && !Array.isArray(config.headers)) {
            input.headers = Object.fromEntries(
              Object.entries(config.headers as Record<string, unknown>)
                .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            )
          }
          if (typeof config.env === 'object' && config.env !== null && !Array.isArray(config.env)) {
            input.env = Object.fromEntries(
              Object.entries(config.env as Record<string, unknown>)
                .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            )
          }
        } else {
          skipped += 1
          continue
        }
        try {
          await host.createMcp(input)
          created.push(name)
        } catch {
          skipped += 1
        }
      }
    } finally {
      await Promise.all([loadServers(), loadSkills()])
    }
    if (created.length === 0) {
      setError(entries.length > 0 ? t('importNone') : t('invalidJson'))
      return
    }
    setModal(null)
    flash(setNotice, skipped > 0 ? formatText(t('importedSkipped'), { count: String(created.length), skipped: String(skipped) }) : formatText(t('imported'), { count: String(created.length) }))
  }

  const probeTools = async (row: McpServerView): Promise<void> => {
    setProbe({ loading: true })
    try {
      const result = await host.refreshMcp(row.id)
      setProbe({ loading: false, tools: result.tools.map((tool) => tool.name) })
    } catch (cause) {
      setProbe({ loading: false, error: `${t('probeFailed')} ${messageOf(cause)}` })
    }
  }

  const openSkill = async (skill: SkillDirectoryEntry): Promise<void> => {
    setDetail({ type: 'skill', name: skill.name, description: skill.description, path: skill.path, loading: true })
    try {
      const result = await host.readSkill(skill.path)
      setDetail({ type: 'skill', name: skill.name, description: skill.description, path: skill.path, file: result.path, content: result.content })
    } catch (cause) {
      setDetail({ type: 'skill', name: skill.name, description: skill.description, path: skill.path, content: '', loading: false })
      setSkillNotice(messageOf(cause))
    }
  }

  const importSkills = async (mode: 'directory' | 'zip'): Promise<void> => {
    await run(async () => {
      const result = await host.importSkills(mode)
      if (result === null) {
        setSkillNotice(t('directoryUnavailable'))
        return
      }
      if (result.imported.length > 0) {
        const names = result.imported.join(', ')
        setSkillNotice(
          formatText(t('skillImported'), { names })
          + (result.skipped.length > 0 ? `  ${formatText(t('skillSkipped'), { count: String(result.skipped.length) })}` : ''),
        )
      } else if (result.skipped.length > 0) {
        setSkillNotice(formatText(t('skillSkipped'), { count: String(result.skipped.length) }))
      }
    })
  }

  const openSkillsDirectory = async (): Promise<void> => {
    try {
      await host.openSkillsDirectory()
    } catch (cause) {
      setSkillNotice(messageOf(cause))
    }
  }

  const confirmRemove = async (): Promise<void> => {
    const target = confirming
    setConfirming(null)
    if (target === null) return
    await run(async () => {
      if (target.type === 'mcp') {
        await host.removeMcp(target.id ?? '')
        flash(setNotice, t('applied'))
      } else {
        await host.deleteSkill(target.path ?? '')
        flash(setSkillNotice, t('applied'))
      }
    })
  }

  const serverCards = visibleServers.length === 0
    ? [
        <div key="mcp-empty" className="wx-mcp-empty">
          {servers.length === 0 ? t('mcpEmpty') : t('noMatchMcp')}
        </div>,
      ]
    : visibleServers.map((row) => {
        const meta = statusMeta(row)
        return (
          <article
            key={row.id}
            className="wx-mcp-card"
            data-clickable="true"
            role="button"
            tabIndex={0}
            onClick={() => {
              setProbe(null)
              setDetail({ type: 'mcp', id: row.id, name: row.name, config: row })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                setProbe(null)
                setDetail({ type: 'mcp', id: row.id, name: row.name, config: row })
              }
            }}
          >
            <div className="wx-mcp-card-head">
              <Avatar name={row.name} />
              <div className="wx-mcp-card-body">
                <h3 className="wx-mcp-card-title" title={row.name}>{row.name}</h3>
                <p className="wx-mcp-card-desc" title={row.transport === 'stdio' ? `${row.command} ${row.args.join(' ')}`.trim() : row.url}>
                  {row.transport === 'stdio' ? `${row.command} ${row.args.join(' ')}`.trim() : row.url}
                </p>
              </div>
            </div>
            <div className="wx-mcp-card-foot">
              <span className="wx-mcp-status" style={{ color: meta.color }}>
                <span className="wx-mcp-dot" style={{ background: meta.color }} />
                {meta.label}
              </span>
              {row.builtin ? (
                <span className="wx-mcp-badge">{t('inherited')}</span>
              ) : (
                <button
                  type="button"
                  className="wx-mcp-icon-btn"
                  title={t('remove')}
                  aria-label={t('remove')}
                  disabled={busy}
                  onClick={(event) => {
                    event.stopPropagation()
                    setConfirming({ type: 'mcp', id: row.id, name: row.name })
                  }}
                >
                  ×
                </button>
              )}
            </div>
          </article>
        )
      })

  const skillCards = visibleSkills.length === 0
    ? [
        <div key="skill-empty" className="wx-mcp-empty">
          {skills.length === 0 ? t('skillEmpty') : t('noMatchSkills')}
        </div>,
      ]
    : visibleSkills.map((skill) => (
        <article
          key={skill.path}
          className="wx-mcp-card"
          data-clickable="true"
          role="button"
          tabIndex={0}
          onClick={() => void openSkill(skill)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              void openSkill(skill)
            }
          }}
        >
          <div className="wx-mcp-card-head">
            <Avatar name={skill.name} />
            <div className="wx-mcp-card-body">
              <h3 className="wx-mcp-card-title" title={skill.name}>{skill.name}</h3>
              {skill.description.length > 0 && (
                <p className="wx-mcp-card-desc" title={skill.description}>{skill.description}</p>
              )}
            </div>
          </div>
          <div className="wx-mcp-card-foot">
            <span className="wx-mcp-badge">{skill.source === 'directory' ? 'SKILL.md' : '.md'}</span>
            <button
              type="button"
              className="wx-mcp-icon-btn"
              title={t('remove')}
              aria-label={t('remove')}
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation()
                setConfirming({ type: 'skill', name: skill.name, path: skill.path })
              }}
            >
              ×
            </button>
          </div>
        </article>
      ))

  return (
    <div className="wx-mcp-page">
      <style>{CSS}</style>
      <div className="wx-mcp-title-row">
        <span className="wx-mcp-title-icon"><McpSkillsIcon size={18} /></span>
        <h1 className="wx-mcp-title">{t('title')}</h1>
      </div>
      <div className="wx-mcp-tabs">
        <button
          type="button"
          className="wx-mcp-tab"
          data-active={view === 'mcp'}
          onClick={() => setView('mcp')}
        >
          {t('mcpTitle')}
          <span className="wx-mcp-count">{servers.length}</span>
        </button>
        <button
          type="button"
          className="wx-mcp-tab"
          data-active={view === 'skills'}
          onClick={() => setView('skills')}
        >
          {t('skillTitle')}
          <span className="wx-mcp-count">{skills.length}</span>
        </button>
      </div>

      {view === 'mcp' ? (
        <section className="wx-mcp-section">
          <div className="wx-mcp-section-head">
            <input
              className="wx-mcp-search"
              placeholder={t('searchMcp')}
              value={mcpQuery}
              onChange={(event) => setMcpQuery(event.target.value)}
            />
            <div className="wx-mcp-toolbar">
              <AddButton label={t('add')} onClick={() => openAdd('form')} />
              <button type="button" className="wx-button" onClick={() => openAdd('json')}>
                {t('jsonTab')}
              </button>
            </div>
          </div>
          {notice.length > 0 && <p className="wx-mcp-notice">{notice}</p>}
          {error.length > 0 && <p className="wx-mcp-error">{error}</p>}
          <div className="wx-mcp-grid">{serverCards}</div>
        </section>
      ) : (
        <section className="wx-mcp-section">
          <div className="wx-mcp-section-head">
            <p className="wx-mcp-hint">{t('skillsHint')}</p>
            <div className="wx-mcp-toolbar">
              <input
                className="wx-mcp-search"
                placeholder={t('searchSkills')}
                value={skillQuery}
                onChange={(event) => setSkillQuery(event.target.value)}
              />
              <button type="button" className="wx-button" disabled={busy} onClick={() => void importSkills('directory')}>
                {t('importSkills')}
              </button>
              <button type="button" className="wx-button" disabled={busy} onClick={() => void importSkills('zip')}>
                {t('importZip')}
              </button>
              <button type="button" className="wx-button" onClick={() => void openSkillsDirectory()}>
                {t('openSkills')}
              </button>
            </div>
          </div>
          {skillNotice.length > 0 && <p className="wx-mcp-notice">{skillNotice}</p>}
          {error.length > 0 && <p className="wx-mcp-error">{error}</p>}
          <div className="wx-mcp-grid">{skillCards}</div>
        </section>
      )}

      {modal === 'add' && (
        <div className="wx-mcp-mask" onMouseDown={(event) => { if (event.target === event.currentTarget) setModal(null) }}>
          <div className="wx-mcp-modal" role="dialog" aria-modal="true" aria-label={t('add')}>
            <div className="wx-mcp-modal-head">
              <div>
                <h2 className="wx-mcp-modal-title">{t('add')}</h2>
                <p className="wx-mcp-modal-sub">{t('intro')}</p>
              </div>
              <button type="button" className="wx-mcp-icon-btn" aria-label={t('cancel')} onClick={() => setModal(null)}>×</button>
            </div>
            <div className="wx-mcp-tabs" style={{ marginTop: 14 }}>
              <button
                type="button"
                className="wx-mcp-tab"
                data-active={tab === 'form'}
                onClick={() => { setTab('form'); setError('') }}
              >
                {t('formTab')}
              </button>
              <button
                type="button"
                className="wx-mcp-tab"
                data-active={tab === 'json'}
                onClick={() => { setTab('json'); setError('') }}
              >
                {t('jsonTab')}
              </button>
            </div>
            {tab === 'form' ? (
              <div className="wx-mcp-form">
                <input
                  className="wx-mcp-field"
                  placeholder={t('name')}
                  value={form.name}
                  onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                />
                <select
                  className="wx-mcp-field"
                  value={form.transport}
                  onChange={(event) => setForm((current) => ({ ...current, transport: event.target.value as 'stdio' | 'http' }))}
                >
                  <option value="stdio">stdio</option>
                  <option value="http">streamable-http</option>
                </select>
                <input
                  className="wx-mcp-field"
                  placeholder={form.transport === 'stdio' ? t('command') : t('url')}
                  value={form.transport === 'stdio' ? form.command : form.url}
                  onChange={(event) => setForm((current) => (
                    current.transport === 'stdio'
                      ? { ...current, command: event.target.value }
                      : { ...current, url: event.target.value }
                  ))}
                />
                {form.transport === 'stdio' && (
                  <input
                    className="wx-mcp-field"
                    placeholder={t('args')}
                    value={form.args}
                    onChange={(event) => setForm((current) => ({ ...current, args: event.target.value }))}
                  />
                )}
                <input
                  className="wx-mcp-field"
                  placeholder={t('allowedTools')}
                  value={form.allowedTools}
                  onChange={(event) => setForm((current) => ({ ...current, allowedTools: event.target.value }))}
                />
              </div>
            ) : (
              <div className="wx-mcp-form" style={{ gridTemplateColumns: '1fr' }}>
                <textarea
                  className="wx-mcp-field wx-mcp-textarea full"
                  placeholder={t('jsonPlaceholder')}
                  value={jsonText}
                  onChange={(event) => setJsonText(event.target.value)}
                />
              </div>
            )}
            {error.length > 0 && <p className="wx-mcp-error">{error}</p>}
            <div className="wx-mcp-modal-actions">
              <button type="button" className="wx-button" onClick={() => setModal(null)}>{t('cancel')}</button>
              <button
                type="button"
                className="wx-button wx-button-primary"
                disabled={busy}
                onClick={() => void (tab === 'form' ? addServer() : importJson())}
              >
                {tab === 'form' ? t('addServer') : t('importJson')}
              </button>
            </div>
          </div>
        </div>
      )}

      {detail !== null && (
        <div className="wx-mcp-mask" onMouseDown={(event) => { if (event.target === event.currentTarget) setDetail(null) }}>
          <div className="wx-mcp-modal" role="dialog" aria-modal="true" aria-label={detail.name}>
            <div className="wx-mcp-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                <Avatar name={detail.name} size={40} />
                <div style={{ minWidth: 0 }}>
                  <h2 className="wx-mcp-modal-title">{detail.name}</h2>
                  {detail.type === 'skill' && detail.description.length > 0 && (
                    <p className="wx-mcp-modal-sub">{detail.description}</p>
                  )}
                </div>
              </div>
              <button type="button" className="wx-mcp-icon-btn" aria-label={t('cancel')} onClick={() => setDetail(null)}>×</button>
            </div>
            {detail.type === 'mcp' ? (
              <>
                <p className="wx-mcp-detail-path">
                  {t('mcpConfig')} ·{' '}
                  <span style={{ color: statusMeta(detail.config).color }}>{statusMeta(detail.config).label}</span>
                </p>
                <div className="wx-mcp-detail-actions">
                  <button
                    type="button"
                    className="wx-button"
                    disabled={busy || probe?.loading === true}
                    onClick={() => void probeTools(detail.config)}
                  >
                    {probe?.loading === true ? t('probing') : t('probeTools')}
                  </button>
                </div>
                {probe !== null && !probe.loading && probe.error !== undefined && (
                  <p className="wx-mcp-error">{probe.error}</p>
                )}
                {probe !== null && !probe.loading && probe.tools !== undefined && (
                  probe.tools.length === 0
                    ? <p className="wx-mcp-hint">{t('toolsEmpty')}</p>
                    : (
                      <ul className="wx-mcp-tool-list">
                        {probe.tools.map((tool, index) => <li key={`${tool}-${index}`}>{tool}</li>)}
                      </ul>
                    )
                )}
                <pre className="wx-mcp-detail-content">{JSON.stringify(detail.config, null, 2)}</pre>
              </>
            ) : (
              <>
                <p className="wx-mcp-detail-path">{detail.file ?? detail.path}</p>
                {detail.loading === true && <p className="wx-mcp-hint">{t('loading')}</p>}
                {detail.content !== undefined && <pre className="wx-mcp-detail-content">{detail.content}</pre>}
                <div className="wx-mcp-modal-actions">
                  <button type="button" className="wx-button" onClick={() => void openSkillsDirectory()}>
                    {t('openSkills')}
                  </button>
                  <button type="button" className="wx-button" onClick={() => setDetail(null)}>{t('close')}</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {confirming !== null && (
        <div className="wx-mcp-mask" onMouseDown={(event) => { if (event.target === event.currentTarget) setConfirming(null) }}>
          <div className="wx-mcp-modal" role="dialog" aria-modal="true" style={{ maxWidth: 460 }}>
            <h2 className="wx-mcp-modal-title">{t('deleteTitle')}</h2>
            <p className="wx-mcp-hint">
              {confirming.type === 'mcp'
                ? formatText(t('deleteMcpConfirm'), { name: confirming.name })
                : formatText(t('deleteSkillConfirm'), { name: confirming.name })}
            </p>
            <div className="wx-mcp-modal-actions">
              <button type="button" className="wx-button" onClick={() => setConfirming(null)}>{t('cancel')}</button>
              <button type="button" className="wx-button wx-button-danger" disabled={busy} onClick={() => void confirmRemove()}>
                {busy ? t('deleting') : t('confirmDelete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === 'backend-unavailable') return zh['unavailable']
    return error.message
  }
  return String(error)
}
