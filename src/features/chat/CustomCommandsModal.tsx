/**
 * 自定义斜杠命令管理弹窗（.wexora/commands/*.md 与 ~/.wexora/commands/*.md）。
 *
 * 通过 `customCommands.list/save/delete` RPC 与后端读写真实 Markdown 文件；
 * 后端保存/删除时会广播 `commands/change` 远程事件，官方 `/` 菜单自动刷新。
 */
import React from 'react'
import { createPortal } from 'react-dom'
import { callRpc } from './rpc-bridge'
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import { getCurrentSession } from '@/features/preview/right-panel-store'
import { renderCustomCommandPreview, type CustomCommandFileItem } from './custom-command-utils'
import {
  closeCustomCommandsModal,
  getCustomCommandsModalState,
  subscribeCustomCommandsModal,
} from './custom-commands-modal-store'

interface CommandListResponse {
  cwd: string
  userDir: string
  projectDir: string | null
  items: CustomCommandFileItem[]
}

interface CmdDraft {
  name: string
  scope: 'project' | 'user'
  description: string
  argumentHint: string
  body: string
  isNew: boolean
}

const CMD_MODAL_CSS = `
.wx-ccm-mask{position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,.42);display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
.wx-ccm-modal{width:min(920px,95vw);max-height:90vh;display:flex;flex-direction:column;background:var(--wx-bg-base,var(--dsw-alias-bg-base,#fff));
  color:var(--wx-label-primary,var(--dsw-alias-label-primary,#1f2328));border-radius:14px;border:1px solid var(--wx-border-l2,var(--dsw-alias-border-l2,#e5e7eb));
  box-shadow:0 20px 60px rgba(0,0,0,.26);overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.wx-ccm-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:14px 18px 12px;border-bottom:1px solid var(--wx-border-l1,var(--dsw-alias-border-l1))}
.wx-ccm-title{margin:0;font-size:16px;font-weight:650}
.wx-ccm-sub{margin:4px 0 0;font-size:12px;color:var(--wx-label-tertiary,var(--dsw-alias-label-tertiary));line-height:1.5}
.wx-ccm-close{border:0;background:transparent;color:var(--wx-label-secondary);font-size:20px;line-height:24px;cursor:pointer;padding:0 4px}
.wx-ccm-body{padding:14px 18px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.wx-ccm-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.wx-ccm-input,.wx-ccm-select,.wx-ccm-textarea{box-sizing:border-box;font:inherit;font-size:12.5px;color:var(--wx-label-primary);
  background:var(--wx-bg-layer-1,var(--dsw-alias-bg-layer-1,#f8f9fa));border:1px solid var(--wx-border-l2,var(--dsw-alias-border-l2,#d0d7de));border-radius:7px;padding:6px 9px;outline:none}
.wx-ccm-input:focus,.wx-ccm-select:focus,.wx-ccm-textarea:focus{border-color:var(--wx-state-business-primary,#4176e6)}
.wx-ccm-btn{border:1px solid var(--wx-border-l2,var(--dsw-alias-border-l2,#d0d7de));background:var(--wx-bg-base);color:var(--wx-label-primary);
  border-radius:7px;padding:5px 12px;font:inherit;font-size:12.5px;cursor:pointer}
.wx-ccm-btn:hover:not(:disabled){background:var(--wx-bg-layer-1)}
.wx-ccm-btn:disabled{opacity:.5;cursor:default}
.wx-ccm-btn[data-primary="true"]{background:#3b6ef6;border-color:#3b6ef6;color:#fff;font-weight:600}
.wx-ccm-btn[data-danger="true"]{color:#dc2626}
.wx-ccm-grid{display:grid;grid-template-columns:260px minmax(0,1fr);gap:14px}
@media (max-width:780px){.wx-ccm-grid{grid-template-columns:1fr}}
.wx-ccm-list{display:flex;flex-direction:column;gap:4px;max-height:430px;overflow-y:auto;border:1px solid var(--wx-border-l1);border-radius:10px;padding:6px}
.wx-ccm-item{text-align:left;border:1px solid transparent;background:transparent;border-radius:7px;padding:7px 9px;cursor:pointer;color:var(--wx-label-primary);font:inherit}
.wx-ccm-item:hover{background:var(--wx-bg-layer-1)}
.wx-ccm-item[data-active="true"]{background:var(--wx-bg-layer-2);border-color:var(--wx-state-business-primary,#4176e6)}
.wx-ccm-badge{display:inline-block;font-size:10.5px;line-height:16px;padding:0 6px;border-radius:999px;background:var(--wx-bg-layer-2);color:var(--wx-label-secondary);margin-right:4px}
.wx-ccm-badge[data-tone="primary"]{background:rgba(65,118,230,.13);color:var(--wx-state-business-primary,#4176e6)}
.wx-ccm-editor{display:flex;flex-direction:column;gap:9px}
.wx-ccm-label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--wx-label-secondary)}
.wx-ccm-row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.wx-ccm-pre{margin:0;padding:9px 11px;border-radius:8px;background:var(--wx-bg-layer-1);font:12px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow:auto}
.wx-ccm-err{color:#dc2626;font-size:12px;margin:0}
.wx-ccm-ok{color:#16a34a;font-size:12px;margin:0}
`

