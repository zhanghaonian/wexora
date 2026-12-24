# 对话域装配（`src/features/chat`）

把对话域 UI **原样**接进 Wexora：不重写 UI，只补齐浏览器装配里
Host 侧拥有的那半段（`__DSH_BOOT__` 图 + 模块系统 `create()` + entry 应用），
再把框架自己的 `uiRenderer` 挂到 React 容器上。

## 交付物

| 文件 | 作用 |
| --- | --- |
| `roster.ts` | 对话域 client bundle 名册（57 条：40 个官方 dsh entry + 17 个 `@wexora/*` 自有插件），顺序 = 包依赖拓扑；每条含 `id` / 服务级 `inject` / `immediately` / `load()` |
| `module-system.ts` | 把 `src/client/bootstrap.tsx` 的 queue 门面补齐成框架 Host 的引导门面，物化 `ClientModuleSystem`，并组成 `__DSH_BOOT__` 图 |
| `static-modules.ts` | 平台模块种子（react / react-dom / cordis / ui-slots / ui-primitives），与 dsh-client-web 的 `PLATFORM_MODULES` 一致 |
| `boot.ts` | 装配主流程：`bootWexoraClient()` → 注册 UI bundle → 物化模块系统 → 逐个 `ctx.plugin` → 等 `uiRenderer` → `mount()` |
| `ChatDomain.tsx` | React 根：挂载点 + 装配状态/失败提示 + 品牌 seam |
| `brand.tsx` | 品牌 seam（logo 占位，A5 接入） |
| `cordis.patch.yml` | 与 dsh-web-app 同形的 `dsh.client` 名册参考层（Host 侧对齐用） |
| `ambient.d.ts` | 临时通配类型声明，仅用于包安装前让 `tsc` 通过 |

## 注册顺序（57 条）

```
modules → connection → typert-registry → api-gateway → api-remotes →
connection-api → runtime → ui-settings → locale → ui-theme → ui-layout →
pages → ui-renderer → ui-conversation → chat-chrome → attachment-paste →
preview → ui-tool → process-group → access-mode → template-dock →
menu-direction → deliverable-card → preset-button → ui-cordis →
ui-sidebar → ui-workspace → chat-workspace → onboarding →
ui-deliverables → ui-plan → ui-user-questions → ui-jobs → input-trigger →
ui-subagent → ui-attachment → message-feedback → commands →
model-selection → settings-general → settings-models → agent-preset →
permission-presets → goal → trajectory → workflow-run → settings-plugins →
settings-plugin-inventory → brand-official → directory-picker-browse →
directory-picker-native → agent → ui-plugins → mcp-skills → bots →
reference → skill
```

名册尾部（`message-feedback` / `reference` / `skill` 等）依赖的
`remote.messageFeedback` / `remote.fileReferences` /
`remote.sessionReferenceResolver` 命名空间只有在 Host 挂载了对应 Remote
贡献时才就绪；缺失时对应插件保持 pending，**不影响对话主界面**
（cordis 的 inject 等待是逐插件的）。

名册边界（不在 `UI_CLIENT_PLUGINS` 里，但各有既定接线）：

- `@deepseek-ai/dsh-client-hmr`：`inject` 含 `loader`，而本装配走 loader-free
  路径，不引入 `cordis-plugin-loader`。它不进对话域名册，由
  `src/client/bootstrap.tsx` 的 `CLIENT_PLUGINS` 在 dev 下注册，仅用于
  hot-reload。
- `@deepseek-ai/dsh-client-ui-primitives` / `@deepseek-ai/dsh-client-ui-slots`：
  没有 `./client`、没有 `dsh.client`，是纯 ESM 静态库，由 `static-modules.ts`
  播进 `STATIC_PLATFORM_MODULES`，不作为 entry。
- `@deepseek-ai/dsh-client-web`：框架内核（`AppWebEntry` + plugin loader），
  Wexora 走 loader-free 的自有 `src/client/bootstrap.tsx`，不把它当 entry。
- `@deepseek-ai/dsh-cordis-client-runner`：动态 cordis 插件运行器，对话域不需要，
  有意排除。

以上 4 类之外，9 个官方 UI bundle（permission-presets / goal / trajectory /
workflow-run / settings-plugins / settings-plugin-inventory / brand-official /
directory-picker-browse / directory-picker-native）已全部进入名册。

## 为什么不用 `AppWebEntry` / `cordis-plugin-loader`

框架自己的 `dsh-client-web` 通过 `AppWebEntry` 完成同样的事，但它静态 import
`@deepseek-ai/cordis-plugin-loader`，而该包 `import { createRequire } from "node:module"`。
Vite 浏览器构建会把 `node:module` 外部化成 `__vite-browser-external`，该模块
**不导出 `createRequire`**，Rollup 直接报错（实测，见下）。框架自己的构建用
alias + define 绕过了这一点（它的产物里 `node:module` 是抛错桩、`process.versions.node`
是 `"0.0.0"`）。

本装配因此改走 **loader-free** 路径：复用框架的 `ClientModuleSystem`（`@deepseek-ai/dsh-client-modules/client`），
但 entry 应用用 `ctx.plugin()` 直接做，不引入 `cordis-plugin-loader`。这样对话域
不依赖任何 vite 配置改动。

> 若主会话更希望走 canonical 路径，需要在 `vite.config.ts` 加：
> `resolve.alias['node:module']` → 一个抛错桩；`define['process.env.CORDIS_SHARED'] = 'undefined'`、
> `define['process.versions.node'] = '0.0.0'`。本目录的 `boot.ts` 不依赖该改动。

## 历史阻塞项（均已解除）

1. **缺包**：官方 dsh client 包已安装到 `node_modules`（含 9 个新增 UI bundle），
   `npx tsc -p tsconfig.json --noEmit` 通过。
2. **接线**：`ChatDomain` 已进入 `src/app/App.tsx` 并作为应用根渲染。
3. **连接协议**：`bootWexoraClient()` 已推导 `POST /api/<method>` 与
   `ws(s):///api/events.mux`、`ws(s):///api/events.host`。壳的 `/api` 代理必须
   同时转发 HTTP 与 WebSocket upgrade（壳侧核对）。

## 验收结果

- `npx tsc -p tsconfig.json --noEmit`：**通过**（2026-12-24）。官方 dsh
  client 包已安装，`./client` 子路径与静态 UI 库都有真实类型。
- `ChatDomain` 已接进 `src/app/App.tsx`，`vite build` 的构建图包含本目录。

## 已知风险 / 下一步

- 其它域（deliverables / plan / subagent / reference 等）的界面依赖各自宿主能力；
  某域 Host 能力缺失时对应插件 pending，主对话不受影响。
- 品牌：`brand.tsx` 是占位（`/static/logo.png`）。A5 的 `@/brand` 就绪后，把
  `BRAND_LOGO_SRC` / `BRAND_NAME` 指过去。
- `bootChatDomain()` 幂等；`ChatDomain` 的卸载只摘 renderer，模块系统与
  cordis Context 存活到页面级 `dispose()`。
