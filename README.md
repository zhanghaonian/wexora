# Wexora

Wexora（slogan **抵达未至之境**）是一个跑在本地的智能体工作台：
Electron 壳 + React 前端 + cordis 客户端，界面与交互对齐 Wexora 桌面版的形态。
它把「对话 / 工具调用 / 工作区」这类能力装进一个独立的 Windows 应用，本地优先，
界面加载走壳内置的静态服务，不依赖外部站点。

## 与客户端框架 / alpha / server 的关系

- **客户端框架**（源码在全局 npm 的 `@deepseek-ai/dsh`）：Wexora 壳与客户端骨架的
  技术来源。Wexora 的 cordis 客户端直接复用它的 `@deepseek-ai/dsh-client-*` 插件，
  主题、侧栏、会话渲染、事件词汇（`turn/start` · `assistant/chunk` · `tool/call` …）
  都按它的规范对齐。
- **server**（本仓库 `server/`，TypeScript）：**当前的后端**。它实现同一套 RPC 契约
  （`POST /api/<method>` + `GET /api/events.mux` / `events.host`），前端不改一行即可连接。
  对话、模型清单、工具循环等语义参照 alpha，但一律用该 RPC 的 wire 形状表达。
- **alpha**（`D:\alpha`，FastAPI + SSE）：后端的参照实现。`server/` 的 LLM 适配、
  内联 `<think>` 拆分、工具参数救回、瞬态重试等做法来自它。壳仍保留「复用 alpha」
  的探测作为兜底，但**默认会拉起 `server/`**（它才说同一套 RPC）。

三者关系一句话：**客户端框架提供壳与骨架，alpha 提供后端语义，server 是落地后的后端。**

## 目录结构

```
Wexora/
├─ src/                  React 前端（基座 / 客户端装配）
│  ├─ brand/             品牌常量与 token：index.ts（Wexora / 抵达未至之境 / BRAND_LOGO）、tokens.css（--wx-*）
│  ├─ assets/logo.png    品牌源图（去背 PNG，2048×2048；public/logo-mark-{256,512}.png 供启动页用）
│  ├─ app/               应用根组件
│  ├─ client/            cordis 客户端装配（bootstrap.tsx）
│  ├─ cordis/            alpha REST/SSE -> 服务端 的桥接契约（历史遗留，见下）
│  ├─ features/
│  │  ├─ chat/           对话域装配（名册 / 模块系统 / boot / 启动页摘除）
│  │  ├─ topbar/         顶部应用栏（应用 / 编辑菜单 + 刷新 / 更多）
│  │  ├─ models/         模型设置：提供方卡片 + 密钥 + 获取可用模型
│  │  ├─ plugins/        「插件」/「插件市场」页面内容
│  │  ├─ mcp-skills/     「MCP 与技能」页面内容（MCP 服务器 + 本地技能目录）
│  │  ├─ pages/          把上面两个页面挂到布局的对话区（shell.overlay）
│  │  ├─ sidebar-nav/    侧栏「插件 / 插件市场 / MCP 与技能」入口（工作区上方）
│  │  └─ onboarding/     首次启动引导弹框
│  └─ main.tsx           前端入口
├─ server/               Wexora 自研后端（RPC 风格，当前宿主）
│  ├─ src/               TypeScript 源码（services / rpc / llm / tools / workflow / mcp）
│  ├─ dist/              编译产物（tsc）
│  └─ scripts/           mock-llm.mjs（假端点）/ verify.mjs / verify-shapes.mjs / test-chat.mjs
├─ shell/                Electron 壳（只读，由壳一侧维护）
│  ├─ src/               壳 TS 源码（main.ts / preload.ts / brand.ts / menu.ts）
│  ├─ dist/              编译产物（main.js / preload.js），由 build:shell 生成
│  └─ assets/            app.ico（Windows 图标）、logo.png（窗口 / 托盘）
├─ scripts/
│  ├─ make-icon.mjs       从 src/assets/logo.png 生成 shell/assets/app.ico
│  ├─ build-exe.ps1       Windows 打包脚本
│  ├─ verify.mjs         打包输入完整性校验
│  ├─ run-wexora-server.mjs  拉起自研后端（开发用）
│  └─ run-alpha-backend.mjs  拉起 alpha 后端（对照用）
├─ web/                  vite 构建产物（React -> web/）
├─ index.html            vite 入口
└─ vite.config.ts        base 固定 /static/，产物输出到 web/
```

