/**
 * 「MCP 与技能」页的 AI 搜索条与结果面板。
 *
 * 交互：
 *   - 输入自然语言后回车 → 后端 `mcpSkills.search`（从魔搭 / Hugging Face 市场检索 + 可选模型重排）；
 *   - 结果面板显示推荐结论、命中原因、相关搜索，下面接可直接连接 / 安装的市场卡片；
 *   - 没有配置模型时自动回退市场语义匹配，面板如实标注，不假装是模型输出；
 *   - `/` 聚焦，Esc 退出搜索，最近搜索落 localStorage。
 *
 * 视觉对齐「智能体」页：34px 输入框、下划线页签、12px 卡片圆角、
 * 12.5/19 说明文字；搜索建议是浮层，不占列表高度。
 */

import React from 'react'
import type { McpSkillsKey } from './locales'
import type {
  McpSkillsSearchResult,
  McpSkillsSearchScope,
} from './host'

type Translate = (key: McpSkillsKey, params?: Record<string, string>) => string

const CSS = `
.wx-ai-wrap{position:relative;display:flex;flex-direction:column;min-width:0;flex:1 1 420px;max-width:760px}
.wx-ai-box{display:flex;align-items:center;gap:8px;height:34px;padding:0 6px 0 10px;
  border:1px solid var(--wx-border-l2);border-radius:10px;background:var(--wx-bg-layer-1);
  transition:border-color var(--wx-duration-fast) var(--wx-ease-in-out),
  box-shadow var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-ai-box[data-focus="true"]{border-color:var(--wx-state-business-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--wx-state-business-primary) 10%,transparent)}
.wx-ai-box[data-loading="true"]{border-color:color-mix(in srgb,var(--wx-state-business-primary) 45%,var(--wx-border-l2))}
.wx-ai-spark{display:inline-flex;flex:none;align-items:center;justify-content:center;width:20px;height:20px;
  color:var(--wx-state-business-primary)}
.wx-ai-box[data-loading="true"] .wx-ai-spark{animation:wx-ai-breathe 1.4s var(--wx-ease-in-out) infinite}
.wx-ai-input{flex:1;min-width:0;height:30px;border:0;background:transparent;color:var(--wx-label-primary);
  font:inherit;font-size:13px;line-height:20px;outline:none}
.wx-ai-input::placeholder{color:var(--wx-label-tertiary)}
.wx-ai-scope{flex:none;height:24px;padding:0 4px;border:1px solid transparent;border-radius:6px;
  background:transparent;color:var(--wx-label-secondary);font:inherit;font-size:11.5px;line-height:20px;
  outline:none;cursor:pointer;max-width:110px}
.wx-ai-scope:hover{background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary)}
.wx-ai-scope:focus{border-color:var(--wx-state-business-primary);background:var(--wx-bg-layer-1)}
.wx-ai-kbd{display:inline-flex;flex:none;align-items:center;justify-content:center;min-width:20px;height:20px;
  padding:0 5px;border:1px solid var(--wx-border-l2);border-bottom-width:2px;border-radius:5px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-caption);font-family:var(--wx-font-mono);
  font-size:10.5px;line-height:1}
.wx-ai-clear{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;
  border:0;border-radius:6px;background:0 0;color:var(--wx-label-tertiary);cursor:pointer}
.wx-ai-clear:hover{background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary)}
.wx-ai-submit{display:inline-flex;flex:none;align-items:center;justify-content:center;gap:5px;height:26px;
  padding:0 11px;border:1px solid var(--wx-button-primary-fill);border-radius:7px;
  background:var(--wx-button-primary-fill);color:var(--wx-label-primary-foreground);font:inherit;
  font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;
  transition:filter var(--wx-duration-fast) var(--wx-ease-in-out),opacity var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-ai-submit:hover:not(:disabled){filter:brightness(1.08)}
.wx-ai-submit:disabled{opacity:.45;cursor:default}
.wx-ai-submit:focus-visible{outline:2px solid var(--wx-state-business-primary);outline-offset:2px}
.wx-ai-suggests{position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:30;display:flex;flex-direction:column;
  gap:7px;padding:9px 10px;border:1px solid var(--wx-border-l2);border-radius:10px;
  background:var(--wx-bg-layer-3);box-shadow:var(--wx-shadow-lv2,0 4px 12px 0 rgba(0,0,0,.08))}
.wx-ai-suggest-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.wx-ai-suggest-label{flex:none;font-size:11px;line-height:18px;color:var(--wx-label-caption)}
.wx-ai-suggest{max-width:100%;height:24px;padding:0 9px;border:1px solid var(--wx-border-l1);border-radius:999px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-secondary);font:inherit;font-size:11.5px;line-height:22px;
  cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  transition:border-color var(--wx-duration-fast) var(--wx-ease-in-out),color var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-ai-suggest:hover{color:var(--wx-label-primary);border-color:var(--wx-border-l3)}
.wx-ai-suggest[data-kind="example"]{border-color:color-mix(in srgb,var(--wx-state-business-primary) 20%,transparent);
  color:var(--wx-state-business-primary);background:color-mix(in srgb,var(--wx-state-business-primary) 5%,transparent)}
.wx-ai-clear-recent{height:22px;padding:0 6px;border:0;border-radius:6px;background:0 0;color:var(--wx-label-caption);
  font:inherit;font-size:11px;line-height:20px;cursor:pointer}
.wx-ai-clear-recent:hover{color:var(--wx-error);background:color-mix(in srgb,var(--wx-error) 8%,transparent)}
.wx-ai-panel{display:flex;flex-direction:column;gap:8px;padding:10px 12px;flex:1;min-height:0;
  overflow:auto;scrollbar-gutter:stable;overflow-x:hidden;border:1px solid var(--wx-border-l2);
  border-radius:12px;background:var(--wx-bg-layer-1)}
.wx-ai-panel-head{display:flex;align-items:flex-start;gap:8px;min-width:0}
.wx-ai-panel-mark{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;
  border-radius:7px;color:var(--wx-state-business-primary);
  background:color-mix(in srgb,var(--wx-state-business-primary) 9%,transparent)}
.wx-ai-panel-body{min-width:0;flex:1;display:flex;flex-direction:column;gap:4px}
.wx-ai-panel-line{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.wx-ai-panel-line h2{margin:0;font-size:13.5px;line-height:20px;font-weight:600;color:var(--wx-label-primary)}
.wx-ai-panel-close{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;
  border:0;border-radius:6px;background:0 0;color:var(--wx-label-tertiary);cursor:pointer}
.wx-ai-panel-close:hover{background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary)}
.wx-ai-badge{display:inline-flex;align-items:center;gap:4px;height:18px;padding:0 6px;border-radius:999px;
  font-size:10.5px;line-height:17px;white-space:nowrap}
.wx-ai-badge[data-mode="ai"]{color:var(--wx-success);background:color-mix(in srgb,var(--wx-success) 10%,transparent)}
.wx-ai-badge[data-mode="local"]{color:var(--wx-label-secondary);background:var(--wx-interactive-hover-solid)}
.wx-ai-panel-stat{font-size:11px;line-height:17px;color:var(--wx-label-caption);font-variant-numeric:tabular-nums}
.wx-ai-summary{margin:0;font-size:12.5px;line-height:19px;color:var(--wx-label-secondary);overflow-wrap:anywhere}
.wx-ai-concepts{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.wx-ai-concept{display:inline-flex;align-items:center;gap:3px;height:19px;padding:0 6px;border-radius:5px;
  background:color-mix(in srgb,var(--wx-warn) 10%,transparent);color:var(--wx-warn);font-size:10.5px;line-height:18px}
.wx-ai-note{display:flex;align-items:flex-start;gap:5px;margin:0;padding:5px 8px;border-radius:7px;
  background:var(--wx-interactive-hover-solid);color:var(--wx-label-tertiary);font-size:11px;line-height:17px}
.wx-ai-note[data-kind="error"]{color:var(--wx-error);background:color-mix(in srgb,var(--wx-error) 7%,transparent)}
.wx-ai-related{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.wx-ai-related-label{font-size:11px;line-height:18px;color:var(--wx-label-caption)}
.wx-ai-loading{display:flex;flex-direction:column;gap:7px;padding:1px 0}
.wx-ai-loading-steps{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.wx-ai-step{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border-radius:999px;
  border:1px solid var(--wx-border-l1);background:var(--wx-bg-layer-1);color:var(--wx-label-caption);
  font-size:10.5px;line-height:20px}
.wx-ai-step[data-state="active"]{color:var(--wx-state-business-primary);border-color:color-mix(in srgb,var(--wx-state-business-primary) 28%,transparent);
  background:color-mix(in srgb,var(--wx-state-business-primary) 6%,transparent)}
.wx-ai-step[data-state="done"]{color:var(--wx-success);border-color:color-mix(in srgb,var(--wx-success) 22%,transparent);
  background:color-mix(in srgb,var(--wx-success) 6%,transparent)}
.wx-ai-step-dot{width:11px;height:11px;border-radius:50%;border:1.4px solid currentColor;display:inline-block;
  position:relative}
.wx-ai-step[data-state="active"] .wx-ai-step-dot{border-top-color:transparent;animation:wx-ai-spin .7s linear infinite}
.wx-ai-step[data-state="done"] .wx-ai-step-dot{background:currentColor;border-color:currentColor}
.wx-ai-step[data-state="done"] .wx-ai-step-dot::after{content:'';position:absolute;left:2px;top:2px;width:4px;height:2px;
  border-left:1.4px solid var(--wx-bg-layer-1);border-bottom:1.4px solid var(--wx-bg-layer-1);transform:rotate(-45deg)}
.wx-ai-no-result{display:flex;flex-direction:column;align-items:flex-start;gap:5px;padding:9px 11px;
  border:1px dashed var(--wx-border-l2);border-radius:9px;background:var(--wx-bg-layer-1)}
.wx-ai-no-result-title{margin:0;font-size:12.5px;line-height:19px;color:var(--wx-label-primary)}
.wx-ai-no-result-hint{margin:0;font-size:11.5px;line-height:17px;color:var(--wx-label-tertiary)}
.wx-ai-mark{background:color-mix(in srgb,var(--wx-warn) 26%,transparent);color:inherit;border-radius:3px;padding:0 1px}
.wx-ai-score-pill{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:5px;
  background:color-mix(in srgb,var(--wx-success) 9%,transparent);color:var(--wx-success);
  font-size:10.5px;line-height:17px;font-variant-numeric:tabular-nums;white-space:nowrap}
.wx-ai-reasons{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0}
.wx-ai-reason{max-width:100%;padding:0 6px;border-radius:4px;
  background:color-mix(in srgb,var(--wx-state-business-primary) 7%,transparent);
  color:var(--wx-state-business-primary);font-size:10.5px;line-height:16px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-ai-reason[data-kind="ai"]{background:color-mix(in srgb,var(--wx-success) 8%,transparent);color:var(--wx-success)}
.wx-ai-reason[data-kind="disabled"]{background:color-mix(in srgb,var(--wx-label-caption) 14%,transparent);color:var(--wx-label-tertiary)}
.wx-ai-market-card{display:flex;flex-direction:column;gap:6px;min-width:0}
.wx-ai-market-card .wx-mcp-card{margin:0}
.wx-ai-market-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 4px}
@keyframes wx-ai-breathe{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.08);opacity:.75}}
@keyframes wx-ai-spin{to{transform:rotate(360deg)}}
@media (max-width:720px){
  .wx-ai-wrap{max-width:none}
  .wx-ai-kbd{display:none}
  .wx-ai-scope{max-width:86px}
}
@media (prefers-reduced-motion:reduce){
  .wx-ai-box,.wx-ai-spark,.wx-ai-step-dot{animation:none!important}
}
`

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 命中词高亮。词条来自后端（模型 / 本地排序），这里只做纯文本切分。 */
export function Highlight(props: { text: string; terms?: string[]; className?: string }): React.ReactNode {
  const { text, terms } = props
  if (text.length === 0 || terms === undefined || terms.length === 0) return <>{text}</>
  const cleaned = Array.from(new Set(terms.map((term) => term.trim()).filter((term) => term.length > 0)))
    .sort((left, right) => right.length - left.length)
    .slice(0, 10)
  if (cleaned.length === 0) return <>{text}</>
  const pattern = new RegExp(`(${cleaned.map(escapeRegExp).join('|')})`, 'giu')
  const parts = text.split(pattern)
  return (
    <>
      {parts.map((part, index) => {
        if (index % 2 === 1) {
          return <mark key={`${part}-${index}`} className="wx-ai-mark">{part}</mark>
        }
        return <React.Fragment key={index}>{part}</React.Fragment>
      })}
    </>
  )
}

