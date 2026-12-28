/**
 * 「市场」面板：魔搭社区 / Hugging Face / 内置技能的聚合入口。
 *
 * 形态沿用「MCP 与技能」页的卡片网格与弹层（`plugins/components` 的
 * Button / Tag / IconTile / Modal），不另起设计系统。数据来自后端
 * `mcpMarket.*` / `skillMarket.*`（见 `server/src/services/marketCatalog.ts`）。
 *
 * 两个子页：
 *   - MCP 市场：卡片给「连接 / 配置 / 详情」；连接会按条目配置建本地 MCP
 *     记录，配置则把条目预填进现有的 MCP 表单。
 *   - 技能市场：卡片给「安装 / 查看」；安装走 `skillMarket.install`，把
 *     SKILL.md 正文落成本地用户技能。
 */

import React from 'react'
import { Button, Modal, Tag } from '@/features/plugins/components'
import type { McpSkillsKey } from './locales'
import { cleanMarketDescription, formatMarketCount } from './market-utils'
import {
  getMcpPage,
  getSkillPage,
  primeMarket,
  setMcpPage,
  setSkillPage,
} from './marketStore'
import type {
  InstalledSkill,
  MarketMcpEntry,
  MarketPage,
  MarketSkillEntry,
  McpAuthInput,
  McpServerView,
  McpSkillsHost,
  McpTestResult,
} from './host'

type Translate = (key: McpSkillsKey, params?: Record<string, string>) => string

export interface MarketPanelProps {
  t: Translate
  host: McpSkillsHost
  /** 「配置」：把市场条目预填进父组件的 MCP 表单。 */
  onOpenMcpConfig: (entry: MarketMcpEntry) => void
  /** 安装 / 连接成功后通知父组件刷新本地列表。 */
  onChanged: () => void
  /** 从 AI 搜索结果跳转过来时携带的查询词（市场面板首次挂载时生效）。 */
  initialQuery?: string
  /** 跳转过来时优先展示哪个市场（技能搜索跳「技能市场」）。 */
  initialKind?: 'mcp' | 'skill'
}

interface MarketState<T> {
  items: T[]
  page: number
  total: number
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
  /** 已有数据、正在后台刷新（不盖骨架屏）。 */
  refreshing: boolean
  error: string
  partial: string
}

function initialMarketState<T>(): MarketState<T> {
  return {
    items: [],
    page: 1,
    total: 0,
    hasMore: false,
    loading: true,
    loadingMore: false,
    refreshing: false,
    error: '',
    partial: '',
  }
}

/** 缓存页 → 面板状态：有数据就立刻可渲染，不显示骨架屏。 */
function stateFromPage<T>(page: MarketPage<T>): MarketState<T> {
  return {
    items: page.items,
    page: page.page,
    total: page.total,
    hasMore: page.hasMore,
    loading: false,
    loadingMore: false,
    refreshing: false,
    error: '',
    partial: page.error ?? '',
  }
}

function formatText(template: string, params?: Record<string, string>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] !== undefined ? params[key] : match,
  )
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === 'backend-unavailable') return '后端未就绪，请稍后重试。'
    return error.message
  }
  return String(error)
}

/** 翻页追加时按 id 去重（同一仓库可能同时命中全文搜索与标签列表）。 */
function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

function sourceLabel(t: Translate, source: string): string {
  if (source === 'modelscope') return t('sourceModelscope')
  if (source === 'huggingface') return t('sourceHuggingface')
  if (source === 'builtin') return t('sourceBuiltin')
  return source
}

function transportLabel(transport: MarketMcpEntry['transport']): string {
  if (transport === 'stdio') return 'stdio'
  if (transport === 'sse') return 'sse'
  if (transport === 'http') return 'http'
  return '—'
}

function targetLabel(entry: MarketMcpEntry): string {
  if (entry.transport === 'stdio') {
    return [entry.command, ...entry.args].filter((item) => item.length > 0).join(' ') || '—'
  }
  return entry.url.length > 0 ? entry.url : '—'
}