## 快速开始

先装依赖（Node 18+，建议 20+）：

```powershell
npm install
```

开发模式（同时起 vite dev server 与 Electron 壳，端口 5273）：

```powershell
npm run dev
```

只跑后端（另开一个终端，壳会复用 8000 上已在跑的它）：

```powershell
npm run dev:server
```

构建（server -> web -> shell）：

```powershell
npm run build
```

打 Windows 包（构建 + 图标 + electron-builder NSIS）：

```powershell
npm run dist
# 等价于
powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1
```

只解包、不做安装包（更快，用于验证产物）：

```powershell
npm run pack
# 等价于
powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1 -Dir
```

## 启动体验与顶部栏

- **启动页**：`index.html` 内联 splash（logo + 「Wexora」+「抵达未至之境」+ 进度条 +
  状态行），HTML 一解析就可见，不等 JS；与 `#root` 平级，React 挂载不会提前摘掉它。
- **启动提速**：`app.whenReady` 里先起本地静态服务并建窗，**后端解析放后台并行**
  （`resolveBackendWithNotify`）。点击 exe 后几乎立刻看到启动页，宿主就绪后通过
  `wexora:backend-ready` 通知前端。启动页在「对话域装配完成」且「后端解析结束」后摘除，
  另有 25s 兜底；失败时状态行提示可重试（`wexora:retry-backend`）。
- **顶部应用栏**（`src/features/topbar`）：只有一条 40px caption 区 ——
  「应用」「编辑」两个原生菜单（`shell/src/menu.ts`，`wexora:menu` / `wexora:command`）。
  刷新界面 / 打开设置 / 重新启动 / 关于Wexora / 退出都在「应用」菜单里，
  顶栏不再单绘图标按钮（与桌面版一致）。
- **引导弹框**：启动页摘掉后，首次运行弹一次。样式按 `Downloads/智能体引导弹框样式设计 (1).png`
  （卡片结构）与 `智能体引导弹框样式设计.png`（蓝紫流线背景，已落为 `public/onboarding-bg.jpg`）实现；
  「已看过」标记存主进程 userData（`wexora-state.json`）—— 不能放 localStorage，
  壳的静态服务端口每次启动都变，origin 跟着变，标记存不住。
- **侧栏入口**（`src/features/sidebar-nav`）：桌面版 0.2.3 侧栏有 `sidebar.panellist` 放
  「插件 / 插件市场 / MCP 与技能」，0.1.1-rc.2 没有对应插槽，所以这里把这三个入口作为真实
  flex 子节点插到 `regionArea`（工作区）之前，自动把工作区往下挤；框架的 React 重渲染可能
  丢掉外来节点，用 MutationObserver 兜底重插（与品牌注入同一手法）。侧栏折叠时整组隐藏。
- **插件 / 插件市场**（`src/features/plugins` + `src/features/pages`）：按桌面版的形态，
  这两个页面**只在侧栏工作区上方出现**，不进设置弹框。点击入口后内容直接落在
  **左侧栏右边的对话区**（量布局 centerCol 的实测量盒，侧栏与详情列仍在），
  没有额外的页面外壳 —— 没有「← 返回」页头、没有居中限宽，页标题 / 刷新等由各页自己画。
  再点一次当前入口、或点「新建会话」，回到对话。
  - 「插件」页：页头「插件 / 安装、启用和配置插件」+ 右侧「刷新」「+ 添加插件」；
    下面是市场源选择、已安装插件、Beta 插件（整页一条流，没有标签页）。
  - 「插件市场」页：页头「插件市场」+ 数据版本 / 刷新 / 申请收录；下面发现 / 主题 /
    收藏 / 已安装 + 搜索 + 分类 pills + 最近收录横滑 + 推荐网格。
  - 文案镜像官方 `pluginManager` / `pluginMarket` 插件的文案。