function SparkleIcon(props: { size?: number }): React.ReactNode {
  const size = props.size ?? 16
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M11.2 2.6l1.5 4.7 4.7 1.5-4.7 1.5-1.5 4.7-1.5-4.7L5 8.8l4.7-1.5 1.5-4.7Z"
        fill="currentColor"
        opacity=".92"
      />
      <path
        d="M18.4 13.4l.8 2.4 2.4.8-2.4.8-.8 2.4-.8-2.4-2.4-.8 2.4-.8.8-2.4Z"
        fill="currentColor"
        opacity=".6"
      />
      <circle cx="6.1" cy="17.8" r="1.25" fill="currentColor" opacity=".55" />
    </svg>
  )
}

function ArrowIcon(): React.ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5 12h13M13 6l6 6-6 6" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CloseIcon(): React.ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />
    </svg>
  )
}

function InfoIcon(): React.ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flex: 'none', marginTop: 2 }}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth={1.8} />
      <path d="M12 11v5M12 7.6v.6" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" />
    </svg>
  )
}

/** 匹配度小标签；配合列表行使用，不再占一整行。 */
export function MatchScore(props: { score: number; label: string }): React.ReactNode {
  const percent = Math.max(0, Math.min(99, Math.round(props.score * 100)))
  return (
    <span className="wx-ai-score-pill" title={props.label} aria-label={props.label}>
      {percent}%
    </span>
  )
}

