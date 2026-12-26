/**
 * 输入框模型座位（替换官方 `ModelSelect` 的两级菜单）。
 *
 * 官方 `ModelSelect` 每次点开都停在 `root` 一级页，且后端 `toCatalogModel` 从未给模型
 * 返回 `reasoning` 字段 → 「推理程度」入口不渲染 → 用户点开只看到孤零零一行「模型」，
 * 还要再点一次才进得去模型列表。
 *
 * 这里复用官方 `ctx.modelDirectories` 共享 store（与 `/model` 弹窗同一份状态，选择结果互通），
 * 但把弹层改成**点开即完整模型列表**：顶部搜索框 + provider 分组 + 上下文摘要 + 选中勾 +
 * 加载/错误重试，底部显示分组统计并支持手动刷新。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { computeMenuPosition, filterModelGroups, type MenuPosition, type ModelGroupLike } from './model-select-utils'

interface DirectorySnapshot {
  current: { provider: string; model: string; reasoningEffort?: string } | null
  groups: ModelGroupLike[]
  failures: Array<{ id: string; name: string; message: string }>
  status: string
  error: string | null
}

interface DirectoryStore {
  subscribe: (fn: () => void) => () => void
  getSnapshot: () => DirectorySnapshot
}

interface ComposerModelSelectProps {
  sessionId?: string
  available?: boolean
  locked?: boolean
  directory: DirectoryStore
  load: () => void
  select: (selection: { provider: string; model: string; reasoningEffort?: string }) => Promise<boolean>
}

export function ComposerModelSelect(props: ComposerModelSelectProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const { directory, load, select, available = true, locked = false } = props
  const state = React.useSyncExternalStore(
    React.useCallback((fn: () => void) => directory.subscribe(fn), [directory]),
    React.useCallback(() => directory.getSnapshot(), [directory]),
  )
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [pos, setPos] = React.useState<MenuPosition | null>(null)
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
  const menuRef = React.useRef<HTMLDivElement | null>(null)
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const listRef = React.useRef<HTMLDivElement | null>(null)

  const updatePosition = React.useCallback((): void => {
    const trigger = triggerRef.current
    if (trigger === null) return
    const next = computeMenuPosition(trigger.getBoundingClientRect())
    setPos((prev) =>
      prev !== null &&
      prev.left === next.left &&
      prev.width === next.width &&
      prev.maxHeight === next.maxHeight &&
      prev.above === next.above &&
      prev.edgeOffset === next.edgeOffset
        ? prev
        : next,
    )
  }, [])

  React.useEffect(() => {
    if (available) load()
  }, [available, load])

  React.useLayoutEffect(() => {
    if (!open) return undefined
    updatePosition()
    const onViewportChange = (): void => updatePosition()
    window.addEventListener('resize', onViewportChange)
    // 捕获阶段监听滚动：会话区或侧栏滚动时弹层仍紧贴触发器，不漂移。
    window.addEventListener('scroll', onViewportChange, true)
    // 右栏开合 / 拖拽调宽 / CSS 过渡不一定触发 window.resize，rAF 跟踪触发器矩形；
    // updatePosition 内部做浅比较，坐标未变时不会触发重渲染。
    let raf = 0
    const tick = (): void => {
      updatePosition()
      raf = window.requestAnimationFrame(tick)
    }
    raf = window.requestAnimationFrame(tick)
    return () => {
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
      window.cancelAnimationFrame(raf)
    }
  }, [open, updatePosition])

  React.useEffect(() => {
    if (!open) return undefined
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    const t = window.setTimeout(() => inputRef.current?.focus(), 20)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.clearTimeout(t)
    }
  }, [open])

  if (!available) return null

  const busy = state.status === 'selecting'
  const current = state.current
  const currentGroup = current !== null ? state.groups.find((g) => g.id === current.provider) : undefined
  const currentModel = currentGroup?.models.find((m) => m.id === current?.model)
  const modelLabel = currentModel?.name ?? current?.model ?? '选择模型'

  const visibleGroups = filterModelGroups(state.groups, query)
  const totalModels = state.groups.reduce((acc, g) => acc + g.models.length, 0)

  const choose = (groupId: string, model: ModelGroupLike['models'][number]): void => {
    if (busy) return
    void select({
      provider: groupId,
      model: model.id,
      ...(model.reasoning?.defaultEffort === undefined ? {} : { reasoningEffort: model.reasoning.defaultEffort }),
    }).then((ok) => {
      if (ok) {
        setOpen(false)
        setQuery('')
      }
    })
  }

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const list = listRef.current
    if (list === null) return
    const items = Array.from(list.querySelectorAll<HTMLButtonElement>('button[data-model-option]:not(:disabled)'))
    if (items.length === 0) return
    event.preventDefault()
    const idx = items.findIndex((el) => el === document.activeElement)
    const next = event.key === 'ArrowDown' ? (idx + 1) % items.length : (idx <= 0 ? items.length - 1 : idx - 1)
    items[next]?.focus()
  }

  const menuStyle: React.CSSProperties | undefined =
    pos === null
      ? undefined
      : pos.above
        ? { left: pos.left, width: pos.width, maxHeight: pos.maxHeight, bottom: pos.edgeOffset, top: 'auto' }
        : { left: pos.left, width: pos.width, maxHeight: pos.maxHeight, top: pos.edgeOffset, bottom: 'auto' }

  return (
    <div className="wx-modelsel" ref={rootRef} onKeyDown={onListKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="wx-modelsel-trigger"
        disabled={locked || busy}
        aria-haspopup="menu"
        aria-expanded={open}
        title={tUi('switchModelClickToExpand')}
        onClick={() => {
          if (!open) {
            if (triggerRef.current !== null) setPos(computeMenuPosition(triggerRef.current.getBoundingClientRect()))
            setOpen(true)
            load()
          } else {
            setOpen(false)
          }
        }}
      >
        <span className="wx-modelsel-trigger__label">{modelLabel}</span>
        <P.IconChevronDownOutline14 className="wx-modelsel-trigger__chevron" data-open={open || undefined} />
      </button>

      {open && pos !== null && typeof document !== 'undefined' && createPortal(
        <div ref={menuRef} className="wx-modelsel-menu" style={menuStyle} role="menu" aria-label={tUi('selectModel')}>
          <div className="wx-modelsel-search">
            <P.IconSearchOutline16 size={14} />
            <input
              ref={inputRef}
              value={query}
              placeholder={tUi('searchModelsOrProviders')}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const first = listRef.current?.querySelector<HTMLButtonElement>('button[data-model-option]:not(:disabled)')
                  if (first != null) {
                    e.preventDefault()
                    first.click()
                  }
                }
              }}
            />
            {query.length > 0 && (
              <button type="button" className="wx-modelsel-clear" aria-label={tUi('clearSearch')} onClick={() => setQuery('')}>
                <P.IconCloseFill14 />
              </button>
            )}
          </div>

          <div className="wx-modelsel-list" ref={listRef}>
            {state.status === 'loading' && state.groups.length === 0 && (
              <div className="wx-modelsel-status">{tUi('loadingModels')}</div>
            )}
            {state.error !== null && (
              <div className="wx-modelsel-error">
                <span>{state.error}</span>
                <button type="button" onClick={() => load()}>{tUi('retry')}</button>
              </div>
            )}
            {state.failures.map((f) => (
              <div key={f.id} className="wx-modelsel-warn">
                <span>{f.name}：{f.message}</span>
              </div>
            ))}

            {visibleGroups.map((group) => (
              <div key={group.id} className="wx-modelsel-group" role="group" aria-label={group.name}>
                <div className="wx-modelsel-group__title">{group.name}</div>
                {group.models.map((model) => {
                  const selected = current?.provider === group.id && current.model === model.id
                  return (
                    <button
                      key={`${group.id}:${model.id}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      data-model-option="true"
                      className="wx-modelsel-option"
                      data-selected={selected || undefined}
                      disabled={busy}
                      title={model.id}
                      onClick={() => choose(group.id, model)}
                    >
                      <span className="wx-modelsel-option__copy">
                        <span className="wx-modelsel-option__name">{model.name ?? model.id}</span>
                        {model.description !== undefined && <span className="wx-modelsel-option__desc">{model.description}</span>}
                      </span>
                      <span className="wx-modelsel-option__check">{selected ? <P.IconCheckOutline16 /> : null}</span>
                    </button>
                  )
                })}
              </div>
            ))}

            {state.status !== 'loading' && state.groups.length === 0 && state.error === null && (
              <div className="wx-modelsel-empty">
                <div>{tUi('noModelProvidersAddedYet')}</div>
                <span>{tUi('goToSettingsModelsTo')}</span>
              </div>
            )}
            {state.groups.length > 0 && visibleGroups.length === 0 && (
              <div className="wx-modelsel-empty">{tUi('noModelsMatching')}{query}{tUi('label117')}</div>
            )}
          </div>

          <div className="wx-modelsel-foot" title={tUi('onlyProvidersExplicitlyAddedIn')}>
            <span>
              {state.groups.length} {tUi('providers')}{' '}{totalModels} {tUi('models')}{state.groups.length <= 1 ? tUi('addedProvidersOnly') : ''}
            </span>
            <button type="button" className="wx-modelsel-refresh" onClick={() => load()}>
              {tUi('refresh')}</button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

/** 用 `priority: -1` 遮蔽官方 `conversation.input.model` 的两级菜单座位，共享官方 modelDirectories store。 */
export function registerComposerModelSelect(ctx: Context): void {
  ctx.inject(['slots', 'modelDirectories'], (scope: any) => {
    const models = scope.modelDirectories
    const sessions = scope.sessions
    scope.slots.inject('conversation.input.model', () =>
      scope.slots.register(
        {
          name: 'conversation.input.model',
          priority: -1,
          locale: 'conversation',
          inject: (sessionId: string) => {
            const directory = models.directoryFor(sessionId)
            const available = sessions.subagentAddress(sessionId) === undefined
            return {
              sessionId,
              available,
              directory: directory.store,
              load: () => {
                if (available) void directory.load().catch(() => {})
              },
              select: (selection: { provider: string; model: string; reasoningEffort?: string }) =>
                available ? directory.select(selection).then(() => true, () => false) : Promise.resolve(false),
            }
          },
        },
        ComposerModelSelect as never,
      ),
    )
  })
}