- **MCP 与技能**（`src/features/mcp-skills` + `src/features/pages`）：侧栏第三个入口，
  位置在「插件市场」下方，形态对齐桌面版的「MCP 与技能」页
  （页标题 + 「MCP 服务器 / 本地技能」两个标签页 + 卡片网格）。同样只在侧栏出现，
  点击后替换右侧对话区，不进设置弹框。
  - 「MCP 服务器」：搜索 + 「＋ 添加 MCP」（手动表单 / JSON 导入两个标签）+ 卡片列表。
    数据走后端 `mcp.*`（`list` / `create` / `update` / `remove` / `test` / `refresh`），
    后端已实现 stdio 与 streamable-http 两种传输；卡片显示连接状态与工具数，点卡片看
    配置并「检测工具」（= `mcp.refresh`，握手后拉 `tools/list`）。
  - 「本地技能」：目录 `<dataDir>/skills`，形态与 Agent Desktop 一致 ——
    `<名字>/SKILL.md` 或平铺的 `<名字>.md`。搜索 + 导入文件夹 / 导入 ZIP /
    打开技能目录；卡片点开后看 SKILL.md 正文，可删除。
    导入由壳侧原生选择器选路径（`window.wexora.pickDirectory` / `pickZipFile`），
    服务端 `skillDir.importDirs` / `importZips` 落盘；ZIP 用内置最小解包器
    （store / deflate，`zlib.inflateRawSync`），不引第三方依赖。
  - 导入的技能**立刻对 agent 可见**：`SkillService` 把该目录并入技能面
    （`list` / `resolveFor` / `buildPrompt` / `listForSession`），与工作区
    `<workspace>/.alpha/skills` 同构，按文件指纹缓存。
  - 浏览器 dev 模式下没有壳桥，导入按钮会提示需要在本机壳内使用（列表 / 读取不受影响）。
  >
  > 0.2.3 的 `ui-plugin-manager` / `ui-plugin-market` 依赖 `pluginManager.*` /
  > `pluginMarket.*` Host 服务，本装配没有对应 host，故按同一视觉与交互自行实现。
  > 现在「安装」是真实的：后端把 npm / GitHub / URL 包下载解压到
  > `<dataDir>/plugins/<id>/`，host 端按框架模型挂载，client 端由 `pluginMarket.bundle`
  > 下发并在浏览器模块系统里物化。
  >
  > host 端支持两种形态：①包自带 cordis 插件入口（`{apply}` / `default.apply` /
  > default 导出的 cordis `Service` 类）；②`dsh.bundle.patch` 的 **完整 patch 语义**
  > （`insert` 追加、按 `id` 覆盖 `config` / `disabled` / `inject`、多层叠加后者覆盖前者），
  > 由 `HostEntryTable` 维护行表，`!!js` 表达式按框架作用域求值（含 `dshHomePath`）。
  > 服务面：`PluginMarketService.bootstrapHostServices()` 把 **dsh-base 的全部宿主服务行**
  > 铺进行表（`llm` / `session` / `agent` / `skills` / `fs` / `settings` / `commands` / …，
  > 依赖未就绪的行多轮重试），另加 cordis `loader` 与 `webServer`（HTTP / upgrade 路由注册）
  > 以及 `tools` / `events` / `logger`。打包态（Electron 内置 Node）实测 80 行全部挂载。
- **设置页**：`模型` 来自官方包 `@deepseek-ai/dsh-client-ui-settings-models`；
  `Agent 预设` 同为官方包；`通用设置` 由本装配的 `SettingsShell` 提供外壳。
  **没有**「插件 / 插件市场」分区。
- **模型设置**：官方页通过 `connection.api.<命名空间>(对象负载)` 调 host，而
  `dsh-client-connection@0.1.1-rc.2` 没有这个门面，因此
  `src/features/models/connection-api.ts` 把 `connection.rpc.call('/api', method, payload)`
  包成官方签名（settings / credentials / llm / models / agentPresets）。
  「获取可用模型」按 `表单 baseURL → 该 route 已配置的 baseURL → 内置目录默认端点`
  的顺序解析端点，并自动带上已保存的凭据 —— 内置 route 不填地址也能发现；
  发现支持 openai-completions / openai-responses / anthropic-messages / ollama。
  > `src/features/models/` 下另有一份未启用的同形实现（`ModelsSection` /
  > `ProviderEditor` / `store`），不进名册，仅作参考。
