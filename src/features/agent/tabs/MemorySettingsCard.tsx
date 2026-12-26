/**
 * MemoryTab 顶部的「长期记忆开关」卡片：
 * - 跨会话记忆注入（`wexora-memory.injectEnabled`）
 * - 回合结束自动提炼记忆（`wexora-memory.autoExtractEnabled`）
 *
 * 通过 `settings.describe` / `settings.mutate` 读写，后端在 `memoryPrompt` 与
 * `memoryExtract` 回调中实时读取并落盘持久化（重启仍然生效）。
 */
import React from 'react'
import { callRpc } from '@/features/chat/rpc-bridge'
import { useT } from '@/features/i18n-bridge'
import { AGENT_NS } from '../locales'
import { AGENT_CSS, ErrorText } from './shared'

const SWITCH_CSS = `
.wx-mem-toggle-switch{position:relative;width:36px;height:20px;border-radius:999px;border:0;padding:0;cursor:pointer;
  background:var(--wx-bg-layer-2);transition:background .15s ease;flex:none}
.wx-mem-toggle-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;
  background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .15s ease}
.wx-mem-toggle-switch[data-on="true"]{background:#3b6ef6}
.wx-mem-toggle-switch[data-on="true"]::after{transform:translateX(16px)}
.wx-mem-toggle-switch:disabled{opacity:.55;cursor:default}
`

interface MemoryConfigState {
  injectEnabled: boolean
  autoExtractEnabled: boolean
  autoExtractMode: 'heuristic' | 'llm'
  revision?: number
}

export function MemorySettingsCard(): React.ReactNode {
  const t = useT(AGENT_NS)
  const [cfg, setCfg] = React.useState<MemoryConfigState>({ injectEnabled: true, autoExtractEnabled: true, autoExtractMode: 'heuristic' })
  const [loaded, setLoaded] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')

  const load = React.useCallback(async (): Promise<void> => {
    const res = (await callRpc('settings.describe', {})) as
      | { namespaces?: Array<{ ns?: string; value?: unknown; revision?: number }> }
      | undefined
    const entry = res?.namespaces?.find((item) => item.ns === 'wexora-memory')
    const value = (entry?.value ?? {}) as { injectEnabled?: unknown; autoExtractEnabled?: unknown; autoExtractMode?: unknown }
    setCfg({
      injectEnabled: value.injectEnabled !== false,
      autoExtractEnabled: value.autoExtractEnabled !== false,
      autoExtractMode: value.autoExtractMode === 'llm' ? 'llm' : 'heuristic',
      ...(entry?.revision === undefined ? {} : { revision: entry.revision }),
    })
    setLoaded(true)
  }, [])

  React.useEffect(() => {
    load().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
  }, [load])

  const updateField = async (key: 'injectEnabled' | 'autoExtractEnabled' | 'autoExtractMode', value: unknown): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await callRpc('settings.mutate', {
        ns: 'wexora-memory',
        ops: [{ op: 'set', path: [key], value }],
        ...(cfg.revision !== undefined ? { expectedRevision: cfg.revision } : {}),
      })
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="wx-agent-card" data-wexora-memory-settings="">
      <style>{AGENT_CSS}{SWITCH_CSS}</style>
      <div className="wx-agent-row">
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('memoryInjectToggle')}</span>
          <span className="wx-agent-row-meta">{t('memoryInjectHint')}</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-label={t('memoryInjectToggle')}
          aria-checked={cfg.injectEnabled}
          data-on={cfg.injectEnabled ? 'true' : 'false'}
          data-mem-toggle="injectEnabled"
          className="wx-mem-toggle-switch"
          disabled={busy || !loaded}
          onClick={() => void updateField('injectEnabled', !cfg.injectEnabled)}
        />
      </div>
      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('memoryAutoExtractToggle')}</span>
          <span className="wx-agent-row-meta">{t('memoryAutoExtractHint')}</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-label={t('memoryAutoExtractToggle')}
          aria-checked={cfg.autoExtractEnabled}
          data-on={cfg.autoExtractEnabled ? 'true' : 'false'}
          data-mem-toggle="autoExtractEnabled"
          className="wx-mem-toggle-switch"
          disabled={busy || !loaded}
          onClick={() => void updateField('autoExtractEnabled', !cfg.autoExtractEnabled)}
        />
      </div>
      <div className="wx-agent-row" style={{ marginTop: 8, opacity: cfg.autoExtractEnabled ? 1 : 0.55 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('memoryExtractModeLabel')}</span>
          <span className="wx-agent-row-meta">{t('memoryExtractModeHint')}</span>
        </div>
        <select
          className="wx-agent-select"
          style={{ width: 'auto', minWidth: 210 }}
          value={cfg.autoExtractMode}
          disabled={busy || !loaded || !cfg.autoExtractEnabled}
          data-mem-mode-select=""
          aria-label={t('memoryExtractModeLabel')}
          onChange={(e) => void updateField('autoExtractMode', e.target.value)}
        >
          <option value="heuristic">{t('memoryExtractModeHeuristic')}</option>
          <option value="llm">{t('memoryExtractModeLlm')}</option>
        </select>
      </div>
      <ErrorText text={error} />
    </div>
  )
}