/** 市场卡片样式：AI 搜索结果直接复用，保证视觉与操作入口一致。 */
export const MARKET_CARD_CSS = `
.wx-market{display:flex;flex-direction:column;gap:12px;min-width:0;height:100%;min-height:0;flex:1}
.wx-market-tabs{display:flex;align-items:center;gap:20px;flex:none}
.wx-market-tab{display:inline-flex;align-items:center;gap:8px;height:38px;margin-bottom:-1px;padding:0 2px;
  border:0;border-bottom:2px solid transparent;background:0 0;color:var(--wx-label-tertiary);font:inherit;
  font-size:15px;font-weight:500;line-height:20px;cursor:pointer;white-space:nowrap}
.wx-market-tab:hover{color:var(--wx-label-primary)}
.wx-market-tab[data-active="true"]{color:var(--wx-label-primary);border-bottom-color:var(--wx-label-primary)}
.wx-market-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0;flex:none;margin-top:12px}
.wx-market-sources{display:inline-flex;align-items:center;gap:1px;padding:2px;border-radius:7px;
  background:var(--wx-interactive-hover-solid);flex-wrap:wrap}
.wx-market-chip{height:22px;padding:0 8px;border:0;border-radius:5px;
  background:0 0;color:var(--wx-label-secondary);font:inherit;font-size:11.5px;line-height:20px;
  cursor:pointer;white-space:nowrap;transition:background var(--wx-duration-fast) var(--wx-ease-in-out),
  color var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-market-chip:hover{color:var(--wx-label-primary)}
.wx-market-chip[data-active="true"]{color:var(--wx-label-primary);background:var(--wx-bg-layer-1);
  font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.07)}
.wx-market-toolbar-end{margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
.wx-market-total{font-size:11px;line-height:16px;color:var(--wx-label-caption);font-variant-numeric:tabular-nums}
.wx-market-refreshing{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:16px;
  color:var(--wx-label-caption)}
.wx-market-refreshing::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--wx-label-caption);
  animation:wx-market-pulse 1s ease-in-out infinite}
@keyframes wx-market-pulse{0%,100%{opacity:.35}50%{opacity:1}}
.wx-market-note{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 10px;
  border:1px solid var(--wx-border-l1);border-radius:8px;background:var(--wx-bg-layer-1);
  color:var(--wx-label-tertiary);font-size:12px;line-height:18px;flex:none}
.wx-market-note-act{height:22px;padding:0 8px;border:1px solid var(--wx-border-l2);border-radius:6px;
  background:var(--wx-bg-layer-3);color:var(--wx-label-secondary);font:inherit;font-size:11px;
  line-height:20px;cursor:pointer}
.wx-market-note-act:hover{color:var(--wx-label-primary);border-color:var(--wx-border-l3)}
.wx-market-scroll{flex:1;min-height:0;overflow:auto;padding-bottom:40px;scrollbar-gutter:stable}
.wx-market-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:12px;align-content:start}
.wx-market-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;font-size:11px;
  line-height:16px;color:var(--wx-label-caption)}
.wx-market-meta b{font-weight:500;color:var(--wx-label-secondary)}
.wx-market-more{display:flex;justify-content:center;padding:4px 0 8px}
.wx-market-target{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-tertiary);
  font-family:var(--wx-font-mono);overflow-wrap:anywhere}
.wx-market-tags{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:8px}
.wx-market-param{display:flex;align-items:baseline;gap:8px;padding:6px 0;font-size:12px;line-height:18px}
.wx-market-param+.wx-market-param{border-top:1px solid var(--wx-border-l1)}
.wx-market-param-name{flex:none;font-family:var(--wx-font-mono);color:var(--wx-label-primary)}
.wx-market-param-desc{min-width:0;color:var(--wx-label-tertiary);overflow-wrap:anywhere}
.wx-market-param-required{flex:none;font-size:10px;line-height:14px;color:var(--wx-error)}
.wx-market-readme{margin:0;padding:12px;border:1px solid var(--wx-border-l1);border-radius:8px;
  background:var(--wx-code-block);color:var(--wx-label-secondary);font-family:var(--wx-font-mono);
  font-size:11.5px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:46vh;overflow:auto}
.wx-market-install-row{display:flex;flex-direction:column;gap:6px}
.wx-market-install-label{display:flex;flex-direction:column;gap:5px;font-size:12px;line-height:16px;color:var(--wx-label-secondary)}
.wx-market-params-form{display:flex;flex-direction:column;gap:10px}
.wx-market-install-input{box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:1px solid var(--wx-border-l2);
  border-radius:8px;background:var(--wx-bg-layer-1);color:var(--wx-label-primary);font:inherit;font-size:13px;outline:none}
.wx-market-install-input:focus{border-color:var(--wx-label-primary)}
.wx-market-hint{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-tertiary)}
`
export function McpMarketCard(props: {
  t: Translate
  entry: MarketMcpEntry
  busy: boolean
  onDetail: () => void
  onConfigure: () => void
  onConnect: () => void
}): React.ReactNode {
  const { t, entry } = props
  return (
    <article className="wx-mcp-card" data-kind="market-mcp">
      <div className="wx-mcp-card-top">
        <span className="wx-mcp-card-icon" aria-hidden="true">
          <PlugGlyph />
        </span>
        <div className="wx-mcp-card-title">
          <span className="wx-mcp-name" title={entry.displayName || entry.name}>
            {entry.displayName || entry.name}
          </span>
          <span className="wx-mcp-sub">
            {sourceLabel(t, entry.source)} · {transportLabel(entry.transport)}
          </span>
        </div>
        <span
          className="wx-mcp-state"
          data-state={entry.connectable ? 'ready' : 'disabled'}
          title={entry.connectable ? undefined : t('marketNoConfig')}
        >
          <span className="wx-mcp-dot" />
          {entry.connectable ? t('marketConnectable') : t('marketNeedConfigShort')}
        </span>
      </div>
      <p className="wx-mcp-desc" title={entry.description}>
        {(() => { const d = cleanMarketDescription(entry.description); return d.length > 0 ? d : entry.name })()}
      </p>
      <div className="wx-mcp-card-foot">
        <span className="wx-mcp-meta">
          {entry.category.length > 0 && <span className="wx-mcp-chip">{entry.category}</span>}
          {entry.stars > 0 && <span>★ {formatMarketCount(entry.stars)}</span>}
          {entry.downloads > 0 && <span>{t('marketDownloads')} {formatMarketCount(entry.downloads)}</span>}
          {entry.verified && <span className="wx-mcp-chip" data-tone="beta">{t('marketVerified')}</span>}
          {entry.official && <span className="wx-mcp-chip" data-tone="beta">{t('marketOfficial')}</span>}
        </span>
        <div className="wx-mcp-acts">
          <button type="button" className="wx-mcp-act" onClick={props.onDetail}>{t('marketDetail')}</button>
          <button type="button" className="wx-mcp-act" onClick={props.onConfigure}>{t('marketConfigure')}</button>
          <button
            type="button"
            className="wx-mcp-act"
            data-primary="true"
            disabled={!entry.connectable || props.busy}
            onClick={props.onConnect}
          >
            {props.busy ? t('loading') : t('marketConnect')}
          </button>
        </div>
      </div>
    </article>
  )
}

