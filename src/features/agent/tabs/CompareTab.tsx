/**
 * 智能体页 · 模型对比（P4-9 / L-10）。
 *
 * 从 `llm.models()` 下拉选择模型（也支持手输 `provider/model` 追加），并行对比，
 * 按 `costPerPoint`（cost / score）升序展示 tokens / cost / score / durationMs / ttftMs。
 */
import { useT } from '../../i18n-bridge'
import { AGENT_NS } from '../locales'
import React from 'react'
import type { AgentHost, ModelCompareRow } from '../host'
import { AgentButton, EmptyState, ErrorText, Hint, messageOf, type Translate } from './shared'

export function CompareTab(props: { host: AgentHost; t: Translate; sessionId: string | undefined }): React.ReactNode {
  const tUi = useT(AGENT_NS)
  const { host, t, sessionId } = props
  const [prompt, setPrompt] = React.useState('')
  const [catalog, setCatalog] = React.useState<Array<{ provider: string; model: string; label?: string }>>([])
  const [selected, setSelected] = React.useState<Array<{ provider: string; model: string }>>([])
  const [pick, setPick] = React.useState('')
  const [modelsText, setModelsText] = React.useState('')
  const [expect, setExpect] = React.useState('')
  const [judgeMode, setJudgeMode] = React.useState<'expect' | 'llm'>('expect')
  const [repeats, setRepeats] = React.useState('3')
  const [results, setResults] = React.useState<ModelCompareRow[]>([])
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    void host
      .llmModels()
      .then((list) => {
        if (cancelled) return
        setCatalog(list)
        if (list.length > 0) setSelected((prev) => (prev.length === 0 ? list.slice(0, 2).map((item) => ({ provider: item.provider, model: item.model })) : prev))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [host])

  const addPick = (value: string): void => {
    const slash = value.indexOf('/')
    if (slash <= 0) return
    const next = { provider: value.slice(0, slash), model: value.slice(slash + 1) }
    setSelected((prev) =>
      prev.some((m) => m.provider === next.provider && m.model === next.model) || prev.length >= 6 ? prev : [...prev, next],
    )
  }

  const run = async (): Promise<void> => {
    setError('')
    const manual = modelsText
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map((item) => {
        const slash = item.indexOf('/')
        return slash <= 0 ? { provider: '', model: item } : { provider: item.slice(0, slash), model: item.slice(slash + 1) }
      })
      .filter((item) => item.provider.length > 0 && item.model.length > 0)
    const merged: Array<{ provider: string; model: string }> = [...selected]
    for (const m of manual) {
      if (!merged.some((item) => item.provider === m.provider && item.model === m.model) && merged.length < 6) merged.push(m)
    }
    if (prompt.trim().length === 0) {
      setError(tUi('compareInvalidPrompt'))
      return
    }
    if (merged.length === 0) {
      setError(tUi('compareInvalidModels'))
      return
    }
    setBusy(true)
    try {
      const rep = Number(repeats)
      setResults(
        await host.modelCompareRun(prompt.trim(), merged.slice(0, 6), {
          ...(Number.isFinite(rep) && rep >= 1 ? { repeats: Math.min(10, Math.floor(rep)) } : {}),
          ...(expect.trim().length > 0 ? { expect: expect.trim() } : {}),
          judge: { mode: judgeMode },
        }),
      )
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  const sorted = [...results].sort((a, b) => (a.costPerPoint ?? Number.POSITIVE_INFINITY) - (b.costPerPoint ?? Number.POSITIVE_INFINITY))

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <Hint text={tUi('compareHint')} />
      </div>

      <div className="wx-agent-card">
        <textarea
          className="wx-agent-input"
          style={{ width: '100%', minHeight: 80, boxSizing: 'border-box' }}
          placeholder={tUi('enterTheQuestionToCompare')}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <div className="wx-agent-toolbar" style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select className="wx-agent-select" aria-label={tUi('compareAddModel')} value={pick} onChange={(e) => { setPick(e.target.value); addPick(e.target.value) }}>
            <option value="">{tUi('compareAddModel')}</option>
            {catalog.map((item) => (
              <option key={`${item.provider}/${item.model}`} value={`${item.provider}/${item.model}`}>
                {`${item.provider}/${item.label ?? item.model}`}
              </option>
            ))}
          </select>
          <AgentButton label={tUi('compareAddBtn')} disabled={pick.length === 0} onClick={() => { addPick(pick); setPick('') }} />
          {selected.map((m) => (
            <AgentButton
              key={`${m.provider}/${m.model}`}
              label={`${m.provider}/${m.model} ×`}
              onClick={() => setSelected((prev) => prev.filter((item) => !(item.provider === m.provider && item.model === m.model)))}
            />
          ))}
        </div>
        {selected.length === 0 && (
          <div className="wx-agent-row-meta" style={{ marginTop: 4 }}>{tUi('compareSelectedEmpty')}</div>
        )}
        <textarea
          className="wx-agent-input"
          style={{ width: '100%', minHeight: 44, marginTop: 8, boxSizing: 'border-box', fontFamily: 'var(--wx-code-font, monospace)' }}
          placeholder={'provider/model, provider2/model2'}
          value={modelsText}
          onChange={(event) => setModelsText(event.target.value)}
        />
        <div className="wx-agent-toolbar" style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input className="wx-agent-search" placeholder={tUi('compareExpectPlaceholder')} value={expect} onChange={(e) => setExpect(e.target.value)} />
          <select className="wx-agent-select" aria-label={tUi('compareJudgeMode')} value={judgeMode} onChange={(e) => setJudgeMode(e.target.value as 'expect' | 'llm')}>
            <option value="expect">{tUi('compareJudgeExpect')}</option>
            <option value="llm">{tUi('compareJudgeLlm')}</option>
          </select>
          <input
            className="wx-agent-search"
            style={{ width: 120 }}
            aria-label={tUi('compareRepeatsLabel')}
            title={tUi('compareRepeatsLabel')}
            value={repeats}
            onChange={(e) => setRepeats(e.target.value)}
          />
          <AgentButton label={tUi('startComparison')} variant="primary" disabled={busy} onClick={() => void run()} />
          {sessionId === undefined && <span className="wx-agent-row-meta">{tUi('runsWithoutASelectedSession')}</span>}
        </div>
      </div>

      <ErrorText text={error} />

      {sorted.length === 0 ? (
        <EmptyState text={tUi('compareEmpty')} />
      ) : (
        <div className="wx-agent-card" style={{ marginTop: 12, overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                <th style={{ textAlign: 'left' }}>{tUi('compareColModel')}</th>
                <th style={{ textAlign: 'right' }}>{tUi('compareColTokens')}</th>
                <th style={{ textAlign: 'right' }}>{tUi('compareColCost')}</th>
                <th style={{ textAlign: 'right' }}>{tUi('compareColScore')}</th>
                <th style={{ textAlign: 'right' }}>{tUi('compareColDuration')}</th>
                <th style={{ textAlign: 'right' }}>{tUi('compareColTtft')}</th>
                <th style={{ textAlign: 'left' }}>{tUi('compareColText')}</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((row) => (
                <tr key={`${row.provider}/${row.model}`}>
                  <td>{row.provider}/{row.model}{row.error !== undefined ? '（失败）' : ''}</td>
                  <td style={{ textAlign: 'right' }}>{row.tokens ?? row.usage?.totalTokens ?? '-'}</td>
                  <td style={{ textAlign: 'right' }}>
                    {row.cost !== undefined ? `$${row.cost.toFixed(5)}` : '-'}
                    {row.judgeCostUsd !== undefined && row.judgeCostUsd > 0 ? `（${tUi('compareJudgeCostNote')}）` : ''}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {row.scoreMean !== undefined ? row.scoreMean.toFixed(2) : '-'}
                    {row.scoreStd !== undefined ? ` ±${row.scoreStd.toFixed(2)}` : ''}
                  </td>
                  <td style={{ textAlign: 'right' }}>{row.durationMs}ms</td>
                  <td style={{ textAlign: 'right' }}>{row.ttftMs !== undefined ? `${row.ttftMs}ms` : '-'}</td>
                  <td style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={row.error ?? row.text}>
                    {row.error ?? row.text}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
