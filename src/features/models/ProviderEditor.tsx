/**
 * 单个提供方的编辑卡片。
 *
 * 字段与 settings-models 编辑器同族：主字段是 API 密钥（只经
 * `credentials.set` 写入，profile 无引用时派生 `<ROUTE>_API_KEY` 并记为
 * `apiKeyEnv`），折叠区承载 `baseURL` 与模型目录；「获取可用模型」按表单当前
 * 显示的端点询问 `llm.discoverModels`（同时是连通性测试），模型行可设为默认。
 */

import React, { useMemo, useState } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { DiscoveredModelView, IApiClient, SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { deriveKeyRef, messageOf, type ModelsSettingsState, type ProviderRow } from './store'
import type { SettingsSchemaOperations } from './schema-operations'
import type { ModelsKey } from './locales'

type ModelsTranslate = (key: ModelsKey, params?: Record<string, unknown>) => string

const LEGAL_API_KEY = /^[\x21-\x7E]+$/
const ENV_LINE = /^[A-Z][A-Z0-9_]*=[^=]/

function isQuoted(value: string): boolean {
  const first = value[0]
  if (first !== '"' && first !== "'" && first !== '`') return false
  return value.length > 1 && value.endsWith(first)
}

/** 密钥字段判定（框架的 normalizeApiKey 的浏览器孪生体）。 */
function apiKeyFailure(draft: string): 'keyBlank' | 'keyIllegalCharacters' | undefined {
  if (draft.length === 0) return undefined
  const value = draft.trim()
  if (value.length === 0) return 'keyBlank'
  if (ENV_LINE.test(value) || isQuoted(value)) return 'keyIllegalCharacters'
  if (!LEGAL_API_KEY.test(value)) return 'keyIllegalCharacters'
  return undefined
}

function formatCapacity(value: number): string {
  if (value % 1_000_000 === 0) return `${value / 1_000_000}M`
  if (value % 1_000 === 0) return `${value / 1_000}K`
  return String(value)
}

/** 容量解析：允许 `256K` / `1M`（1M = 1000K），返回纯数值或 undefined。 */
function parseCapacity(text: string): number | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  const match = /^(\d+(?:\.\d+)?)([KM]?)$/i.exec(trimmed)
  if (match === null) return undefined
  const base = Number(match[1])
  if (!Number.isFinite(base) || base <= 0) return undefined
  const suffix = match[2].toUpperCase()
  const value = suffix === 'M' ? base * 1_000_000 : suffix === 'K' ? base * 1_000 : base
  return Number.isInteger(value) ? value : undefined
}

function capacityText(value: number | undefined): string {
  return value === undefined ? '' : formatCapacity(value)
}

function template(t: ModelsTranslate, key: ModelsKey, params?: Record<string, unknown>): string {
  return t(key, params)
}

interface ModelDraft {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

function modelsOf(profile: Record<string, unknown> | undefined): ModelDraft[] {
  const list = profile?.models
  if (!Array.isArray(list)) return []
  return list.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string') return []
    const draft: ModelDraft = { id: record.id }
    if (typeof record.name === 'string') draft.name = record.name
    if (typeof record.contextWindow === 'number') draft.contextWindow = record.contextWindow
    if (typeof record.maxTokens === 'number') draft.maxTokens = record.maxTokens
    return [draft]
  })
}

function stringField(source: Record<string, unknown> | undefined, key: string): string {
  const value = source?.[key]
  return typeof value === 'string' ? value : ''
}

function profileAt(
  namespace: SettingsNamespaceView | undefined,
  path: readonly string[],
  schema: SettingsSchemaOperations,
): Record<string, unknown> | undefined {
  if (namespace === undefined) return undefined
  const value = schema.getPath(namespace.value, path)
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
}

function sameModels(a: ModelDraft[], b: ModelDraft[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

const editor: React.CSSProperties = {
  background: 'var(--wx-bg-module-platform)',
  borderRadius: 12,
  padding: '14px 16px',
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
}

const field: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 }

const fieldLabel: React.CSSProperties = {
  color: 'var(--wx-label-secondary)',
  fontSize: 12,
  fontWeight: 500,
  lineHeight: '18px',
}

const hint: React.CSSProperties = {
  color: 'var(--wx-label-tertiary)',
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
}

const errorText: React.CSSProperties = {
  color: 'var(--wx-error)',
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
}

const actions: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'flex-end',
  gap: 8,
  flexWrap: 'wrap',
}

const modelRow: React.CSSProperties = {
  border: '1px solid var(--wx-border-l2)',
  borderRadius: 8,
  padding: 6,
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
}