export function SkillMarketCard(props: {
  t: Translate
  entry: MarketSkillEntry
  busy: boolean
  onDetail: () => void
  onInstall: () => void
}): React.ReactNode {
  const { t, entry } = props
  return (
    <article className="wx-mcp-card" data-kind="market-skill">
      <div className="wx-mcp-card-top">
        <span className="wx-mcp-card-icon" aria-hidden="true">
          <SkillGlyph />
        </span>
        <div className="wx-mcp-card-title">
          <span className="wx-mcp-name" title={entry.name}>{entry.name}</span>
          <span className="wx-mcp-sub">
            {sourceLabel(t, entry.source)}
            {entry.owner.length > 0 ? ` · ${entry.owner}` : ''}
            {entry.version.length > 0 ? ` · ${entry.version}` : ''}
          </span>
        </div>
        <span className="wx-mcp-state" data-state={entry.installable ? 'ready' : 'disabled'}>
          <span className="wx-mcp-dot" />
          {entry.installable ? t('marketInstallable') : t('marketSourceFailed')}
        </span>
      </div>
      <p className="wx-mcp-desc" title={entry.description}>
        {(() => { const d = cleanMarketDescription(entry.description); return d.length > 0 ? d : entry.name })()}
      </p>
      <div className="wx-mcp-card-foot">
        <span className="wx-mcp-meta">
          {entry.category.length > 0 && <span className="wx-mcp-chip">{entry.category}</span>}
          {entry.downloads > 0 && <span>{t('marketDownloads')} {formatMarketCount(entry.downloads)}</span>}
          {entry.likes > 0 && <span>{t('marketLikes')} {formatMarketCount(entry.likes)}</span>}
        </span>
        <div className="wx-mcp-acts">
          <button type="button" className="wx-mcp-act" onClick={props.onDetail}>{t('view')}</button>
          <button
            type="button"
            className="wx-mcp-act"
            data-primary="true"
            disabled={!entry.installable || props.busy}
            onClick={props.onInstall}
          >
            {props.busy ? t('loading') : t('marketInstall')}
          </button>
        </div>
      </div>
    </article>
  )
}

