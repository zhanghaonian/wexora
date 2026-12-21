# 对话域装配（`src/features/chat`）

把对话域 UI **原样**接进 Wexora：不重写 UI，只补齐浏览器装配里
Host 侧拥有的那半段（`__DSH_BOOT__` 图 + 模块系统 `create()` + entry 应用），
再把框架自己的 `uiRenderer` 挂到 React 容器上。

## 交付物

| 文件 | 作用 |
| --- | --- |
| `roster.ts` | 对话域 client bundle 名册（27 条），顺序 = 包依赖拓扑；每条含 `id` / 服务级 `inject` / `immediately` / `load()` |
| `module-system.ts` | 把 `src/client/bootstrap.tsx` 的 queue 门面补齐成框架 Host 的引导门面，物化 `ClientModuleSystem`，并组成 `__DSH_BOOT__` 图 |
| `static-modules.ts` | 平台模块种子（react / react-dom / cordis / ui-slots / ui-primitives），与 dsh-client-web 的 `PLATFORM_MODULES` 一致 |
| `boot.ts` | 装配主流程：`bootWexoraClient()` → 注册 UI bundle → 物化模块系统 → 逐个 `ctx.plugin` → 等 `uiRenderer` → `mount()` |
| `ChatDomain.tsx` | React 根：挂载点 + 装配状态/失败提示 + 品牌 seam |
| `brand.tsx` | 品牌 seam（logo 占位，A5 接入） |
| `cordis.patch.yml` | 与 dsh-web-app 同形的 `dsh.client` 名册参考层（Host 侧对齐用） |
| `ambient.d.ts` | 临时通配类型声明，仅用于包安装前让 `tsc` 通过 |

## 注册顺序（27 条）

```
modules → connection → typert-registry → api-gateway → api-remotes →
runtime → ui-settings → locale → ui-theme → ui-layout → conversation →
tool → sidebar → workspace → deliverables → plan → user-questions →
jobs → input-trigger → subagent → attachment → message-feedback →
commands → model-selection → permission-presets → reference → skill
```

后 7 个（`message-feedback` / `reference` 等）依赖的 `remote.messageFeedback` /
`remote.fileReferences` / `remote.sessionReferenceResolver` 命名空间只有在 Host
挂载了对应 Remote 贡献时才就绪；缺失时对应插件保持 pending，**不影响对话主界面**
（cordis 的 inject 等待是逐插件的）。

名册边界（有意排除）：

- `@deepseek-ai/dsh-client-hmr` / `@deepseek-ai/dsh-cordis-client-runner`：
  两者 `inject` 都含 `loader`，而本装配走 loader-free 路径，不引入
  `cordis-plugin-loader`。它们仍由 `bootWexoraClient()` 注册进队列，但不进图、不被
  apply（hot-reload 与动态 cordis 插件不是对话域必需）。
- `@deepseek-ai/dsh-client-ui-primitives` / `@deepseek-ai/dsh-client-ui-slots`：
  没有 `./client`、没有 `dsh.client`，是纯 ESM 静态库，由 `static-modules.ts`
  播进平台种子，不作为 entry。
- `@deepseek-ai/dsh-client-ui-brand-official`：品牌由 A5 负责，本域只留
  `brand.tsx` seam，不注册官方品牌 occupant。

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

## 阻塞项（A1 / 主会话）

1. **缺包**（本机 `node_modules` 未安装；`npm view` 确认都在 npm 上）：
   ```
   @deepseek-ai/dsh-typert-registry      @deepseek-ai/dsh-api-gateway
   @deepseek-ai/dsh-api-remotes          @deepseek-ai/dsh-client-ui-settings
   @deepseek-ai/dsh-client-ui-layout      @deepseek-ai/dsh-client-ui-conversation
   @deepseek-ai/dsh-client-ui-tool        @deepseek-ai/dsh-client-ui-sidebar
   @deepseek-ai/dsh-client-ui-workspace   @deepseek-ai/dsh-client-ui-deliverables
   @deepseek-ai/dsh-client-ui-plan        @deepseek-ai/dsh-client-ui-user-questions
   @deepseek-ai/dsh-client-ui-jobs        @deepseek-ai/dsh-client-ui-input-trigger
   @deepseek-ai/dsh-client-ui-subagent    @deepseek-ai/dsh-client-ui-attachment
   @deepseek-ai/dsh-client-ui-message-feedback
   @deepseek-ai/dsh-client-ui-commands    @deepseek-ai/dsh-client-ui-model-selection
   @deepseek-ai/dsh-client-ui-permission-presets
   @deepseek-ai/dsh-client-ui-reference    @deepseek-ai/dsh-client-ui-skill
   @deepseek-ai/dsh-client-ui-slots       @deepseek-ai/dsh-client-ui-primitives
   ```
   （`cordis-plugin-loader` 仅在走 canonical `AppWebEntry` 路径时才需要，本装配不 import。）
   约束：未运行 `npm install`，未改 `package.json`。
2. **接线**：`ChatDomain` 目前没有进入应用根。主会话在 `src/app/App.tsx` 或
   `src/main.tsx` 里 `import { ChatDomain } from '@/features/chat'` 并渲染即可。
   在接线之前，`vite build` 不会打包本目录（见下方验收说明）。
3. **连接协议**：`bootWexoraClient()` 已推导 `POST /api/<method>` 与
   `ws(s):///api/events.mux`、`ws(s):///api/events.host`。壳的 `/api` 代理必须
   同时转发 HTTP 与 WebSocket upgrade（壳侧核对）。

## 验收结果

- `npx tsc --noEmit`：**通过**（2026-12-14）。靠 `ambient.d.ts` 的通配声明兜住
  未安装的 `./client` 子路径与两个静态 UI 库；包安装后真实类型优先，可删该文件。
- `npx vite build`：**通过**，但**尚未覆盖本目录**——`ChatDomain` 还没接进
  `App.tsx`，构建图里没有它（`✓ 26 modules transformed`）。
  作为反证，用临时 probe 配置把 `ChatDomain` 拉进构建图后，Build 立刻失败于：
  ```
  [vite]: Rollup failed to resolve import "@deepseek-ai/dsh-client-ui-slots"
  from "D:/Wexora/src/features/chat/static-modules.ts".
  ```
  即：接线后、装包前必然失败；包装齐后应通过。probe 文件已删除。

## 已知风险 / 下一步

- 其它域（deliverables / plan / subagent / reference 等）的界面依赖各自宿主能力；
  某域 Host 能力缺失时对应插件 pending，主对话不受影响。
- 品牌：`brand.tsx` 是占位（`/static/logo.png`）。A5 的 `@/brand` 就绪后，把
  `BRAND_LOGO_SRC` / `BRAND_NAME` 指过去。
- `bootChatDomain()` 幂等；`ChatDomain` 的卸载只摘 renderer，模块系统与
  cordis Context 存活到页面级 `dispose()`。
