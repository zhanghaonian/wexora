/**
 * HTML 沙箱预览卡（对话流内直接渲染 ` ```html ` / ` ```htm ` / ` ```html-preview ` 代码块）。
 *
 * 安全模型（默认即严格隔离，非用户手动开启不设防）：
 *   - iframe `sandbox="allow-scripts"`：无 `allow-same-origin`（独立不透明源，碰不到父页
 *     Cookie / localStorage / DOM），无 `allow-popups` / `allow-top-navigation` / `allow-forms`
 *     / `allow-modals` / `allow-downloads`（禁弹窗、禁顶层跳转、禁表单提交）；
 *   - `srcDoc` 注入严格 CSP（`buildSandboxedHtmlDoc`）：默认 `connect-src 'none'`、
 *     `img-src data: blob:`、`script-src 'unsafe-inline'`、`frame-src 'none'` —— 自包含 HTML/CSS/JS
 *     交互 Demo 完全可用，但无法向外部网络发请求或加载外部追踪脚本；
 *   - 「允许外网资源」默认关闭，仅用户显式点击后才放宽到 https: 并给出琥珀色状态提示；
 *   - `referrerPolicy="no-referrer"`，剥除作者自带 CSP meta 与 `<base>` 防绕过；
 *   - `srcDoc` 经 useMemo 缓存，父组件重渲染不会导致 iframe 重载闪烁。
 */
import { useT , translate } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc } from './rpc-bridge'
import { openHtmlPreviewTab } from '@/features/preview/right-panel-store'
import { writeTextToClipboard } from '@/features/preview/table-tools'
import { SANDBOX_IFRAME_ATTR, buildSandboxedHtmlDoc, extractHtmlTitle } from './rich-media-utils'

const HEIGHT_PRESETS = [
  { key: 'compact', label: 'compact', px: 240 },
  { key: 'normal', label: 'standard', px: 420 },
  { key: 'tall', label: 'extraTall', px: 660 },
] as const

