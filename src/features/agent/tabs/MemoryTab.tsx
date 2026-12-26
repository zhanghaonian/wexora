/**
 * 智能体页 · 记忆标签页。
 *
 * 记忆分 global / workspace / session 三个作用域；`memory.list` 按作用域列，
 * `memory.search` 做相关性检索（不注入）。这里提供列表、检索、添加、删除、
 * 重置命中统计，以及查看 `memory.prompt` 产出的注入片段。
 */

import React from 'react'
import type { AgentHost, MemoryEntry, MemoryScope } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  IconButton,
  messageOf,
  type Translate,
} from './shared'
import { MemorySettingsCard } from './MemorySettingsCard'

export interface MemoryTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
  workspaceId: string | undefined
}

const SCOPES: MemoryScope[] = ['global', 'workspace', 'session']

function scopeLabel(t: Translate, scope: MemoryScope): string {
  switch (scope) {
    case 'workspace':
      return t('memoryScopeWorkspace')
    case 'session':
      return t('memoryScopeSession')
    default:
      return t('memoryScopeGlobal')
  }
}

export function MemoryTab(props: MemoryTabProps): React.ReactNode {
  const { host, t, sessionId, workspaceId } = props
  const [scope, setScope] = React.useState<MemoryScope>('global')
  const [items, setItems] = React.useState<MemoryEntry[]>([])
  const [total, setTotal] = React.useState(0)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [debouncedQuery, setDebouncedQuery] = React.useState('')
  const [text, setText] = React.useState('')
  const [tags, setTags] = React.useState('')
  const [prompt, setPrompt] = React.useState<string | null>(null)
  const [confirmReset, setConfirmReset] = React.useState(false)
  const [editing, setEditing] = React.useState<string | null>(null)
  const [editText, setEditText] = React.useState('')
  const [editTags, setEditTags] = React.useState('')

  // 检索是服务端打分，输入每敲一个键就打一次 RPC 太吵：300ms 防抖。
  React.useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 300)
    return () => window.clearTimeout(timer)
  }, [query])

  const scopeId = scope === 'workspace' ? workspaceId : scope === 'session' ? sessionId : undefined
  const scopeReady = scope === 'global' || scopeId !== undefined

  const load = React.useCallback(async (): Promise<void> => {
    if (!scopeReady) {
      setItems([])
      setTotal(0)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const trimmed = debouncedQuery.trim()
      if (trimmed.length > 0) {
        const result = await host.memorySearch({
          text: trimmed,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(scope === 'global' ? { globalOnly: true } : {}),
          limit: 100,
        })
        setItems(result.items)
        setTotal(result.items.length)
      } else {
        const result = await host.memoryList({ scope, ...(scopeId === undefined ? {} : { scopeId }), limit: 200 })
        setItems(result.items)
        setTotal(result.total)
      }
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, debouncedQuery, scope, scopeId, scopeReady, sessionId, workspaceId, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const run = React.useCallback(async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      await load()
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }, [busy, load, t])

  const addMemory = (): void => {
    void run(async () => {
      const trimmed = text.trim()
      if (trimmed.length === 0) throw new Error(t('itemRequired'))
      const parsedTags = tags
        .split(/[,，]/u)
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0)
      await host.memoryRemember({
        text: trimmed,
        scope,
        ...(scopeId === undefined ? {} : { scopeId }),
        ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
      })
      setText('')
      setTags('')
    })
  }

  const removeMemory = (id: string): void => {
    void run(async () => {
      await host.memoryForget(id)
    })
  }

  const startEdit = (item: MemoryEntry): void => {
    setEditing(item.id)
    setEditText(item.text)
    setEditTags(item.tags.join(', '))
  }

  const saveEdit = (id: string): void => {
    void run(async () => {
      const next = editText.trim()
      if (next.length === 0) throw new Error(t('itemRequired'))
      const tags = editTags
        .split(/[,，]/u)
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0)
      await host.memoryUpdate(id, { text: next, tags })
      setEditing(null)
    })
  }

  const resetStats = (): void => {
    setConfirmReset(false)
    void run(async () => {
      await host.memoryResetStats()
    })
  }

  const viewPrompt = (): void => {
    void run(async () => {
      const result = await host.memoryPrompt({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(query.trim().length === 0 ? {} : { text: query.trim() }),
        limit: 12,
      })
      setPrompt(result.prompt)
    })
  }

  return (
    <section className="wx-agent-section">
      <MemorySettingsCard />
      <div className="wx-agent-section-head">
        <div className="wx-agent-toolbar">
          <select
            className="wx-agent-select"
            value={scope}
            onChange={(event) => setScope(event.target.value as MemoryScope)}
          >
            {SCOPES.map((item) => (
              <option key={item} value={item}>{scopeLabel(t, item)}</option>
            ))}
          </select>
          <input
            className="wx-agent-search"
            placeholder={t('memorySearch')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
          <AgentButton label={t('memoryPrompt')} disabled={busy} onClick={viewPrompt} />
          <AgentButton label={t('memoryResetStats')} variant="danger" onClick={() => setConfirmReset(true)} />
        </div>
      </div>

      {!scopeReady && <Hint text={scope === 'workspace' ? t('workspaceIdMissing') : t('sessionIdMissing')} />}

      <div className="wx-agent-card">
        <textarea
          className="wx-agent-field wx-agent-textarea"
          placeholder={t('memoryTextPlaceholder')}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <div className="wx-agent-toolbar">
          <input
            className="wx-agent-search"
            style={{ flex: 1, width: 'auto' }}
            placeholder={t('memoryTagsPlaceholder')}
            value={tags}
            onChange={(event) => setTags(event.target.value)}
          />
          <AgentButton label={t('memoryAdd')} variant="primary" disabled={busy || !scopeReady} onClick={addMemory} />
        </div>
      </div>

      <ErrorText text={error} />

      {items.length === 0 ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={debouncedQuery.trim().length > 0 ? t('memoryNoMatch') : t('memoryEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {items.map((item) =>
            editing === item.id ? (
              <div key={item.id} className="wx-agent-row" style={{ alignItems: 'flex-start' }}>
                <div className="wx-agent-row-main" style={{ gap: 6 }}>
                  <input
                    className="wx-agent-field"
                    value={editText}
                    onChange={(event) => setEditText(event.target.value)}
                  />
                  <input
                    className="wx-agent-field"
                    placeholder={t('memoryTagsPlaceholder')}
                    value={editTags}
                    onChange={(event) => setEditTags(event.target.value)}
                  />
                </div>
                <AgentButton label={t('save')} variant="primary" disabled={busy} onClick={() => saveEdit(item.id)} />
                <AgentButton label={t('cancel')} onClick={() => setEditing(null)} />
              </div>
            ) : (
              <div key={item.id} className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">
                    {item.text}
                    {item.untrusted && (
                      <span className="wx-agent-tag" style={{ marginLeft: 6 }}>{t('memoryUntrusted')}</span>
                    )}
                  </span>
                  <span className="wx-agent-row-meta">
                    {scopeLabel(t, item.scope)}
                    {item.tags.length > 0 ? ` · ${item.tags.join(', ')}` : ''}
                    {` · ${t('memoryWeight')} ${item.weight}`}
                    {` · ${t('memoryHitCount')} ${item.hitCount}`}
                    {item.source.length > 0 ? ` · ${t('memorySource')}: ${item.source}` : ''}
                  </span>
                </div>
                <IconButton label={t('memoryEdit')} disabled={busy} onClick={() => startEdit(item)}>
                  ✎
                </IconButton>
                <IconButton label={t('memoryDelete')} disabled={busy} onClick={() => removeMemory(item.id)} />
              </div>
            ),
          )}
        </div>
      )}

      <Hint text={`${t('memory')}: ${total}`} />

      {confirmReset && (
        <div className="wx-agent-prompt" onMouseDown={(event) => { if (event.target === event.currentTarget) setConfirmReset(false) }}>
          <div className="wx-agent-prompt-card" role="dialog" aria-modal="true">
            <h2 className="wx-agent-prompt-title">{t('memoryResetStats')}</h2>
            <p className="wx-agent-hint">{t('resetStatsConfirm')}</p>
            <div className="wx-agent-toolbar" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
              <AgentButton label={t('cancel')} onClick={() => setConfirmReset(false)} />
              <AgentButton label={t('confirm')} variant="danger" disabled={busy} onClick={resetStats} />
            </div>
          </div>
        </div>
      )}

      {prompt !== null && (
        <div className="wx-agent-prompt" onMouseDown={(event) => { if (event.target === event.currentTarget) setPrompt(null) }}>
          <div className="wx-agent-prompt-card" role="dialog" aria-modal="true">
            <div className="wx-agent-prompt-head">
              <h2 className="wx-agent-prompt-title">{t('memoryPrompt')}</h2>
              <IconButton label={t('close')} onClick={() => setPrompt(null)} />
            </div>
            {prompt.length === 0
              ? <p className="wx-agent-hint">{t('memoryPromptEmpty')}</p>
              : <pre className="wx-agent-prompt-body">{prompt}</pre>}
          </div>
        </div>
      )}
    </section>
  )
}
