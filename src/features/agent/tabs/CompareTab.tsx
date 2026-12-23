/**
 * 智能体页 · 模型对比（P4-9）。
 *
 * 同一个 prompt 让 2–6 个模型并行回答，并排展示文本 / 耗时 / token。
 * 后端 `modelCompare.run` 早就有，之前没有入口。
 *
 * 模型用 `provider/model` 文本输入（例如 `deepseek/deepseek-chat`），
 * 不引额外的模型目录 RPC——用户从设置页复制过来即可。
 */
import React from 'react'
import type { AgentHost } from '../host'
import { AgentButton, EmptyState, ErrorText, Hint, StatusChip, messageOf, type Translate } from './shared'

interface CompareResult {
  provider: string
  model: string
  text: string
  durationMs: number
  error?: string
}

export function CompareTab(props: { host: AgentHost; t: Translate; sessionId: string | undefined }): React.ReactNode {
  const { host, t, sessionId } = props
  const [prompt, setPrompt] = React.useState('')
  const [modelsText, setModelsText] = React.useState('')
  const [results, setResults] = React.useState<CompareResult[]>([])
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const run = async (): Promise<void> => {
    setError('')
    const models = modelsText
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map((item) => {
        const slash = item.indexOf('/')
        return slash <= 0
          ? { provider: '', model: item }
          : { provider: item.slice(0, slash), model: item.slice(slash + 1) }
      })
      .filter((item) => item.provider.length > 0 && item.model.length > 0)
    if (prompt.trim().length === 0) {
      setError('请先输入要对比的问题')
      return
    }
    if (models.length === 0) {
      setError('请至少填写一个模型（格式 provider/model）')
      return
    }
    setBusy(true)
    try {
      setResults(await host.modelCompareRun(prompt.trim(), models.slice(0, 6)))
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <Hint text="同一个问题让多个模型回答，并排比较质量、耗时与 token。模型格式 provider/model，每行一个。" />
      </div>

      <div className="wx-agent-card">
        <textarea
          className="wx-agent-input"
          style={{ width: '100%', minHeight: 80, boxSizing: 'border-box' }}
          placeholder="输入要对比的问题…"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <textarea
          className="wx-agent-input"
          style={{ width: '100%', minHeight: 60, marginTop: 8, boxSizing: 'border-box', fontFamily: 'var(--wx-code-font, monospace)' }}
          placeholder={'deepseek/deepseek-chat\nopenai/gpt-4.1\nanthropic/claude-sonnet-4-5'}
          value={modelsText}
          onChange={(event) => setModelsText(event.target.value)}
        />
        <div className="wx-agent-row" style={{ marginTop: 8 }}>
          <div className="wx-agent-row-main">
            <AgentButton label="开始对比" variant="primary" disabled={busy} onClick={() => void run()} />
            {sessionId === undefined && <span className="wx-agent-row-meta">（未选择会话时也能跑，但不会记录到会话）</span>}
          </div>
        </div>
      </div>

      <ErrorText text={error} />

      {results.length === 0 ? (
        <EmptyState text="还没有对比结果" />
      ) : (
        <div style={{ display: 'flex', gap: 12, marginTop: 12, overflowX: 'auto', alignItems: 'flex-start' }}>
          {results.map((result) => (
            <div
              key={`${result.provider}/${result.model}`}
              className="wx-agent-card"
              style={{ flex: '1 0 260px', minWidth: 260, maxWidth: 420 }}
            >
              <div className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">
                    {result.provider}/{result.model}
                  </span>
                  <span className="wx-agent-row-meta">{result.durationMs}ms</span>
                </div>
                <StatusChip color={result.error === undefined ? 'ok' : 'warn'} label={result.error === undefined ? '完成' : '失败'} />
              </div>
              <pre
                style={{
                  margin: '8px 0 0',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontSize: 12,
                  lineHeight: 1.6,
                  maxHeight: 320,
                  overflow: 'auto',
                }}
              >
                {result.error ?? result.text}
              </pre>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}