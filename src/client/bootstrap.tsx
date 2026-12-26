/**
 * bootstrap.tsx — 在浏览器里装配 cordis 客户端运行时。
 *
 * 复刻 web 前端（`dsh-web-frontend`）的装配语义（见 @deepseek-ai/dsh-client-web 的
 * AppWebEntry）：Host 先安装 window.__ModuleLoader__ 门面与 __DSH_BOOT__ 图，
 * 客户端 bundle 以 `window.__ModuleLoader__.load({id, factory})` 注册自身，
 * 外壳再 create() 模块系统、挂 cordis Loader、按 manifest 创建 entry。
 *
 * 这里没有宿主，因此采取“半装配”策略：
 *   1. 自己安装与 Host 同形的 __ModuleLoader__ 门面（queue 模式），
 *      使各 client bundle 可被安全 import 而不会因门面缺失而抛错；
 *   2. 保留 __DSH_TRANSPORT__ 为 undefined（served-web 默认载体），让
 *      connection 走 location.origin 的 HTTP + WebSocket；绝不设置一个缺少
 *      createApiClient 的 transport 对象——那会让 connection 的 apply 抛错，
 *      整条 slots/sessions/uiRenderer 依赖链随之断路；
 *   3. 按 README 里 dsh.client.inject 的拓扑顺序 import client 入口；
 *   4. 由对话域装配层（features/chat/boot.ts）物化模块系统并 apply 插件；
 *   5. 这里渲染可读的离线外壳（含端点、装配清单、如何启动 host）。
 *
 * 这是雏形：真正的 UI renderer / slot / mesh 图仍需 Host 下发的 bundle。
 */