- **顶栏的 PTC 模式 chip 与「对话 / Agent Bridge」tabs**：那是桌面版 0.2.3 的
  `dsh-client-ui-conversation` 会话头，本装配锁在 0.1.1-rc.2（`dsh-client-runtime`
  最高只到该版本），该组件在 hero / 新会话态不渲染，因此没有自绘假控件。要对齐这两条，
  需要整体升级客户端栈（含 host）。

跑打包后的 exe：

```powershell
npx electron .          # 开发态（源码 + 本地 web/）
```

## 后端与环境变量

壳内置一个本地静态服务（随机端口）来加载 `web/`，并把 `/api/*` 反代到后端。
后端解析顺序：`WEXORA_NO_BACKEND=1` → 复用自研后端 → 拉起自研后端 →
复用外部宿主 → 复用 alpha → 拉起外部宿主 → 离线。**自研后端优先**：对话 / 模型清单 /
插件市场这些域是它实现的，外部宿主与 alpha 都不说同一套 RPC。

| 变量 | 说明 |
| --- | --- |
| `WEXORA_SERVER_PORT` | 指定自研后端端口（默认探测 8000，靠 `/api/health` 的 `service: wexora-server` 确认身份）。`scripts/run-wexora-server.mjs` 用它选端口。 |
| `WEXORA_ALPHA_PORT` | 指定 alpha 后端的端口（默认探测 8000 / 8100 / 8765）。`scripts/run-alpha-backend.mjs` 用它选端口。 |
| `WEXORA_HOST_PORT` | 指定外部宿主的端口（默认探测 8123 / 3000 / 8080 / 5173，并校验页面含 `__ModuleLoader__` 以确认是外部宿主）。 |
| `WEXORA_NO_BACKEND` | 设为 `1` 时跳过一切后端解析，界面进入离线态（`/api/*` 返回 503）。 |
| `WEXORA_SHOT` | 设为图片路径时，窗口就绪后自动截图并退出（用于验证 UI）。 |
| `WEXORA_ALPHA_ROOT` | alpha 根目录（开发脚本用，默认 `..\alpha`）。 |
| `WEXORA_DSH_BIN` | 覆盖外部宿主可执行文件路径。 |

后端自身的端口 / 数据目录：

| 变量 | 说明 |
| --- | --- |
| `WEXORA_SERVER_PORT` | 自研后端监听端口（默认 8000）。 |
| `WEXORA_SERVER_HOST` | 监听地址（默认 127.0.0.1）。 |
| `WEXORA_SERVER_DATA` | 数据目录（默认 `server/data`，存在时；否则 `~/.wexora-server/data`）。 |
| `WEXORA_SERVER_TOKEN` | 可选的本机 RPC token。设置后除 `/api/health` 外的 `/api/*` 要求 `Authorization: Bearer <token>`；壳拉起后端时会自动生成并注入。 |

开发期单独拉后端做连通性冒烟：

```powershell
npm run dev:server            # 起自研后端
npm run server:verify         # RPC 冒烟（45 项）
node server/scripts/verify-shapes.mjs   # 用真实客户端校验返回形状（43 项）
node server/scripts/test-chat.mjs       # 假端点上跑完整对话链（含工具循环）
```

## 打包产物说明

`scripts/build-exe.ps1` 流程：前置检查 node/npm → （非 `-SkipWeb`）`npm run build` →
确认 `shell/dist/main.js`、`shell/dist/preload.js`、`server/dist/index.js` →
`node scripts/make-icon.mjs` → 校验 `web/index.html` 与 `shell/assets/app.ico` →
校验 `package.json` 的 `main` 入口 → `npx electron-builder --win`（`-Dir` 时加 `--dir`）→
打印产物路径与体积。

| 产物 | 路径 |
| --- | --- |
| 解包目录（含 exe） | `dist/win-unpacked/Wexora.exe` |
| NSIS 安装包 | `dist/Wexora Setup <version>.exe` |

打包内容：`web/**`、`shell/dist/**`、`server/dist/**` 与 `server/package.json` 进 asar
（壳会把 `server/dist/index.js` 拉起来当宿主）；`shell/assets` 作为 `extraResources`
放到 `resources/assets`（窗口 / 托盘图标运行时读取，不进 asar）。用户可写数据不放包里。

