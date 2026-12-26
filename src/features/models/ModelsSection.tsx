/**
 * 模型设置页（Models section）。
 *
 * 视觉与交互镜像 `@deepseek-ai/dsh-client-ui-settings-models`：
 * 提供方行 + 一次展开一张编辑卡片，API 密钥只经 `credentials.set` 写入，
 * 模型列表就地编辑，「获取可用模型」同时承担连通性测试，模型行可设为默认。
 * 组件不持有 Cordis 服务：数据与写入面由 slot 的 inject 提供。
 */

import React, { useEffect, useState } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ModelsSettingsState, ModelsSettingsStore, ProviderRow } from './store'
import type { SettingsSchemaOperations } from './schema-operations'
import type { ModelsKey } from './locales'
import { ProviderEditor } from './ProviderEditor'

export type ModelsTranslate = (key: ModelsKey, params?: Record<string, unknown>) => string

/** slot `inject` 提供的依赖。 */
export interface ModelsSectionInjected {
  controller: ModelsSettingsStore
  hooks: { snapshot: SnapshotStore<ModelsSettingsState> }
  api: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>
  schema: SettingsSchemaOperations
  t: ModelsTranslate
}

/** 组件 props：slot outlet 把 inject 面摊平后交付。 */
export interface ModelsSectionProps {
  controller?: ModelsSettingsStore
  useSnapshot?: <S>(sel: (s: ModelsSettingsState) => S, eq?: (a: S, b: S) => boolean) => S
  api?: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>
  schema?: SettingsSchemaOperations
  t?: ModelsTranslate
  close?: () => void
}

// ── 视觉（--wx-* 语义 token，桥接框架；与框架编译出的 CSS 同量级） ──────────

const wrap: React.CSSProperties = {
  maxWidth: 720,
  color: 'var(--wx-label-primary)',
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
}

const title: React.CSSProperties = {
  color: 'var(--wx-label-primary)',
  margin: 0,
  fontSize: 16,
  fontWeight: 500,
  lineHeight: '24px',
}

const intro: React.CSSProperties = {
  color: 'var(--wx-label-tertiary)',
  margin: 0,
  fontSize: 14,
  lineHeight: '22px',
}

const rowCard: React.CSSProperties = {
  border: '1px solid var(--wx-border-l2)',
  borderRadius: 12,
  padding: '12px 14px',
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
}

const rowHead: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 10 }

const rowName: React.CSSProperties = {
  color: 'var(--wx-label-primary)',
  fontSize: 14,
  fontWeight: 500,
  lineHeight: '22px',
}

const rowTag: React.CSSProperties = {
  border: '1px solid var(--wx-border-l3)',
  color: 'var(--wx-label-secondary)',
  borderRadius: 4,
  padding: '1px 6px',
  fontSize: 11,
  lineHeight: '16px',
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

function template(t: ModelsTranslate, key: ModelsKey, params?: Record<string, unknown>): string {
  return t(key, params)
}

// ── 章节 ──────────────────────────────────────────────────────────────────

export function ModelsSection(props: ModelsSectionProps): React.ReactNode {
  const { controller, useSnapshot, api, schema, t } = props
  if (controller === undefined || useSnapshot === undefined || api === undefined || schema === undefined || t === undefined) {
    return null
  }
  return <Loaded controller={controller} useSnapshot={useSnapshot} api={api} schema={schema} t={t} />
}

function Loaded(props: {
  controller: ModelsSettingsStore
  useSnapshot: <S>(sel: (s: ModelsSettingsState) => S, eq?: (a: S, b: S) => boolean) => S
  api: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>
  schema: SettingsSchemaOperations
  t: ModelsTranslate
}): React.ReactNode {
  const { controller, useSnapshot, api, schema, t } = props
  const state = useSnapshot((s) => s)
  const [editing, setEditing] = useState<string | undefined>(undefined)
  const [saved, setSaved] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (state.status === 'idle') void controller.load()
  }, [controller, state.status])

  const announce = (message: string): void => {
    setSaved(message)
    void controller.load()
  }

  if (state.status === 'error') {
    return (
      <div style={wrap}>
        <h2 style={title}>{t('title')}</h2>
        <p style={errorText}>{template(t, 'error', { message: state.error ?? '' })}</p>
      </div>
    )
  }

  if (state.status === 'idle' || state.status === 'loading') {
    return (
      <div style={wrap}>
        <h2 style={title}>{t('title')}</h2>
        <p style={intro}>{t('loading')}</p>
      </div>
    )
  }

  if (state.rows.length === 0) {
    return (
      <div style={wrap}>
        <h2 style={title}>{t('title')}</h2>
        <p style={intro}>{t('noProviders')}</p>
      </div>
    )
  }

  return (
    <div style={wrap}>
      <h2 style={title}>{t('title')}</h2>
      <p style={intro}>{t('intro')}</p>
      {state.credentialError !== null && (
        <p style={errorText}>{template(t, 'credentialError', { message: state.credentialError })}</p>
      )}
      {saved !== undefined && <p style={{ ...hint, color: 'var(--wx-success)' }}>{saved}</p>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {state.rows.map((row) => (
          <ProviderRowCard
            key={row.entry.provider}
            row={row}
            state={state}
            api={api}
            schema={schema}
            t={t}
            editing={editing === row.entry.provider}
            onEdit={() => setEditing(editing === row.entry.provider ? undefined : row.entry.provider)}
            onSaved={announce}
          />
        ))}
      </div>
    </div>
  )
}