import { useT } from '../features/i18n-bridge'
import { WEXORA_CHAT_NS } from '../features/chat/locales'
import React, { useEffect, useRef, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { Context } from '@deepseek-ai/cordis'
import { ResumableWebApiClient } from './resumable-api-client'

// ---------------------------------------------------------------------------
// 0. 与客户端 bundle 的全局契约
// ---------------------------------------------------------------------------

interface ModuleRegistration {
  id: string
  factory: (require: (specifier: string) => unknown) => Record<string, unknown>
}

interface ModuleLoaderFacade {
  load(registration: ModuleRegistration): void
  create(options?: Record<string, unknown>): unknown
  /** 本门面特有：已收集到的注册项，供外壳展示。 */
  __registrations?: ModuleRegistration[]
}

interface WexoraTransport {
  /** 仅在“非 served-web”的替代载体（如 postMessage 隧道）里提供。 */
  createApiClient: () => unknown
  fetch?: typeof fetch
  loadBundle?: (id: string) => Promise<unknown>
  [key: string]: unknown
}

declare global {
  interface Window {
    __ModuleLoader__?: ModuleLoaderFacade
    __DSH_BOOT__?: unknown
    __DSH_TRANSPORT__?: WexoraTransport
  }
}

// ---------------------------------------------------------------------------
// 1. 连接地址推导
// ---------------------------------------------------------------------------

export type ConnectionSource = 'same-origin' | 'url-param' | 'host-param'

export interface WexoraConnectionInfo {
  /** 去掉尾斜杠的 host 根，例如 `http://127.0.0.1:5273`。 */
  base: string
  /** HTTP unary RPC 前缀。 */
  apiBase: string
  /** 事件下行 WebSocket：mux。 */
  muxUrl: string
  /** 事件下行 WebSocket：host。 */
  hostEventsUrl: string
  source: ConnectionSource
  /** 原始覆盖值（未覆盖时为 window.location.origin）。 */
  raw: string
}

function toWs(base: string): string {
  if (base.startsWith('https://')) return `wss://${base.slice('https://'.length)}`
  if (base.startsWith('http://')) return `ws://${base.slice('http://'.length)}`
  return base
}

function toHttp(value: string): string {
  if (value.startsWith('ws://')) return `http://${value.slice('ws://'.length)}`
  if (value.startsWith('wss://')) return `https://${value.slice('wss://'.length)}`
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return value
  return `http://${value}`
}

/**
 * 推导连接地址。
 *
 * 优先级：`?url=` > `?host=` > 同源（window.location.origin）。
 * `?host=` / `?url=` 都接受 http(s)://、ws(s):// 或裸 `host:port`。
 */
export function resolveConnection(search: string = window.location.search): WexoraConnectionInfo {
  const params = new URLSearchParams(search)
  const rawUrl = params.get('url')?.trim() ?? ''
  const rawHost = params.get('host')?.trim() ?? ''
  const raw = rawUrl || rawHost || window.location.origin
  const source: ConnectionSource = rawUrl ? 'url-param' : rawHost ? 'host-param' : 'same-origin'

  let base: string
  try {
    const parsed = new URL(toHttp(raw), window.location.href)
    // 保留 pathname 前缀（host 挂在子路径下时有用），去掉末尾斜杠。
    const path = parsed.pathname.replace(/\/+$/, '')
    base = `${parsed.protocol}//${parsed.host}${path}`
  } catch {
    base = toHttp(raw).replace(/\/+$/, '')
  }

  const wsBase = toWs(base)
  return {
    base,
    apiBase: `${base}/api`,
    muxUrl: `${wsBase}/api/events.mux`,
    hostEventsUrl: `${wsBase}/api/events.host`,
    source,
    raw,
  }
}

/** 安装与宿主同形的全局门面；已存在则不覆盖（真 Host 优先）。 */
export function installWexoraGlobals(info: WexoraConnectionInfo): void {
  if (window.__ModuleLoader__ === undefined) {
    const registrations: ModuleRegistration[] = []
    window.__ModuleLoader__ = {
      load(registration) {
        registrations.push(registration)
      },
      create() {
        throw new Error(
          '客户端: 没有可用的模块系统。需要宿主注入 __DSH_BOOT__ 与完整 loader。',
        )
      },
      __registrations: registrations,
    }
  }
  // C-5：挂上带断线续传的 createApiClient（?since= 游标 + event/gap 全量重建），
  // 同时提供完整 fetch，保证 connection 的 apply 拿到的是完整载体而不是半残对象
  // （半残对象会让 createApiClient() 抛错，整条 slots/sessions/uiRenderer 链挂起）。
  // 宿主若已注入自己的 __DSH_TRANSPORT__（如 worker postMessage 隧道），不覆盖。
  if (window.__DSH_TRANSPORT__ === undefined) {
    const base = info.base.replace(/\/+$/, '')
    const withBase = (input: URL | RequestInfo): URL => {
      const raw = input instanceof URL ? input.href : String(input)
      const u = new URL(raw, window.location.origin)
      const b = new URL(base)
      u.protocol = b.protocol
      u.host = b.host
      u.pathname = b.pathname.replace(/\/+$/, '') + u.pathname
      return u
    }
    window.__DSH_TRANSPORT__ = {
      createApiClient: () => new ResumableWebApiClient(base),
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        globalThis.fetch(input instanceof URL ? withBase(input) : input instanceof Request ? input : withBase(input), init)) as typeof fetch,
    }
  }
  // 传了跨 origin 的 host/url 却无法替换 transport 时，明确警告，避免用户
  // 以为真的连上了远程后端、出了问题却往后端排查。
  if (info.raw.length > 0 && info.source !== 'same-origin' && info.base !== window.location.origin) {
    console.warn(
      `[Wexora] ?${info.source === 'url-param' ? 'url' : 'host'}=${info.raw} 仅用于展示连接信息；` +
      '当前客户端未装配跨 origin transport，实际 API 仍走 location.origin。',
    )
  }
}

// ---------------------------------------------------------------------------
// 2. client bundle 装配（顺序 = README 的 dsh.client.inject 拓扑）
// ---------------------------------------------------------------------------

export interface ClientPluginDescriptor {
  id: string
  inject: readonly string[]
  load: () => Promise<unknown>
}

/**
 * 依赖顺序（取自各包 lib/client.js 的 `const inject = [...]`）：
 *   modules            inject: []                                  先于 loader
 *   connection         inject: []                                  提供 ctx.connection
 *   runtime            inject: [connection, typert, remote, remote.commands]
 *   locale             inject: [slots, connection, remote, settingsScope]
 *   ui-theme           inject: [slots, locale, connection, remote, settingsScope]
 *   hmr                inject: [loader, modules]
 *   cordis-client-runner 声明 remote.dynamic（README：namespace 就绪前挂起）
 *
 * 注意：这些 `/client` 入口是 Host 以 classic script 下发的 bundle，import 时会
 * 调用 window.__ModuleLoader__.load() 注册 factory；必须先 installWexoraGlobals()。
 */