export function HtmlPreviewCard(props: {
  code: string
  sessionId?: string
  streaming?: boolean
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { code, sessionId } = props
  const [mode, setMode] = React.useState<'preview' | 'code'>('preview')
  const [allowNetwork, setAllowNetwork] = React.useState(false)
  const [heightIdx, setHeightIdx] = React.useState(1)
  const [reloadKey, setReloadKey] = React.useState(0)
  const [notice, setNotice] = React.useState('')
  const [saveOpen, setSaveOpen] = React.useState(false)
  const [savePath, setSavePath] = React.useState('preview.html')
  const [saving, setSaving] = React.useState(false)
  const timerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const title = React.useMemo(() => extractHtmlTitle(code) ?? 'HTML 沙箱预览', [code])
  // 父组件重渲染时保持引用不变，避免 iframe srcDoc 重载。
  const srcDoc = React.useMemo(() => buildSandboxedHtmlDoc(code, { allowNetwork }), [code, allowNetwork])
  const preset = HEIGHT_PRESETS[heightIdx] ?? HEIGHT_PRESETS[1]!

  const flash = (text: string): void => {
    setNotice(text)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setNotice(''), 2400)
  }

  const copyCode = async (): Promise<void> => {
    const ok = await writeTextToClipboard(code)
    flash(ok ? '已复制 HTML 源码' : '复制失败')
  }

  const openInPanel = (): void => {
    openHtmlPreviewTab(srcDoc, title, sessionId)
  }

  const saveToWorkspace = async (): Promise<void> => {
    if (sessionId === undefined || sessionId.length === 0 || saving) {
      flash(translate(WEXORA_CHAT_NS, 'missingSessionInfoCannotSave'))
      return
    }
    setSaving(true)
    try {
      await callRpc('workspaceFiles.write', {
        sessionId,
        path: savePath.trim() || 'preview.html',
        content: code,
      })
      setSaveOpen(false)
      flash(translate(WEXORA_CHAT_NS, 'savedToWorkspace'))
    } catch (error) {
      flash(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="wx-richcard wx-htmlprev" data-kind="html-preview" data-network-allowed={allowNetwork || undefined}>
      <div className="wx-richcard-bar wx-htmlprev__bar">
        <span className="wx-richcard-title">{tUi('htmlPreview')}</span>
        <span className="wx-htmlprev__name" title={title}>
          {title !== 'HTML 沙箱预览' ? title : ''}
        </span>
        <span className="wx-richcard-tabs">
          <button type="button" data-active={mode === 'preview' || undefined} onClick={() => setMode('preview')}>
            {tUi('preview')}</button>
          <button type="button" data-active={mode === 'code' || undefined} onClick={() => setMode('code')}>
            {tUi('code')}</button>
        </span>
        <span className="wx-codecard-spacer" />
        {notice.length > 0 && <span className="wx-codecard-notice">{notice}</span>}
        <button
          type="button"
          className="wx-htmlprev__guard"
          data-network={allowNetwork || undefined}
          title={
            allowNetwork
              ? tUi('externalHttpsResourcesScriptsImages')
              : tUi('sandboxedOpaqueOriginNoPopups')
          }
          onClick={() => setAllowNetwork((v) => !v)}
        >
          {allowNetwork ? tUi('externalResourcesAllowed') : tUi('sandboxedOffline')}
        </button>
        {mode === 'preview' && (
          <>
            <button type="button" className="wx-codecard-btn" title={tUi('reloadSandboxPreview')} onClick={() => { setReloadKey((k) => k + 1); flash(translate(WEXORA_CHAT_NS, 'previewRefreshed')) }}>
              {tUi('refresh')}</button>
            <button
              type="button"
              className="wx-codecard-btn"
              title={tUi('cyclePreviewHeightCompact240px')}
              onClick={() => setHeightIdx((i) => (i + 1) % HEIGHT_PRESETS.length)}
            >
              {tUi('height')}{tUi(preset.label)}
            </button>
            <button type="button" className="wx-codecard-btn" onClick={() => void copyCode()}>
              {tUi('copy')}</button>
            <button type="button" className="wx-codecard-btn" onClick={openInPanel}>
              {tUi('openInRightPanel')}</button>
          </>
        )}
        {mode === 'code' && (
          <>
            <button type="button" className="wx-codecard-btn" onClick={() => void copyCode()}>
              {tUi('copyCode')}</button>
            <button type="button" className="wx-codecard-btn" onClick={() => setSaveOpen((v) => !v)}>
              {tUi('saveFile')}</button>
          </>
        )}
      </div>

      {saveOpen && mode === 'code' && (
        <div className="wx-codecard-save">
          <input value={savePath} onChange={(e) => setSavePath(e.target.value)} placeholder={tUi('workspaceRelativePathEG')} aria-label={tUi('htmlSavePath')} />
          <button type="button" className="wx-codecard-btn" disabled={saving} onClick={() => void saveToWorkspace()}>
            {saving ? tUi('saving') : tUi('confirmWrite')}
          </button>
        </div>
      )}

      {mode === 'code' ? (
        <div className="wx-htmlprev__codesurface">
          <P.CodeBlock code={code} lang="html" />
        </div>
      ) : (
        <div className="wx-htmlprev__stagewrap">
          <iframe
            key={`${reloadKey}-${allowNetwork ? 'net' : 'local'}`}
            title={title}
            className="wx-htmlprev__frame"
            sandbox={SANDBOX_IFRAME_ATTR}
            srcDoc={srcDoc}
            referrerPolicy="no-referrer"
            style={{ height: preset.px }}
            data-sandbox={SANDBOX_IFRAME_ATTR}
          />
          <div className="wx-htmlprev__foot">
            <span>sandbox=&quot;{SANDBOX_IFRAME_ATTR}{tUi('opaqueOriginNoTopNavigation')}</span>
            <span className="wx-codecard-spacer" />
            <span>{allowNetwork ? tUi('cspAllowsHttpsExternalResources') : tUi('cspBlocksExternalNetworkInline')}</span>
          </div>
        </div>
      )}
    </div>
  )
}