function McpMarketDetailModal(props: {
  t: Translate
  entry: MarketMcpEntry
  onClose: () => void
  onConfigure: () => void
}): React.ReactNode {
  const { t, entry } = props
  return (
    <Modal
      open
      title={entry.displayName || entry.name}
      closeLabel={t('close')}
      onClose={props.onClose}
      footer={
        <>
          {entry.homepage.length > 0 && (
            <Button onClick={() => void openExternal(entry.homepage)}>{t('marketOpenHomepage')}</Button>
          )}
          <Button onClick={props.onConfigure}>{t('marketConfigure')}</Button>
          <Button primary onClick={props.onClose}>{t('close')}</Button>
        </>
      }
    >
      <div className="wx-mcp-meta">
        <Tag>{sourceLabel(t, entry.source)}</Tag>
        <Tag>{transportLabel(entry.transport)}</Tag>
        {entry.category.length > 0 && <Tag>{entry.category}</Tag>}
        {entry.verified && <Tag beta>{t('marketVerified')}</Tag>}
      </div>
      <p className="wx-market-target">{targetLabel(entry)}</p>
      {entry.description.length > 0 && <p className="wx-market-hint">{entry.description}</p>}
      {entry.tags.length > 0 && (
        <div className="wx-market-tags">
          {entry.tags.map((tag) => <Tag key={tag}>{tag}</Tag>)}
        </div>
      )}
      {entry.requiredParams.length > 0 && (
        <section className="wx-mcp-section">
          <div className="wx-mcp-section-head">
            <h4 className="wx-mcp-section-title">{t('marketRequiredParams')}</h4>
            <span className="wx-mcp-section-count">{entry.requiredParams.length}</span>
          </div>
          <div>
            {entry.requiredParams.map((param) => (
              <div className="wx-market-param" key={`${param.location}:${param.name}`}>
                <span className="wx-market-param-name">{param.name}</span>
                {param.required && <span className="wx-market-param-required">required</span>}
                <span className="wx-market-param-desc">{param.description}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      {entry.tools.length > 0 && (
        <section className="wx-mcp-section">
          <div className="wx-mcp-section-head">
            <h4 className="wx-mcp-section-title">{t('marketTools')}</h4>
            <span className="wx-mcp-section-count">{entry.tools.length}</span>
          </div>
          <ul className="wx-mcp-list">
            {entry.tools.map((tool) => (
              <li key={tool.name}>
                <span className="wx-mcp-list-name">{tool.name}</span>
                <span className="wx-mcp-list-desc" title={tool.description}>{tool.description}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {entry.readme.length > 0 && (
        <section className="wx-mcp-section">
          <div className="wx-mcp-section-head">
            <h4 className="wx-mcp-section-title">{t('marketReadme')}</h4>
          </div>
          <pre className="wx-market-readme">{entry.readme}</pre>
        </section>
      )}
    </Modal>
  )
}

function SkillMarketDetailModal(props: {
  t: Translate
  entry: MarketSkillEntry
  markdown: string
  loading: boolean
  error: string
  onClose: () => void
  onInstall: () => void
}): React.ReactNode {
  const { t, entry } = props
  return (
    <Modal
      open
      title={entry.name}
      closeLabel={t('close')}
      onClose={props.onClose}
      footer={
        <>
          {entry.detailUrl.length > 0 && (
            <Button onClick={() => void openExternal(entry.detailUrl)}>{t('marketOpenHomepage')}</Button>
          )}
          <Button primary onClick={props.onInstall} disabled={!entry.installable}>{t('marketInstall')}</Button>
        </>
      }
    >
      <div className="wx-mcp-meta">
        <Tag>{sourceLabel(t, entry.source)}</Tag>
        {entry.owner.length > 0 && <Tag>{entry.owner}</Tag>}
        {entry.category.length > 0 && <Tag>{entry.category}</Tag>}
        {entry.downloads > 0 && <span className="wx-mcp-status">{t('marketDownloads')} {entry.downloads}</span>}
        {entry.likes > 0 && <span className="wx-mcp-status">{t('marketLikes')} {entry.likes}</span>}
      </div>
      {entry.description.length > 0 && <p className="wx-market-hint">{entry.description}</p>}
      {props.loading && <p className="wx-market-hint">{t('loading')}</p>}
      {props.error.length > 0 && <div className="wx-mcp-banner" data-kind="error">{props.error}</div>}
      {props.markdown.length > 0 && (
        <pre className="wx-market-readme">{props.markdown}</pre>
      )}
    </Modal>
  )
}

function InstallSkillModal(props: {
  t: Translate
  entry: MarketSkillEntry
  busy: boolean
  onClose: () => void
  onSubmit: (name: string, replace: boolean) => Promise<void>
}): React.ReactNode {
  const { t, entry } = props
  const [name, setName] = React.useState(entry.name)
  const [replace, setReplace] = React.useState(false)
  const [error, setError] = React.useState('')
  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      setError(t('invalid'))
      return
    }
    setError('')
    try {
      await props.onSubmit(trimmed, replace)
      props.onClose()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }
  return (
    <Modal
      open
      title={t('marketInstallTitle')}
      closeLabel={t('cancel')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose} disabled={props.busy}>{t('cancel')}</Button>
          <Button primary disabled={props.busy} onClick={() => void submit()}>
            {props.busy ? t('saving') : t('marketInstall')}
          </Button>
        </>
      }
    >
      <div className="wx-market-install-row">
        <label className="wx-market-install-label" htmlFor="wx-market-install-name">{t('marketInstallName')}</label>
        <input
          id="wx-market-install-name"
          className="wx-market-install-input"
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        <p className="wx-market-hint">{entry.description}</p>
        <label className="wx-market-install-label">
          <span>{t('marketReplaceSkill')}</span>
          <input type="checkbox" checked={replace} onChange={(event) => setReplace(event.target.checked)} />
        </label>
        {error.length > 0 && <div className="wx-mcp-banner" data-kind="error">{error}</div>}
      </div>
    </Modal>
  )
}

export interface MarketConnectExtras {
  headers?: Record<string, string>
  env?: Record<string, string>
  auth?: McpAuthInput
}

function ConnectMcpModal(props: {
  t: Translate
  entry: MarketMcpEntry
  busy: boolean
  onClose: () => void
  onSubmit: (name: string, extras: MarketConnectExtras) => Promise<void>
}): React.ReactNode {
  const { t, entry } = props
  const [name, setName] = React.useState(entry.name)
  const location = entry.transport === 'stdio' ? 'env' : 'header'
  const params = entry.requiredParams.filter((param) => param.required && param.location === location)
  const [values, setValues] = React.useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {}
    for (const param of params) initial[param.name] = param.default ?? ''
    return initial
  })
  const [token, setToken] = React.useState('')
  const [error, setError] = React.useState('')
  const submit = async (): Promise<void> => {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      setError(t('invalid'))
      return
    }
    const missing = params.filter((param) => (values[param.name] ?? '').trim().length === 0)
    if (missing.length > 0) {
      setError(`${t('marketNeedParams')}：${missing.map((param) => param.name).join('、')}`)
      return
    }
    setError('')
    const extras: MarketConnectExtras = {}
    if (location === 'env') extras.env = { ...entry.env, ...values }
    else extras.headers = { ...entry.headers, ...values }
    if (token.trim().length > 0) extras.auth = { type: 'bearer', token: token.trim() }
    try {
      await props.onSubmit(trimmed, extras)
      props.onClose()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }
  return (
    <Modal
      open
      title={t('marketConnectTitle')}
      closeLabel={t('cancel')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose} disabled={props.busy}>{t('cancel')}</Button>
          <Button primary disabled={props.busy} onClick={() => void submit()}>
            {props.busy ? t('saving') : t('marketConnect')}
          </Button>
        </>
      }
    >
      <div className="wx-market-install-row">
        <label className="wx-market-install-label" htmlFor="wx-market-connect-name">{t('name')}</label>
        <input
          id="wx-market-connect-name"
          className="wx-market-install-input"
          value={name}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        {params.length > 0 && (
          <div className="wx-market-params-form">
            {params.map((param) => (
              <label className="wx-market-install-label" key={param.name}>
                <span>{param.name}（{param.location === 'env' ? 'env' : 'header'}）</span>
                <input
                  className="wx-market-install-input"
                  type={/token|key|secret|password/i.test(param.name) ? 'password' : 'text'}
                  value={values[param.name] ?? ''}
                  placeholder={param.description || param.name}
                  onChange={(event) => setValues((current) => ({ ...current, [param.name]: event.target.value }))}
                />
                {param.description.length > 0 && <span className="wx-market-hint">{param.description}</span>}
              </label>
            ))}
          </div>
        )}
        <label className="wx-market-install-label">
          <span>{t('marketBearerToken')}</span>
          <input
            className="wx-market-install-input"
            type="password"
            value={token}
            placeholder="Bearer token（可选，仅存本机凭据库）"
            onChange={(event) => setToken(event.target.value)}
          />
        </label>
        <p className="wx-market-target">{targetLabel(entry)}</p>
        <p className="wx-market-hint">{entry.description}</p>
        {error.length > 0 && <div className="wx-mcp-banner" data-kind="error">{error}</div>}
      </div>
    </Modal>
  )
}

function openExternal(url: string): void {
  if (typeof window === 'undefined') return
  const bridge = (window as unknown as { wexora?: { openExternal?: (target: string) => Promise<boolean> } }).wexora
  if (bridge?.openExternal !== undefined) {
    void bridge.openExternal(url)
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

function MarketEmpty(props: { t: Translate; kind: 'mcp' | 'skill' }): React.ReactNode {
  return (
    <div className="wx-mcp-empty">
      <span className="wx-mcp-empty-icon">{props.kind === 'mcp' ? <PlugGlyph /> : <SkillGlyph />}</span>
      <p className="wx-mcp-empty-title">{props.t('marketEmpty')}</p>
      <p className="wx-mcp-empty-hint">{props.t('marketEmptyHint')}</p>
    </div>
  )
}

function PlugGlyph(): React.ReactNode {
  return (
    <svg width={20} height={20} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0V7ZM12 16v5" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function SkillGlyph(): React.ReactNode {
  return (
    <svg width={20} height={20} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6 3h8l4 4v14H6V3Zm8 0v4h4M9 12h6M9 16h4" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function MarketPanel(props: MarketPanelProps): React.ReactNode {
  const { t, host } = props
  const [kind, setKind] = React.useState<'mcp' | 'skill'>(props.initialKind ?? 'mcp')
  const [source, setSource] = React.useState('all')
  const [query, setQuery] = React.useState(props.initialQuery?.trim() ?? '')
  // 首屏直接从启动预热的 store 里取，避免打开页面先看到骨架屏。
  const [mcp, setMcp] = React.useState<MarketState<MarketMcpEntry>>(() => {
    const cached = getMcpPage('all')
    return cached === undefined ? initialMarketState() : stateFromPage(cached)
  })
  const [skills, setSkills] = React.useState<MarketState<MarketSkillEntry>>(() => {
    const cached = getSkillPage('all')
    return cached === undefined ? initialMarketState() : stateFromPage(cached)
  })
  const actions = useMarketActions({
    t,
    host,
    onChanged: props.onChanged,
    onOpenMcpConfig: props.onOpenMcpConfig,
  })
  const notice = actions.notice

  React.useEffect(() => {
    if (props.initialQuery !== undefined) setQuery(props.initialQuery.trim())
    if (props.initialKind !== undefined) setKind(props.initialKind)
  }, [props.initialQuery, props.initialKind])

  const loadMcp = React.useCallback(async (nextPage: number, append: boolean): Promise<void> => {
    setMcp((current) => ({
      ...current,
      loading: !append && current.items.length === 0,
      refreshing: !append && current.items.length > 0,
      loadingMore: append,
      error: '',
      partial: '',
    }))
    try {
      const page = await host.listMcpMarket({ source, query, page: nextPage, pageSize: 20 })
      if (nextPage === 1) setMcpPage(source, query, page)
      setMcp((current) => ({
        items: dedupeById(append ? [...current.items, ...page.items] : page.items),
        page: nextPage,
        total: page.total,
        hasMore: page.hasMore,
        loading: false,
        loadingMore: false,
        refreshing: false,
        error: '',
        partial: page.error ?? '',
      }))
    } catch (cause) {
      setMcp((current) => ({
        ...current,
        loading: false,
        loadingMore: false,
        refreshing: false,
        error: messageOf(cause),
      }))
    }
  }, [host, source, query])

  const loadSkill = React.useCallback(async (nextPage: number, append: boolean): Promise<void> => {
    setSkills((current) => ({
      ...current,
      loading: !append && current.items.length === 0,
      refreshing: !append && current.items.length > 0,
      loadingMore: append,
      error: '',
      partial: '',
    }))
    try {
      const page = await host.listSkillMarket({ source, query, page: nextPage, pageSize: 20 })
      if (nextPage === 1) setSkillPage(source, query, page)
      setSkills((current) => ({
        items: dedupeById(append ? [...current.items, ...page.items] : page.items),
        page: nextPage,
        total: page.total,
        hasMore: page.hasMore,
        loading: false,
        loadingMore: false,
        refreshing: false,
        error: '',
        partial: page.error ?? '',
      }))
    } catch (cause) {
      setSkills((current) => ({
        ...current,
        loading: false,
        loadingMore: false,
        refreshing: false,
        error: messageOf(cause),
      }))
    }
  }, [host, source, query])

  React.useEffect(() => {
    primeMarket(host)
    // store 里已有这个视图：立刻填充，不闪骨架屏。
    const cached = kind === 'mcp' ? getMcpPage(source, query) : getSkillPage(source, query)
    if (cached !== undefined) {
      if (kind === 'mcp') setMcp(stateFromPage(cached as MarketPage<MarketMcpEntry>))
      else setSkills(stateFromPage(cached as MarketPage<MarketSkillEntry>))
    } else {
      // 前端 store 没有，但后端可能有启动预热 / 落盘缓存：先 peek 一次。
      const peek = kind === 'mcp'
        ? host.peekMcpMarket({ source, query, page: 1, pageSize: 20 })
        : host.peekSkillMarket({ source, query, page: 1, pageSize: 20 })
      void peek
        .then((page) => {
          if (page === undefined) return
          if (kind === 'mcp') {
            setMcp((current) => current.items.length === 0
              ? stateFromPage(page as MarketPage<MarketMcpEntry>)
              : current)
          } else {
            setSkills((current) => current.items.length === 0
              ? stateFromPage(page as MarketPage<MarketSkillEntry>)
              : current)
          }
        })
        .catch(() => undefined)
    }
    const timer = window.setTimeout(() => {
      if (kind === 'mcp') void loadMcp(1, false)
      else void loadSkill(1, false)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [kind, source, query, host, loadMcp, loadSkill])

  const switchKind = (next: 'mcp' | 'skill'): void => {
    setKind(next)
    setSource('all')
    // 切换子页保留当前搜索词，避免从 AI 搜索带过来的查询被清空。
    const cached = next === 'mcp' ? getMcpPage('all', query) : getSkillPage('all', query)
    if (cached !== undefined) {
      if (next === 'mcp') setMcp(stateFromPage(cached as MarketPage<MarketMcpEntry>))
      else setSkills(stateFromPage(cached as MarketPage<MarketSkillEntry>))
    }
  }

  const selectSource = (next: string): void => {
    setSource(next)
    const cached = kind === 'mcp' ? getMcpPage(next, query) : getSkillPage(next, query)
    if (cached !== undefined) {
      if (kind === 'mcp') setMcp(stateFromPage(cached as MarketPage<MarketMcpEntry>))
      else setSkills(stateFromPage(cached as MarketPage<MarketSkillEntry>))
    }
  }

  const refresh = async (): Promise<void> => {
    try {
      await host.refreshMarket(kind)
    } catch {
      /* 刷新缓存失败不阻断重新拉取 */
    }
    if (kind === 'mcp') await loadMcp(1, false)
    else await loadSkill(1, false)
  }

  const loadMore = (): void => {
    if (kind === 'mcp') {
      if (mcp.hasMore && !mcp.loadingMore) void loadMcp(mcp.page + 1, true)
      return
    }
    if (skills.hasMore && !skills.loadingMore) void loadSkill(skills.page + 1, true)
  }

  const sources = kind === 'mcp'
    ? [
        { id: 'all', label: t('sourceAll') },
        { id: 'modelscope', label: t('sourceModelscope') },
        { id: 'huggingface', label: t('sourceHuggingface') },
      ]
    : [
        { id: 'all', label: t('sourceAll') },
        { id: 'builtin', label: t('sourceBuiltin') },
        { id: 'modelscope', label: t('sourceModelscope') },
        { id: 'huggingface', label: t('sourceHuggingface') },
      ]
  const state = kind === 'mcp' ? mcp : skills
  // 「全部来源」里某个来源超时是常态（HF 慢），用一行灰字提示即可，
  // 不要弹红条 —— 红条应该留给「当前来源整体失败」。
  const errorText = state.error.length > 0
    ? formatText(t('marketError'), { message: state.error })
    : ''
  const partialText = state.partial.length > 0 && state.error.length === 0
    ? state.partial
    : ''

  return (
    <div className="wx-market">
      <style>{MARKET_CARD_CSS}</style>

      <div className="wx-market-tabs" role="tablist" aria-label={t('marketTitle')}>
        <button
          type="button"
          role="tab"
          aria-selected={kind === 'mcp'}
          className="wx-market-tab"
          data-active={kind === 'mcp'}
          onClick={() => switchKind('mcp')}
        >
          {t('marketMcp')}
          <span className="wx-mcp-count">{mcp.items.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={kind === 'skill'}
          className="wx-market-tab"
          data-active={kind === 'skill'}
          onClick={() => switchKind('skill')}
        >
          {t('marketSkills')}
          <span className="wx-mcp-count">{skills.items.length}</span>
        </button>
      </div>

      <div className="wx-market-toolbar">
        <input
          className="wx-mcp-search"
          placeholder={kind === 'mcp' ? t('marketSearchMcp') : t('marketSearchSkills')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="wx-market-sources">
          {sources.map((item) => (
            <button
              key={item.id}
              type="button"
              className="wx-market-chip"
              data-active={source === item.id}
              onClick={() => selectSource(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <span className="wx-market-toolbar-end">
          {state.refreshing && <span className="wx-market-refreshing">{t('marketLoading')}</span>}
          <span className="wx-market-total">{formatText(t('marketTotal'), { count: String(state.total) })}</span>
          <Button onClick={() => void refresh()} disabled={state.loading || state.loadingMore}>{t('marketRefresh')}</Button>
        </span>
      </div>

      {notice.length > 0 && <div className="wx-mcp-banner" data-kind="ok">{notice}</div>}
      {errorText.length > 0 && <div className="wx-mcp-banner" data-kind="error">{errorText}</div>}
      {partialText.length > 0 && (
        <div className="wx-market-note" role="status">
          <span>{formatText(t('marketPartialHint'), { message: partialText })}</span>
          {source === 'all' && (
            <button type="button" className="wx-market-note-act" onClick={() => void refresh()}>
              {t('marketRetry')}
            </button>
          )}
        </div>
      )}

      <div className="wx-market-scroll">
        <div className="wx-market-grid">
          {state.loading && state.items.length === 0 ? (
            <>
              <div className="wx-mcp-skeleton" />
              <div className="wx-mcp-skeleton" />
              <div className="wx-mcp-skeleton" />
            </>
          ) : state.items.length === 0 ? (
            <MarketEmpty t={t} kind={kind} />
          ) : kind === 'mcp' ? (
            (mcp.items as MarketMcpEntry[]).map((entry) => (
              <McpMarketCard
                key={entry.id}
                t={t}
                entry={entry}
                busy={actions.busy}
                onDetail={() => actions.openMcpDetail(entry)}
                onConfigure={() => actions.openMcpConfig(entry)}
                onConnect={() => actions.handleConnectCard(entry)}
              />
            ))
          ) : (
            (skills.items as MarketSkillEntry[]).map((entry) => (
              <SkillMarketCard
                key={entry.id}
                t={t}
                entry={entry}
                busy={actions.busy}
                onDetail={() => actions.openSkillDetail(entry)}
                onInstall={() => actions.handleInstallCard(entry)}
              />
            ))
          )}
        </div>

        {state.hasMore && state.items.length > 0 && (
          <div className="wx-market-more">
            <Button onClick={loadMore} disabled={state.loadingMore}>
              {state.loadingMore ? t('loading') : t('marketLoadMore')}
            </Button>
          </div>
        )}
      </div>

      {actions.elements}
    </div>
  )
}

export interface MarketActionsOptions {
  t: Translate
  host?: McpSkillsHost
  onChanged: () => void
  onOpenMcpConfig: (entry: MarketMcpEntry) => void
  flash?: (message: string) => void
}

/**
 * 市场条目的「连接 / 配置 / 详情 / 安装」统一动作。
 * 市场页与 AI 智能搜索结果共用这一套，保证两条入口的行为完全一致。
 */
export function useMarketActions(options: MarketActionsOptions): {
  elements: React.ReactNode
  busy: boolean
  notice: string
  openMcpDetail: (entry: MarketMcpEntry) => void
  openSkillDetail: (entry: MarketSkillEntry) => void
  openMcpConfig: (entry: MarketMcpEntry) => void
  handleConnectCard: (entry: MarketMcpEntry) => void
  handleInstallCard: (entry: MarketSkillEntry) => void
} {
  const { t, host, onChanged, onOpenMcpConfig, flash: externalFlash } = options
  const [notice, setNotice] = React.useState('')
  const [mcpDetail, setMcpDetail] = React.useState<MarketMcpEntry | null>(null)
  const [skillDetail, setSkillDetail] = React.useState<null | {
    entry: MarketSkillEntry
    markdown: string
    loading: boolean
    error: string
  }>(null)
  const [installTarget, setInstallTarget] = React.useState<MarketSkillEntry | null>(null)
  const [installing, setInstalling] = React.useState(false)
  const [connectTarget, setConnectTarget] = React.useState<MarketMcpEntry | null>(null)
  const [connecting, setConnecting] = React.useState(false)
  const noticeTimer = React.useRef<number | undefined>(undefined)

  const flash = React.useCallback((message: string): void => {
    if (externalFlash !== undefined) {
      externalFlash(message)
      return
    }
    setNotice(message)
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), 4200)
  }, [externalFlash])

  React.useEffect(() => () => {
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current)
  }, [])

  const openMcpDetail = React.useCallback((entry: MarketMcpEntry): void => {
    // 列表页 readme / 工具列表是截断的（HF 标签条目甚至为空）：按需补全详情。
    setMcpDetail(entry)
    if (host === undefined) return
    void host.getMcpMarketDetail(entry.source, entry.id).then(
      (full) => setMcpDetail((current) => current?.id === entry.id ? full : current),
      () => undefined,
    )
  }, [host])

  const openSkillDetail = React.useCallback((entry: MarketSkillEntry): void => {
    setSkillDetail({ entry, markdown: entry.instruction ?? '', loading: entry.instruction === undefined, error: '' })
    if (host === undefined) return
    void host.getSkillMarketDetail(entry.source, entry.id).then(
      (result) => setSkillDetail({ entry: result.entry, markdown: result.markdown ?? '', loading: false, error: '' }),
      (cause) => setSkillDetail({ entry, markdown: '', loading: false, error: messageOf(cause) }),
    )
  }, [host])

  const openMcpConfig = React.useCallback((entry: MarketMcpEntry): void => {
    onOpenMcpConfig(entry)
  }, [onOpenMcpConfig])

  const handleConnectCard = React.useCallback((entry: MarketMcpEntry): void => {
    const location = entry.transport === 'stdio' ? 'env' : 'header'
    const required = entry.requiredParams.filter((param) => param.required && param.location === location)
    if (required.length > 0) {
      flash(t('marketNeedParams'))
      openMcpConfig(entry)
      return
    }
    setConnectTarget(entry)
  }, [flash, openMcpConfig, t])

  const handleInstallCard = React.useCallback((entry: MarketSkillEntry): void => {
    setInstallTarget(entry)
  }, [])

  const install = async (name: string, replace: boolean): Promise<void> => {
    if (installTarget === null || host === undefined) return
    setInstalling(true)
    try {
      const skill: InstalledSkill = await host.installSkillMarket({
        source: installTarget.source,
        id: installTarget.id,
        name,
        ...(replace ? { replace: true } : {}),
      })
      flash(formatText(t('marketInstalled'), { name: skill.name }))
      onChanged()
    } finally {
      setInstalling(false)
    }
  }

  const connect = async (name: string, extras: MarketConnectExtras): Promise<void> => {
    if (connectTarget === null || host === undefined) return
    setConnecting(true)
    try {
      const server: McpServerView = await host.connectMcpMarket({
        source: connectTarget.source,
        id: connectTarget.id,
        name,
        ...(extras.headers === undefined ? {} : { headers: extras.headers }),
        ...(extras.env === undefined ? {} : { env: extras.env }),
        ...(extras.auth === undefined ? {} : { auth: extras.auth }),
      })
      onChanged()
      // 市场连接必须真正握手并拉回工具清单才算成功；失败时给出明确错误而不是「已连接」。
      let test: McpTestResult | undefined
      try {
        test = await host.testMcp(server.id)
      } catch (cause) {
        flash(formatText(t('testFailed'), { message: messageOf(cause) }))
        onChanged()
        return
      }
      onChanged()
      if (test.ok) {
        flash(formatText(t('marketConnected'), { name: server.name }))
      } else {
        flash(formatText(t('testFailed'), { message: test.error ?? t('statusError') }))
      }
    } catch (cause) {
      flash(messageOf(cause))
    } finally {
      setConnecting(false)
    }
  }

  const elements = (
    <>
      {mcpDetail !== null && (
        <McpMarketDetailModal
          t={t}
          entry={mcpDetail}
          onClose={() => setMcpDetail(null)}
          onConfigure={() => {
            const entry = mcpDetail
            setMcpDetail(null)
            openMcpConfig(entry)
          }}
        />
      )}
      {skillDetail !== null && (
        <SkillMarketDetailModal
          t={t}
          entry={skillDetail.entry}
          markdown={skillDetail.markdown}
          loading={skillDetail.loading}
          error={skillDetail.error}
          onClose={() => setSkillDetail(null)}
          onInstall={() => {
            const entry = skillDetail.entry
            setSkillDetail(null)
            setInstallTarget(entry)
          }}
        />
      )}
      {installTarget !== null && (
        <InstallSkillModal
          t={t}
          entry={installTarget}
          busy={installing}
          onClose={() => setInstallTarget(null)}
          onSubmit={install}
        />
      )}
      {connectTarget !== null && (
        <ConnectMcpModal
          t={t}
          entry={connectTarget}
          busy={connecting}
          onClose={() => setConnectTarget(null)}
          onSubmit={connect}
        />
      )}
    </>
  )

  return {
    elements,
    busy: connecting || installing,
    notice,
    openMcpDetail,
    openSkillDetail,
    openMcpConfig,
    handleConnectCard,
    handleInstallCard,
  }
}