export const CLIENT_PLUGINS: readonly ClientPluginDescriptor[] = [
  {
    id: '@deepseek-ai/dsh-client-modules',
    inject: [],
    load: () => import('@deepseek-ai/dsh-client-modules/client'),
  },
  {
    id: '@deepseek-ai/dsh-client-connection',
    inject: [],
    load: () => import('@deepseek-ai/dsh-client-connection/client'),
  },
  {
    id: '@deepseek-ai/dsh-client-runtime',
    inject: ['connection', 'typert', 'remote', 'remote.commands'],
    load: () => import('@deepseek-ai/dsh-client-runtime/client'),
  },
  {
    id: '@deepseek-ai/dsh-client-locale',
    inject: ['slots', 'connection', 'remote', 'settingsScope'],
    load: () => import('@deepseek-ai/dsh-client-locale/client'),
  },
  {
    id: '@deepseek-ai/dsh-client-ui-theme',
    inject: ['slots', 'locale', 'connection', 'remote', 'settingsScope'],
    load: () => import('@deepseek-ai/dsh-client-ui-theme/client'),
  },
  // U-10：HMR 仅在 dev 装配；生产构建 import.meta.env.DEV 被静态替换为 false，
  // Rollup 死代码消除整段动态 import，dsh-client-hmr 不进生产包、不再周期连 /plugins/events。
  ...(import.meta.env.DEV
    ? [
        {
          id: '@deepseek-ai/dsh-client-hmr',
          inject: ['loader', 'modules'],
          load: () => import('@deepseek-ai/dsh-client-hmr/client'),
        },
      ]
    : []),
  {
    id: '@deepseek-ai/dsh-cordis-client-runner',
    inject: ['remote.dynamic'],
    load: () => import('@deepseek-ai/dsh-cordis-client-runner/client'),
  },
]

export interface WexoraBootResult {
  ctx: Context
  connection: WexoraConnectionInfo
  loaded: string[]
  failed: { id: string; message: string }[]
  registered: string[]
}

let bootPromise: Promise<WexoraBootResult> | undefined