export function AiSearchBar(props: {
  t: Translate
  value: string
  scope: McpSkillsSearchScope
  loading: boolean
  recent: string[]
  examples: string[]
  inputRef: React.RefObject<HTMLInputElement>
  showSuggestions: boolean
  onChange: (next: string) => void
  onSubmit: () => void
  onScopeChange: (next: McpSkillsSearchScope) => void
  onExample: (query: string) => void
  onClearRecent: () => void
}): React.ReactNode {
  const { t, value, loading } = props
  const [focused, setFocused] = React.useState(false)
  const busy = loading
  const showPanel = focused && props.showSuggestions && value.trim().length === 0 &&
    (props.recent.length > 0 || props.examples.length > 0)
  return (
    <div className="wx-ai-wrap">
      <style>{CSS}</style>
      <form
        className="wx-ai-box"
        role="search"
        data-focus={focused}
        data-loading={busy}
        onSubmit={(event) => {
          event.preventDefault()
          props.onSubmit()
        }}
      >
        <span className="wx-ai-spark" aria-hidden="true"><SparkleIcon size={16} /></span>
        <input
          ref={props.inputRef}
          className="wx-ai-input"
          value={value}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('aiPlaceholder')}
          aria-label={t('aiSearch')}
          onChange={(event) => props.onChange(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              if (value.length > 0) props.onChange('')
              else event.currentTarget.blur()
            }
          }}
        />
        {value.length > 0 && (
          <button
            type="button"
            className="wx-ai-clear"
            aria-label={t('aiClear')}
            title={t('aiClear')}
            onClick={() => {
              props.onChange('')
              props.inputRef.current?.focus()
            }}
          >
            <CloseIcon />
          </button>
        )}
        <select
          className="wx-ai-scope"
          value={props.scope}
          aria-label={t('aiSearch')}
          onChange={(event) => props.onScopeChange(event.target.value as McpSkillsSearchScope)}
        >
          <option value="all">{t('aiScopeAll')}</option>
          <option value="mcp">{t('aiScopeMcp')}</option>
          <option value="skill">{t('aiScopeSkill')}</option>
        </select>
        <kbd className="wx-ai-kbd" aria-hidden="true">/</kbd>
        <button type="submit" className="wx-ai-submit" disabled={value.trim().length === 0 || busy}>
          {busy ? <span className="wx-spinner" aria-hidden="true" /> : <ArrowIcon />}
          {busy ? t('aiSearching') : t('aiSearch')}
        </button>
      </form>

      {showPanel && (
        <div
          className="wx-ai-suggests"
          onMouseDown={(event) => event.preventDefault()}
          role="listbox"
          aria-label={t('aiExampleTitle')}
        >
          {props.recent.length > 0 && (
            <div className="wx-ai-suggest-line">
              <span className="wx-ai-suggest-label">{t('aiRecent')}</span>
              {props.recent.slice(0, 4).map((item) => (
                <button
                  key={item}
                  type="button"
                  className="wx-ai-suggest"
                  title={item}
                  onClick={() => props.onExample(item)}
                >
                  {item}
                </button>
              ))}
              <button type="button" className="wx-ai-clear-recent" onClick={props.onClearRecent}>
                {t('aiClearRecent')}
              </button>
            </div>
          )}
          {props.examples.length > 0 && (
            <div className="wx-ai-suggest-line">
              <span className="wx-ai-suggest-label">{t('aiExampleTitle')}</span>
              {props.examples.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="wx-ai-suggest"
                  data-kind="example"
                  title={item}
                  onClick={() => props.onExample(item)}
                >
                  {item}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function LoadingPanel(props: { t: Translate }): React.ReactNode {
  const steps = [props.t('aiStepIntent'), props.t('aiStepExpand'), props.t('aiStepRank')]
  const [active, setActive] = React.useState(0)
  React.useEffect(() => {
    const timer = window.setInterval(() => setActive((current) => Math.min(steps.length - 1, current + 1)), 850)
    return () => window.clearInterval(timer)
  }, [steps.length])
  return (
    <div className="wx-ai-loading" role="status" aria-live="polite">
      <div className="wx-ai-loading-steps">
        {steps.map((step, index) => (
          <span
            key={step}
            className="wx-ai-step"
            data-state={index < active ? 'done' : index === active ? 'active' : 'pending'}
          >
            <i className="wx-ai-step-dot" aria-hidden="true" />
            {step}
          </span>
        ))}
      </div>
    </div>
  )
}

export function AiSearchPanel(props: {
  t: Translate
  query: string
  result: McpSkillsSearchResult | null
  loading: boolean
  error: string
  onRetry: () => void
  onClose: () => void
  onRelated: (query: string) => void
  onOpenMarket: (query: string, scope: McpSkillsSearchScope) => void
  children?: React.ReactNode
}): React.ReactNode {
  const { t, result, loading, error } = props
  const mode = result?.mode ?? 'local'
  const title = loading ? t('aiSearching') : mode === 'ai' ? t('aiResultTitle') : t('aiLocalResultTitle')
  const concepts = result?.concepts ?? []
  return (
    <section
      className="wx-ai-panel"
      data-mode={mode}
      aria-live="polite"
      aria-label={props.query.length > 0 ? `${t('aiResultTitle')}：${props.query}` : t('aiResultTitle')}
    >
      <header className="wx-ai-panel-head">
        <span className="wx-ai-panel-mark" aria-hidden="true"><SparkleIcon size={14} /></span>
        <div className="wx-ai-panel-body">
          <div className="wx-ai-panel-line">
            <h2>{title}</h2>
            {result !== null ? (
              <span className="wx-ai-badge" data-mode={mode}>
                {mode === 'ai' ? t('aiModeAi') : t('aiModeLocal')}
              </span>
            ) : (
              <span className="wx-ai-badge" data-mode="local">{t('aiSemantic')}</span>
            )}
            {result !== null && (
              <span className="wx-ai-panel-stat">{t('aiResultCount', { count: String(result.total) })}</span>
            )}
            {result !== null && result.tookMs > 0 && (
              <span className="wx-ai-panel-stat">{t('aiUsedMs', { ms: String(result.tookMs) })}</span>
            )}
            {result?.model !== undefined && (
              <span className="wx-ai-panel-stat">{t('aiModel', { model: result.model })}</span>
            )}
          </div>
          {result !== null && result.summary.length > 0 && (
            <p className="wx-ai-summary">{result.summary}</p>
          )}
          {concepts.length > 0 && (
            <div className="wx-ai-concepts">
              {concepts.map((concept) => (
                <span key={concept} className="wx-ai-concept"><SparkleIcon size={9} />{concept}</span>
              ))}
            </div>
          )}
        </div>
        <button
          type="button"
          className="wx-ai-panel-close"
          aria-label={t('aiClose')}
          title={t('aiClose')}
          onClick={props.onClose}
        >
          <CloseIcon />
        </button>
      </header>

      {error.length > 0 ? (
        <div className="wx-ai-note" data-kind="error" role="alert">
          <InfoIcon />
          <span>{error}</span>
          <button type="button" className="wx-ai-clear-recent" onClick={props.onRetry}>{t('aiRetry')}</button>
        </div>
      ) : loading ? (
        <LoadingPanel t={t} />
      ) : result === null ? null : (
        <>
          {result.notice !== undefined && (
            <div
              className="wx-ai-note"
              data-kind={result.notice === 'ai-error' || result.notice === 'market-error' ? 'error' : 'info'}
            >
              <InfoIcon />
              <span>
                {result.notice === 'ai-unavailable'
                  ? t('aiAiUnavailable')
                  : result.notice === 'ai-error'
                    ? t('aiAiError')
                    : result.notice === 'market-partial'
                      ? t('aiMarketPartial')
                      : t('aiMarketError')}
                {(result.notice === 'ai-error' || result.notice === 'market-error') && (
                  <>
                    {' '}
                    <button type="button" className="wx-ai-clear-recent" onClick={props.onRetry}>{t('aiRetry')}</button>
                  </>
                )}
              </span>
            </div>
          )}

          {result.total === 0 ? (
            <div className="wx-ai-no-result">
              <p className="wx-ai-no-result-title">
                {result.scope === 'mcp'
                  ? t('aiNoResultsMcp', { query: result.query })
                  : result.scope === 'skill'
                    ? t('aiNoResultsSkill', { query: result.query })
                    : t('aiNoResults', { query: result.query })}
              </p>
              <p className="wx-ai-no-result-hint">{t('aiNoResultsHint')}</p>
              <button type="button" className="wx-ai-suggest" data-kind="example" onClick={() => props.onOpenMarket(result.query, result.scope)}>
                {t('aiOpenMarket', { query: result.query })}
              </button>
            </div>
          ) : (
            props.children
          )}

          {result.related.length > 0 && (
            <div className="wx-ai-related">
              <span className="wx-ai-related-label">{t('aiRelated')}</span>
              {result.related.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="wx-ai-suggest"
                  data-kind="example"
                  onClick={() => props.onRelated(item)}
                >
                  {item}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}

/** 命中原因 chips：`AI 推荐：…` 用绿色，停用状态用弱化色。 */
export function ReasonChips(props: { reasons: string[] }): React.ReactNode {
  if (props.reasons.length === 0) return null
  return (
    <div className="wx-ai-reasons">
      {props.reasons.map((reason) => {
        const kind = reason.startsWith('AI ')
          ? 'ai'
          : /停用|disabled/i.test(reason)
            ? 'disabled'
            : 'local'
        return (
          <span key={reason} className="wx-ai-reason" data-kind={kind} title={reason}>
            {reason}
          </span>
        )
      })}
    </div>
  )
}