export function CustomCommandsModal(): React.JSX.Element | null {
  const state = React.useSyncExternalStore(subscribeCustomCommandsModal, getCustomCommandsModalState)
  const t = useT(WEXORA_CHAT_NS)
  const [listData, setListData] = React.useState<CommandListResponse | null>(null)
  const [cwdInput, setCwdInput] = React.useState('')
  const [draft, setDraft] = React.useState<CmdDraft | null>(null)
  const [tryArgs, setTryArgs] = React.useState('')
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const bodyRef = React.useRef<HTMLTextAreaElement | null>(null)

  const load = React.useCallback(
    async (cwdOverride?: string): Promise<CommandListResponse | null> => {
      try {
        const sid = getCurrentSession()
        const cwd = cwdOverride ?? cwdInput
        const payload: Record<string, unknown> = {}
        if (sid !== undefined && sid.length > 0) payload.sessionId = sid
        if (cwd.trim().length > 0) payload.cwd = cwd.trim()
        const res = (await callRpc('customCommands.list', payload)) as CommandListResponse
        setListData(res)
        if (res.cwd.length > 0) setCwdInput(res.cwd)
        setError('')
        return res
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        return null
      }
    },
    [cwdInput],
  )

  React.useEffect(() => {
    if (!state.open) return undefined
    setDraft(null)
    setNotice('')
    setError('')
    setTryArgs('')
    setConfirmDelete(false)
    void load(state.cwd).then((res) => {
      if (res !== null && res.items.length > 0) {
        const first = res.items[0]!
        setDraft({ name: first.name, scope: first.scope, description: first.description, argumentHint: first.argumentHint, body: first.body, isNew: false })
      }
    })
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeCustomCommandsModal()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.open])

  if (!state.open) return null

  const hasCwd = (listData?.cwd.length ?? 0) > 0 || cwdInput.trim().length > 0

  const startNew = (): void => {
    setDraft({
      name: '',
      scope: hasCwd ? 'project' : 'user',
      description: '',
      argumentHint: '',
      body: '',
      isNew: true,
    })
    setConfirmDelete(false)
    setNotice('')
    setError('')
  }

  const selectItem = (item: CustomCommandFileItem): void => {
    setDraft({
      name: item.name,
      scope: item.scope,
      description: item.description,
      argumentHint: item.argumentHint,
      body: item.body,
      isNew: false,
    })
    setConfirmDelete(false)
    setNotice('')
    setError('')
  }

  const insertSnippet = (snippet: string): void => {
    if (draft === null) return
    const el = bodyRef.current
    if (el !== null) {
      const start = el.selectionStart
      const end = el.selectionEnd
      const next = draft.body.slice(0, start) + snippet + draft.body.slice(end)
      setDraft({ ...draft, body: next })
      window.requestAnimationFrame(() => {
        el.focus()
        el.selectionStart = el.selectionEnd = start + snippet.length
      })
      return
    }
    setDraft({ ...draft, body: `${draft.body}${draft.body.endsWith(' ') || draft.body.length === 0 ? '' : ' '}${snippet}` })
  }

  const save = async (): Promise<void> => {
    if (draft === null || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const payload: Record<string, unknown> = {
        scope: draft.scope,
        name: draft.name,
        description: draft.description,
        argumentHint: draft.argumentHint,
        body: draft.body,
      }
      const sid = getCurrentSession()
      if (sid !== undefined) payload.sessionId = sid
      if (cwdInput.trim().length > 0) payload.cwd = cwdInput.trim()
      const res = (await callRpc('customCommands.save', payload)) as { name: string }
      await load(cwdInput)
      setDraft({ ...draft, name: res.name, isNew: false })
      setConfirmDelete(false)
      setNotice(t('customCmdSaved'))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (draft === null || draft.isNew || busy) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setBusy(true)
    setError('')
    try {
      const payload: Record<string, unknown> = { scope: draft.scope, name: draft.name }
      const sid = getCurrentSession()
      if (sid !== undefined) payload.sessionId = sid
      if (cwdInput.trim().length > 0) payload.cwd = cwdInput.trim()
      await callRpc('customCommands.delete', payload)
      const next = await load(cwdInput)
      if (next !== null && next.items.length > 0) {
        const first = next.items[0]!
        setDraft({ name: first.name, scope: first.scope, description: first.description, argumentHint: first.argumentHint, body: first.body, isNew: false })
      } else setDraft(null)
      setConfirmDelete(false)
      setNotice(t('customCmdDeleted'))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const items = listData?.items ?? []
  const preview = draft !== null ? renderCustomCommandPreview(draft.body, tryArgs) : ''

  return createPortal(
    <div className="wx-ccm-mask" onClick={closeCustomCommandsModal} data-wexora-custom-commands-modal="">
      <style>{CMD_MODAL_CSS}</style>
      <div className="wx-ccm-modal" onClick={(e) => e.stopPropagation()}>
        <div className="wx-ccm-head">
          <div>
            <h3 className="wx-ccm-title">{t('customCmdTitle')}</h3>
            <p className="wx-ccm-sub">{t('customCmdSubtitle')}</p>
          </div>
          <button type="button" className="wx-ccm-close" aria-label="close" onClick={closeCustomCommandsModal}>×</button>
        </div>
        <div className="wx-ccm-body">
          <div className="wx-ccm-toolbar">
            <button type="button" className="wx-ccm-btn" data-primary="true" onClick={startNew}>{t('customCmdNew')}</button>
            <button type="button" className="wx-ccm-btn" disabled={busy} onClick={() => void load(cwdInput)}>{t('refresh')}</button>
            <input
              className="wx-ccm-input"
              style={{ flex: 1, minWidth: 200 }}
              value={cwdInput}
              placeholder={t('customCmdCwdPlaceholder')}
              spellCheck={false}
              onChange={(e) => setCwdInput(e.target.value)}
            />
            <button type="button" className="wx-ccm-btn" disabled={busy || cwdInput.trim().length === 0} onClick={() => void load(cwdInput)}>
              {t('customCmdLoadDir')}
            </button>
          </div>
          {!hasCwd && <p className="wx-ccm-err" style={{ color: '#b45309' }}>{t('customCmdNoCwdWarn')}</p>}
          {error.length > 0 && <p className="wx-ccm-err">{error}</p>}
          {notice.length > 0 && <p className="wx-ccm-ok">{notice}</p>}

          <div className="wx-ccm-grid">
            <div className="wx-ccm-list">
              {items.length === 0 && <div style={{ padding: 10, fontSize: 12, color: 'var(--wx-label-tertiary)' }}>{t('customCmdEmpty')}</div>}
              {items.map((item) => {
                const active = draft !== null && !draft.isNew && draft.name === item.name && draft.scope === item.scope
                return (
                  <button
                    key={`${item.scope}:${item.name}`}
                    type="button"
                    className="wx-ccm-item"
                    data-active={active || undefined}
                    data-cmd-item={`${item.scope}:${item.name}`}
                    onClick={() => selectItem(item)}
                  >
                    <div style={{ marginBottom: 3 }}>
                      <span className="wx-ccm-badge" data-tone={item.scope === 'project' ? 'primary' : undefined}>
                        {item.scope === 'project' ? t('customCmdBadgeProject') : t('customCmdBadgeUser')}
                      </span>
                      {item.shadowedByProject && <span className="wx-ccm-badge">{t('customCmdShadowed')}</span>}
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>/{item.name}</div>
                    <div style={{ fontSize: 11, color: 'var(--wx-label-tertiary)', marginTop: 2 }}>{item.description}</div>
                  </button>
                )
              })}
            </div>

            {draft !== null ? (
              <div className="wx-ccm-editor">
                <div className="wx-ccm-row2">
                  <label className="wx-ccm-label">
                    <span>{t('customCmdFieldName')}</span>
                    <input
                      className="wx-ccm-input"
                      value={draft.name}
                      readOnly={!draft.isNew}
                      placeholder="review"
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    />
                  </label>
                  <label className="wx-ccm-label">
                    <span>{t('customCmdFieldScope')}</span>
                    <select
                      className="wx-ccm-select"
                      value={draft.scope}
                      disabled={!draft.isNew}
                      onChange={(e) => setDraft({ ...draft, scope: e.target.value as 'project' | 'user' })}
                    >
                      <option value="project" disabled={!hasCwd}>{t('customCmdScopeProject')}</option>
                      <option value="user">{t('customCmdScopeUser')}</option>
                    </select>
                  </label>
                </div>
                <div className="wx-ccm-row2">
                  <label className="wx-ccm-label">
                    <span>{t('customCmdFieldDesc')}</span>
                    <input
                      className="wx-ccm-input"
                      value={draft.description}
                      onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                    />
                  </label>
                  <label className="wx-ccm-label">
                    <span>{t('customCmdFieldArgHint')}</span>
                    <input
                      className="wx-ccm-input"
                      value={draft.argumentHint}
                      placeholder="[文件路径]"
                      onChange={(e) => setDraft({ ...draft, argumentHint: e.target.value })}
                    />
                  </label>
                </div>
                <label className="wx-ccm-label">
                  <span>{t('customCmdFieldBody')}</span>
                  <textarea
                    ref={bodyRef}
                    className="wx-ccm-textarea"
                    rows={7}
                    style={{ fontFamily: 'ui-monospace, Consolas, monospace', resize: 'vertical' }}
                    placeholder={t('customCmdBodyPlaceholder')}
                    value={draft.body}
                    onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                  />
                </label>
                <div className="wx-ccm-toolbar">
                  <button type="button" className="wx-ccm-btn" onClick={() => insertSnippet('$ARGUMENTS')}>{t('customCmdInsertArg')}</button>
                  <button type="button" className="wx-ccm-btn" onClick={() => insertSnippet('$1')}>{t('customCmdInsertPos')}</button>
                </div>
                <input
                  className="wx-ccm-input"
                  value={tryArgs}
                  placeholder={t('customCmdTryArgs')}
                  onChange={(e) => setTryArgs(e.target.value)}
                />
                <div>
                  <div style={{ fontSize: 11, color: 'var(--wx-label-tertiary)', marginBottom: 4 }}>{t('customCmdPreviewTitle')}</div>
                  <pre className="wx-ccm-pre">{preview}</pre>
                </div>
                <div className="wx-ccm-toolbar" style={{ justifyContent: 'flex-end' }}>
                  {!draft.isNew && (
                    <button type="button" className="wx-ccm-btn" data-danger="true" disabled={busy} onClick={() => void remove()}>
                      {confirmDelete ? t('customCmdConfirmDelete') : t('customCmdDelete')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="wx-ccm-btn"
                    data-primary="true"
                    disabled={busy || draft.name.trim().length === 0}
                    onClick={() => void save()}
                  >
                    {t('customCmdSave')}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ padding: 24, color: 'var(--wx-label-tertiary)', fontSize: 12.5 }}>{t('customCmdEmpty')}</div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