原生程序（`npm` / `node` / `npx`）统一在 `$ErrorActionPreference = 'Continue'` 下执行、
只看 `$LASTEXITCODE`，并把 stderr 合并进 stdout —— 避免 PowerShell 5.1 把子进程的
普通 stderr 提示包装成 `NativeCommandError` 而误判为失败。

常用参数：

| 参数 | 作用 |
| --- | --- |
| `-SkipWeb` | 跳过 `npm run build`，沿用现有 `web/` 与 `shell/dist/` |
| `-SkipShell` | 跳过 `shell/dist` 产物存在性校验 |
| `-Dir` | 只解包（`electron-builder --dir`），不构建 NSIS 安装包 |

## 代码签名与供应链检查

未签名 exe 会被 Windows SmartScreen 拦截。打包后可用 OV/EV 证书签名：

```powershell
# 方式一：显式证书
npm run sign -- -CertPath .\wexora.pfx -CertPassword $env:CSC_KEY_PASSWORD

# 方式二：electron-builder 同款环境变量
$env:CSC_LINK = ".\wexora.pfx"
$env:CSC_KEY_PASSWORD = "..."
npm run sign

# 校验
npm run verify:signature
```

`sign-exe.ps1` 会签 `Wexora.exe`（Rust 启动器）与 `Wexora-core.exe`（Electron 主程序），
默认时间戳 `http://timestamp.digicert.com`。没有 Windows SDK 时脚本会明确报错，
不会静默跳过。

本机测试可先生成自签名证书（**SmartScreen 仍会拦截，仅用于验证签名链路**）：

```powershell
npm run selfsign
npm run sign -- -CertPath dist\wexora-selfsigned.pfx -CertPassword wexora-local
```

依赖漏洞检查：

```bash
npm run sca                 # high/critical 退出码 1，报告写 dist/sca-report.json
node scripts/sca.mjs --allow-high   # 只报告不失败
```

## 常见问题

**图标不更新**
`shell/assets/app.ico` 是生成物（`.gitignore` 里已忽略），改 logo 后必须重跑
`node scripts/make-icon.mjs`（或整个打包脚本）。Windows 会缓存 exe 图标，
换图标后若资源管理器仍显示旧图：重建图标缓存（`ie4uinit.exe -show` 或重启）。
`make-icon.mjs` 优先用 Pillow（`<repo>/.venv` 或 `..\alpha\.venv`），
两者都没有时回退 `png2icons`（需 `npm i -D png2icons`）。

**端口占用**
壳的静态服务用随机端口，一般不冲突；冲突通常发生在探测/复用后端时。
用 `WEXORA_ALPHA_PORT` / `WEXORA_HOST_PORT` 显式指定，或先停掉占用端口的进程
（`netstat -ano | findstr :8000` 找到 PID 后结束）。

**缺 WebView2**
Electron 在 Windows 上依赖系统自带的 Edge WebView2。缺失时安装
[Evergreen WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)，
或改用系统已装的稳定版。

**前端 404 / 白屏**
`vite.config.ts` 的 `base` 固定为 `/static/`，壳的静态服务按 `/static/*` 映射到 `web/*`。
若 `web/` 不存在或 `web/index.html` 缺失，先跑 `npm run build:web`；
若 `web/index.html` 里引用了不存在的资源，检查是否误改了 `base`。
也可用 `node scripts/verify.mjs` 一次性检查打包输入是否齐全。

**打包报 `Application entry file "shell\main.js" ... does not exist`**
`package.json` 的 `main` 还指向源码态的旧入口 `shell/main.js`，而壳的编译产物在
`shell/dist/main.js`（`shell/main.js` 是 `.gitignore` 里的遗留产物，新检出不存在）。
打包脚本会提前拦下这个漂移并给出提示。修法：把 `package.json` 的 `main` 改成
`shell/dist/main.js`，然后重跑。

**`electron-builder` 下载失败**
首次打包会下载 Electron / winCodeSign 二进制。网络受限时重试，或设置镜像：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
```

**`dist/win-unpacked` 被占用**
打包前关闭正在运行的 Wexora（含系统托盘实例），否则 electron-builder 无法覆盖产物。