export function ProviderEditor(props: {
  row: ProviderRow
  state: ModelsSettingsState
  api: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>
  schema: SettingsSchemaOperations
  t: ModelsTranslate
  onClose: () => void
  onSaved: (message: string) => void
}): React.ReactNode {
  const { row, state, api, schema, t, onClose, onSaved } = props
  const namespace = state.namespaces.get(row.entry.settingsNs)
  const path = row.entry.settingsPath
  const profile = profileAt(namespace, path, schema)

  const [apiKey, setApiKey] = useState('')
  const [baseURL, setBaseURL] = useState(stringField(profile, 'baseURL'))
  const [models, setModels] = useState<ModelDraft[]>(() => modelsOf(profile))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [announce, setAnnounce] = useState<string | undefined>(undefined)
  const [candidates, setCandidates] = useState<DiscoveredModelView[] | undefined>(undefined)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())

  const defaultSelection = useMemo(() => {
    const value = state.namespaces.get('agent-default-model')?.value
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
    return { provider: record.provider, model: record.model }
  }, [state.namespaces])

  const modelsChanged = !sameModels(models, modelsOf(profile))
  const baseURLChanged = baseURL !== stringField(profile, 'baseURL')

  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      await work()
    } catch (error) {
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  const apply = (): Promise<void> =>
    run(async () => {
      const key = apiKey.trim()
      const keyProblem = apiKeyFailure(apiKey)
      if (keyProblem !== undefined) {
        setFailure(t(keyProblem))
        return
      }
      if (key.length > 0) {
        const ref = row.apiKeyEnv ?? deriveKeyRef(row.entry.provider)
        if (row.apiKeyEnv === undefined) {
          // 先落 profile 的引用，再写凭据：凭据阶段失败时重试只重复该阶段。
          const response = await api.settings.mutate({
            ns: row.entry.settingsNs,
            ops: [{ op: 'set', path: [...path, 'apiKeyEnv'], value: ref }],
            expectedRevision: namespace?.revision,
          })
          if (!response.result.ok) throw new Error(response.result.error.message)
        }
        const stored = await api.credentials.set({ ref, value: key })
        if (!stored.result.ok) throw new Error(stored.result.error.message)
        setApiKey('')
      }
      if (baseURLChanged) {
        const response = await api.settings.mutate({
          ns: row.entry.settingsNs,
          ops: [
            baseURL.length === 0
              ? { op: 'unset', path: [...path, 'baseURL'] }
              : { op: 'set', path: [...path, 'baseURL'], value: baseURL },
          ],
          expectedRevision: namespace?.revision,
        })
        if (!response.result.ok) throw new Error(response.result.error.message)
      }
      if (modelsChanged) {
        const response = await api.settings.mutate({
          ns: row.entry.settingsNs,
          ops: [
            {
              op: 'set',
              path: [...path, 'models'],
              value: models.map((model) => {
                const next: Record<string, unknown> = { id: model.id }
                if (model.name !== undefined && model.name.length > 0) next.name = model.name
                if (model.contextWindow !== undefined) next.contextWindow = model.contextWindow
                if (model.maxTokens !== undefined) next.maxTokens = model.maxTokens
                return next
              }),
            },
          ],
          expectedRevision: namespace?.revision,
        })
        if (!response.result.ok) throw new Error(response.result.error.message)
      }
      const message = t('saved')
      setAnnounce(message)
      onSaved(message)
    })

  const discover = (): Promise<void> =>
    run(async () => {
      const response = await api.llm.discoverModels({
        settingsNs: row.entry.settingsNs,
        provider: row.entry.provider,
        ...(baseURL.length > 0 ? { baseURL } : {}),
        ...(stringField(profile, 'api').length > 0 ? { api: stringField(profile, 'api') } : {}),
        ...(apiKey.length > 0 ? { apiKey } : {}),
      })
      if (!response.result.ok) {
        setFailure(template(t, 'discoverFailed', { message: response.result.error.message }))
        return
      }
      const found = response.result.value.models as DiscoveredModelView[]
      if (found.length === 0) {
        setFailure(t('discoverEmpty'))
        return
      }
      setCandidates(found)
      const known = new Set(models.map((model: ModelDraft) => model.id))
      setPicked(new Set(found.filter((model: DiscoveredModelView) => !known.has(model.id)).map((model: DiscoveredModelView) => model.id)))
    })

  const adoptPicked = (): void => {
    if (candidates === undefined) return
    const byId = new Map(models.map((model) => [model.id, model]))
    for (const candidate of candidates) {
      if (!picked.has(candidate.id)) continue
      byId.set(candidate.id, {
        id: candidate.id,
        ...(candidate.name === undefined ? {} : { name: candidate.name }),
        ...(candidate.contextWindow === undefined ? {} : { contextWindow: candidate.contextWindow }),
        ...(candidate.maxTokens === undefined ? {} : { maxTokens: candidate.maxTokens }),
      })
    }
    setModels([...byId.values()])
    setCandidates(undefined)
    setPicked(new Set())
  }

  const setDefault = (model: ModelDraft): Promise<void> =>
    run(async () => {
      const response = await api.settings.mutate({
        ns: 'agent-default-model',
        ops: [
          { op: 'set', path: ['provider'], value: row.entry.provider },
          { op: 'set', path: ['model'], value: model.id },
        ],
        expectedRevision: state.namespaces.get('agent-default-model')?.revision,
      })
      if (!response.result.ok) {
        setFailure(template(t, 'defaultFailed', { message: response.result.error.message }))
        return
      }
      const message = template(t, 'defaultSet', { provider: row.entry.displayName, model: model.id })
      setAnnounce(message)
      onSaved(message)
    })

  const patchModel = (index: number, next: Partial<ModelDraft>): void => {
    setModels((current) => current.map((model, at) => (at === index ? { ...model, ...next } : model)))
  }

  const removeModel = (index: number): void => {
    setModels((current) => current.filter((_, at) => at !== index))
  }

  const activeCandidates = candidates ?? []

  return (
    <div style={editor}>
      <div style={field}>
        <span style={fieldLabel}>{t('apikey')}</span>
        <Primitives.Input
          type="password"
          value={apiKey}
          placeholder={row.apiKeyEnv ?? deriveKeyRef(row.entry.provider)}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => setApiKey(event.target.value)}
        />
        <span style={hint}>{t('apikeyHint')}</span>
      </div>

      <div style={field}>
        <span style={fieldLabel}>{t('baseUrl')}</span>
        <Primitives.Input value={baseURL} onChange={(event: React.ChangeEvent<HTMLInputElement>) => setBaseURL(event.target.value)} />
        <span style={hint}>{t('baseUrlHint')}</span>
      </div>

      <div style={field}>
        <span style={fieldLabel}>{t('models')}</span>
        <span style={hint}>{t('modelsHint')}</span>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {models.map((model, index) => (
            <div key={`${model.id}-${index}`} style={modelRow}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Primitives.Input
                  value={model.id}
                  aria-label={t('modelId')}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => patchModel(index, { id: event.target.value })}
                />
                <Primitives.Input
                  value={model.name ?? ''}
                  aria-label={t('modelName')}
                  placeholder={t('modelName')}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => patchModel(index, { name: event.target.value })}
                />
                <Primitives.Button variant="outline" size="sm" onClick={() => void setDefault(model)} disabled={busy}>
                  {defaultSelection !== undefined &&
                  defaultSelection.provider === row.entry.provider &&
                  defaultSelection.model === model.id
                    ? t('default')
                    : t('setDefault')}
                </Primitives.Button>
                <Primitives.Button variant="ghost" size="sm" icon={<Primitives.IconTrashOutline16 size={14} />} onClick={() => removeModel(index)}>
                  {t('remove')}
                </Primitives.Button>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <Primitives.Input
                  value={capacityText(model.contextWindow)}
                  aria-label={t('contextWindow')}
                  placeholder={t('contextWindow')}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => patchModel(index, { contextWindow: parseCapacity(event.target.value) })}
                />
                <Primitives.Input
                  value={capacityText(model.maxTokens)}
                  aria-label={t('maxTokens')}
                  placeholder={t('maxTokens')}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => patchModel(index, { maxTokens: parseCapacity(event.target.value) })}
                />
              </div>
            </div>
          ))}
          <div>
            <Primitives.Button
              variant="outline"
              size="sm"
              icon={<Primitives.IconPlusOutline16 size={14} />}
              onClick={() => setModels((current) => [...current, { id: '' }])}
            >
              {t('addModel')}
            </Primitives.Button>
          </div>
        </div>
      </div>

      {failure !== undefined && <p style={errorText}>{failure}</p>}
      {announce !== undefined && <p style={{ ...hint, color: 'var(--wx-success)' }}>{announce}</p>}

      <div style={actions}>
        <Primitives.Button variant="ghost" size="sm" onClick={() => void discover()} disabled={busy}>
          {busy ? t('testing') : t('discover')}
        </Primitives.Button>
        <Primitives.Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
          {t('cancel')}
        </Primitives.Button>
        <Primitives.Button variant="primary" size="sm" onClick={() => void apply()} disabled={busy}>
          {busy ? t('saving') : t('apply')}
        </Primitives.Button>
      </div>

      <Primitives.Modal
        open={candidates !== undefined}
        onClose={() => setCandidates(undefined)}
        title={t('discover')}
        closeLabel={t('close')}
        footer={
          <div style={actions}>
            <Primitives.Button variant="ghost" size="sm" onClick={() => setPicked(new Set())}>
              {t('deselectAll')}
            </Primitives.Button>
            <Primitives.Button
              variant="ghost"
              size="sm"
              onClick={() => setPicked(new Set(activeCandidates.map((model) => model.id)))}
            >
              {t('selectAll')}
            </Primitives.Button>
            <Primitives.Button variant="primary" size="sm" onClick={adoptPicked} disabled={picked.size === 0}>
              {t('addSelected')}
            </Primitives.Button>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 320, overflowY: 'auto' }}>
          {activeCandidates.map((model) => (
            <label
              key={model.id}
              style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                checked={picked.has(model.id)}
                onChange={() => {
                  setPicked((current) => {
                    const next = new Set(current)
                    if (!next.delete(model.id)) next.add(model.id)
                    return next
                  })
                }}
              />
              <span style={{ fontFamily: 'var(--wx-font-mono)', fontSize: 13 }}>{model.id}</span>
              {model.name !== undefined && <span style={hint}>{model.name}</span>}
            </label>
          ))}
        </div>
      </Primitives.Modal>
    </div>
  )
}