/** 幂等地装配一次 cordis 客户端（StrictMode 下安全）。 */
export function bootWexoraClient(): Promise<WexoraBootResult> {
  if (bootPromise !== undefined) return bootPromise
  bootPromise = (async () => {
    const connection = resolveConnection()
    installWexoraGlobals(connection)

    // 真实的 cordis 根 context —— 客户端插件树的容器。
    const ctx = new Context()
    ctx.provide('connection', {
      state: 'offline',
      apiBase: connection.apiBase,
      muxUrl: connection.muxUrl,
      hostEventsUrl: connection.hostEventsUrl,
    })

    const loaded: string[] = []
    const failed: { id: string; message: string }[] = []
    for (const plugin of CLIENT_PLUGINS) {
      try {
        await plugin.load()
        loaded.push(plugin.id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failed.push({ id: plugin.id, message })
        console.error(`[wexora] client bundle ${plugin.id} 加载失败:`, error)
      }
    }

    const registered = (window.__ModuleLoader__?.__registrations ?? []).map((row) => row.id)
    return { ctx, connection, loaded, failed, registered }
  })()
  return bootPromise
}

// ---------------------------------------------------------------------------
// 3. 外壳 UI（即使插件激活失败也能显示）
// ---------------------------------------------------------------------------

type BootState =
  | { phase: 'booting' }
  | { phase: 'ready'; result: WexoraBootResult }
  | { phase: 'error'; message: string }

const S: React.CSSProperties = {
  font: '13px/1.65 system-ui, "Segoe UI", sans-serif',
  color: '#d7dde8',
}

/**
 * 客户端外壳组件。由主会话接入 App.tsx / main.tsx（本子任务无权改动）。
 */
export function WexoraClientBootstrap(): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const [state, setState] = useState<BootState>({ phase: 'booting' })
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    bootWexoraClient().then(
      (result) => { if (alive.current) setState({ phase: 'ready', result }) },
      (error) => {
        if (alive.current) {
          setState({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
        }
      },
    )
    return () => { alive.current = false }
  }, [])

  if (state.phase === 'booting') return <Shell><p style={S}>{tUi('bootstrappingCordisClient')}</p></Shell>
  if (state.phase === 'error') return <Shell><p style={{ ...S, color: '#ff9d9d' }}>{tUi('bootstrapFailed')}{state.message}</p></Shell>

  const { connection, loaded, failed, registered } = state.result
  return (
    <Shell>
      <header style={{ marginBottom: 18 }}>
        <h1 style={{ margin: 0, fontSize: 20, fontWeight: 650, color: '#f2f5fa' }}>
          {tUi('clientRuntime')}</h1>
        <p style={{ margin: '6px 0 0', color: '#8c98ab' }}>
          {tUi('cordisClientShellRenderedOffline')}</p>
      </header>

      <Card title={tUi('connectionResolution')}>
        <Row label={tUi('source')} value={sourceLabel(connection.source)} />
        <Row label={tUi('hostOrigin')} value={connection.base} mono />
        <Row label="HTTP RPC" value={`POST ${connection.apiBase}/<method>`} mono />
        <Row label={tUi('downstreamMux')} value={connection.muxUrl} mono />
        <Row label={tUi('downstreamHost')} value={connection.hostEventsUrl} mono />
      </Card>

      <Card title={tUi('loadedClientBundlesP0P1', { p0: (loaded.length), p1: (CLIENT_PLUGINS.length) })}>
        <ol style={{ margin: 0, paddingLeft: 20, color: '#aab6c8' }}>
          {CLIENT_PLUGINS.map((plugin) => {
            const ok = loaded.includes(plugin.id)
            const bad = failed.find((f) => f.id === plugin.id)
            return (
              <li key={plugin.id} style={{ marginBottom: 6 }}>
                <span style={{ color: ok ? '#7ee2a8' : '#ff9d9d' }}>{ok ? '●' : '○'}</span>{' '}
                {plugin.id}
                <div style={{ color: '#6f7c90', fontSize: 12 }}>
                  inject: [{plugin.inject.join(', ') || '—'}]
                  {bad !== undefined ? ` · ${bad.message}` : ''}
                </div>
              </li>
            )
          })}
        </ol>
        <p style={{ ...S, color: '#6f7c90', marginBottom: 0 }}>
          {tUi('registeredInModuleFacade')}{' '}{registered.length} {tUi('factories')}{registered.join(', ') || tUi('none')}）。
        </p>
      </Card>

      <Card title={tUi('howToConnectToA')}>
        <p style={{ ...S, marginTop: 0 }}>
          {tUi('thisPageDoesNotHave')}{' '}<code>window.__DSH_BOOT__</code> {tUi('soOnlyTheShellIs')}</p>
        <pre style={{
          margin: 0, padding: 12, borderRadius: 8, background: '#111722',
          color: '#c9d6ea', overflowX: 'auto', fontSize: 12,
        }}>
{`# 外部宿主 CLI（host + 静态前端 + /api）
dsh web --host 127.0.0.1 --port 8000

# 或把本页指向一个已有 host 的 origin：
${window.location.pathname}?host=ws://127.0.0.1:8000`}
        </pre>
        <p style={{ ...S, color: '#6f7c90', marginBottom: 0 }}>
          {tUi('protocolUnaryCallsGoOver')}{' '}<code>POST /api/&lt;method&gt;</code>{tUi('jsonRpcEnvelopesDownstreamUses')}{' '}<code>/api/events.mux</code> {tUi('and')}<code> /api/events.host</code>{tUi('readyRequiresBothSocketsTo')}<code> host.describe</code> {tUi('toSucceed')}</p>
      </Card>
    </Shell>
  )
}

/** 命令式挂载入口，供 main.tsx / App.tsx 接入。 */
export function mountWexoraBootstrap(container: HTMLElement): void {
  ReactDOM.createRoot(container).render(<WexoraClientBootstrap />)
}

function sourceLabel(source: ConnectionSource): string {
  if (source === 'url-param') return '?url= 覆盖'
  if (source === 'host-param') return '?host= 覆盖'
  return '同源 window.location'
}

function Shell(props: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div style={{
      minHeight: '100vh', boxSizing: 'border-box', padding: '32px 24px',
      background: 'radial-gradient(1200px 600px at 50% -10%, #1d2740, #0d1220 60%)',
      ...S,
    }}>
      <div style={{ maxWidth: 860, margin: '0 auto' }}>{props.children}</div>
    </div>
  )
}

function Card(props: { title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section style={{
      marginBottom: 16, padding: 16, borderRadius: 12,
      background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)',
    }}>
      <h2 style={{ margin: '0 0 10px', fontSize: 14, fontWeight: 600, color: '#cdd7e8' }}>
        {props.title}
      </h2>
      {props.children}
    </section>
  )
}

function Row(props: { label: string; value: string; mono?: boolean }): React.JSX.Element {
  return (
    <div style={{ display: 'flex', gap: 12, marginBottom: 4 }}>
      <span style={{ minWidth: 92, color: '#8c98ab' }}>{props.label}</span>
      <span style={{
        color: '#dbe4f2', wordBreak: 'break-all',
        fontFamily: props.mono ? 'ui-monospace, SFMono-Regular, Consolas, monospace' : undefined,
      }}>{props.value}</span>
    </div>
  )
}