// ── 提供方行 ──────────────────────────────────────────────────────────────

function ProviderRowCard(props: {
  row: ProviderRow
  state: ModelsSettingsState
  api: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>
  schema: SettingsSchemaOperations
  t: ModelsTranslate
  editing: boolean
  onEdit: () => void
  onSaved: (message: string) => void
}): React.ReactNode {
  const { row, state, api, schema, t, editing, onEdit, onSaved } = props
  const credential = row.credential
  const dot =
    credential === undefined ? undefined : credential.configured ? 'done' : row.apiKeyEnv !== undefined ? 'error' : undefined
  // L-13：接入 llm.health 探针，provider 行展示最近可用性与延迟 chip。
  const [healthChip, setHealthChip] = useState<{ ok: boolean; label: string; title?: string } | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    const llmApi = api.llm as unknown as { health?: (payload?: unknown) => Promise<unknown> } | undefined
    if (typeof llmApi?.health !== 'function') return undefined
    void llmApi.health({}).then((raw) => {
      if (cancelled) return
      const res = raw as { result?: { value?: { providers?: Array<{ id: string; ok: boolean; latencyMs: number; error?: string }> }; providers?: Array<{ id: string; ok: boolean; latencyMs: number; error?: string }> } } & { providers?: Array<{ id: string; ok: boolean; latencyMs: number; error?: string }> }
      const list = res?.result?.value?.providers ?? res?.result?.providers ?? res?.providers ?? []
      const found = list.find((item) => item.id === row.entry.provider)
      if (found !== undefined) {
        setHealthChip(
          found.ok
            ? { ok: true, label: `${found.latencyMs}ms` }
            : { ok: false, label: '不可用', ...(found.error !== undefined ? { title: found.error } : {}) },
        )
      }
    }).catch(() => {
      /* 探针失败不阻断模型页正常使用 */
    })
    return () => { cancelled = true }
  }, [api.llm, row.entry.provider])

  return (
    <div style={rowCard}>
      <div style={rowHead}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {dot !== undefined && <Primitives.StateDot state={dot} size={8} />}
          <span style={rowName}>{row.entry.displayName}</span>
          <span style={rowTag}>{row.entry.provider}</span>
          {!row.entry.active && <span style={rowTag}>{row.entry.declared === true ? 'custom' : 'dormant'}</span>}
          {healthChip !== undefined && (
            <span
              data-health={healthChip.ok ? 'ok' : 'error'}
              title={healthChip.title}
              style={{ ...rowTag, color: healthChip.ok ? 'var(--wx-success)' : 'var(--wx-danger, #d33)' }}
            >
              {healthChip.label}
            </span>
          )}
        </span>
        <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 4 }}>
          <Primitives.Button variant="outline" size="sm" onClick={onEdit}>
            {t('edit')}
          </Primitives.Button>
        </span>
      </div>
      {editing && (
        <ProviderEditor
          row={row}
          state={state}
          api={api}
          schema={schema}
          t={t}
          onClose={() => onEdit()}
          onSaved={onSaved}
        />
      )}
    </div>
  )
}
