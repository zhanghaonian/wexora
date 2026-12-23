# 贡献指南

感谢你愿意参与 Wexora。这份文档说明怎么把代码跑起来、怎么验证、以及提交时要注意什么。

---

## 环境要求

| 工具 | 版本 | 用途 |
|---|---|---|
| Node.js | 18+（建议 20+） | 前后端构建 |
| npm | 9+ | 依赖管理 |
| Rust（cargo） | 稳定版 | 打包时编译 `wexora-sandbox.exe`（OS 沙箱辅助进程） |
| Windows | 10 22H2+ | 当前只支持 Windows（`win32-x64`） |

Rust 只在 `npm run dist` / `npm run build:sandbox` 时需要。日常开发（`npm run dev`）
不编译 Rust，直接用仓库里预置的 `shell/launcher/wexora-sandbox.exe`。

---

## 本地开发

```powershell
npm install
npm run dev
```

`npm run dev` 会并行起三件事：

- **前端**（Vite，热更新）
- **后端**（`server/` 的 TypeScript，`tsc --watch`）
- **桌面壳**（Electron）

首次启动会弹出引导；之后可以在「应用 → 打开设置…」里改模型、插件、权限。

### 目录结构

```
server/          后端（RPC 服务）
  src/
    services/    业务域（会话 / 记忆 / 技能 / 工作流 / …）
    tools/       工具注册表与内置工具
    llm/         LLM 协议适配（OpenAI / Anthropic / Gemini / Azure / Bedrock / Ollama）
    mcp/         MCP 客户端（stdio / Streamable HTTP / SSE）
    sandbox/     插件沙箱宿主
    workflow/    工作流引擎
  scripts/       验证脚本（verify-*.mjs）
src/             前端（React + cordis）
  features/      各功能域
  app/           应用根
shell/           Electron 壳（主进程 / preload）
  sandbox-helper/ Rust 写的 OS 沙箱辅助进程
scripts/         构建与检查脚本
docs/            设计文档
```

---

## 验证

### 提交前（pre-commit 自动跑）

```powershell
npm run check
```

四道静态检查：分层边界 / 协议兼容 / 依赖闭包 / 服务端类型。

启用 git 钩子（新 clone 后第一件事）：

```powershell
git config core.hooksPath .githooks
```

### 推送前（pre-push 自动跑）

pre-push 会按改动面跑相关的验证脚本。想手动跑全量：

```powershell
cd server
node scripts/verify-tools.mjs          # 工具面（108 项）
node scripts/verify-agent-extras.mjs   # 计划 / 审批 / 任务 / 目标（85 项）
node scripts/verify-git.mjs            # git 安全网（24 项）
node scripts/verify-audit-chain.mjs    # 审计哈希链（15 项）
node scripts/verify-tool-sandbox.mjs   # 工具执行沙箱（7 项）
node scripts/verify-p1-protocols.mjs   # LLM 协议（21 项）
node scripts/verify-p1-session.mjs     # 会话树 / 预算（10 项）
node scripts/verify-p2-tools.mjs       # P2 工具（31 项）
node scripts/verify-p2-mcp.mjs         # MCP 传输（9 项）
node scripts/verify-p4.mjs             # P4 平台（21 项）
```

需要真后端的脚本（`verify.mjs`、`verify-shapes.mjs`）要先起服务：

```powershell
npm run build:server
node server/dist/index.js            # 默认 127.0.0.1:8000
node server/scripts/verify.mjs http://127.0.0.1:8000
```

### 文档链接

```powershell
npm run docs:check
```

---

## 提交规范

- **一个提交做一件事。** 不要把「修 bug + 重构 + 加功能」混在一起。
- 提交信息用中文，开头是动词：`feat:` / `fix:` / `refactor:` / `docs:` / `test:` / `chore:`。
- 改了后端行为，**必须**在 `server/scripts/` 下补或改对应的 verify 脚本。
- 改了前端，跑 `npx tsc -p tsconfig.json --noEmit`。

### 分支

- `main` 是稳定分支，不要直接推。
- 功能分支：`feat/<简短描述>`
- 修复分支：`fix/<简短描述>`

---

## 架构约定

这几条是硬约束，改之前先想清楚：

1. **UI 与后端语义以 dsh 桌面版为准。** 不要自创形态；优先复用 dsh 已安装但未装配的 bundle。
2. **插件市场走自研 `pluginMarket` + cordis + bundle 下发**，不引入 pnpm/patch 路径。
3. **后端只监听 `127.0.0.1`。** 不要加 CORS，不要暴露到局域网。
4. **工具执行有 OS 沙箱**（`wexora-sandbox.exe`，Job Object）。新增执行类工具时，
   确认它走 `runShell` 而不是自己 `spawn`。
5. **凭据走 `credentials` 域**（AES-256-GCM + DPAPI），不要写进环境变量或配置文件。
6. **审计日志有哈希链**（`audit.verify`）。改动审计写入路径时，保持 `seq` / `prev` / `hash` 语义。

---

## 打包

```powershell
npm run dist       # 完整打包（含签名）
npm run pack       # 只做目录构建（不签名，快）
```

打包流程：

1. `npm run build`（server tsc + vite + shell tsc）
2. 收集后端依赖（`collect:server`）
3. 编译 Rust 启动器与沙箱辅助进程（`build:launcher` / `build:sandbox`）
4. 准备自签名证书
5. `electron-builder --win`

产物在 `dist/` 下。自签名只去掉「未知发布者」，SmartScreen 仍会提示——
这是预期的，正式分发需要买代码签名证书。

### 改完之后必须重新打包

- **后端**：可以单独替换 `resources/server/dist` 后重启，不必重打包。
- **前端**：打在 asar 里，**必须重新打包**才会生效。

---

## 排障

### 启动页一直转圈

看 `%APPDATA%/Wexora/logs/main.log`（或设置页「系统 → 查看日志」）。
常见原因：后端端口被占用、Vite 未就绪、模型未配置。

### 工具调用报 `TOOL_APPROVAL_REQUIRED`

这是正常的审批门。在对话里的审批卡上点「允许」，或在设置页「权限」里把该工具
设为 `allow`。

### 插件加载失败

看日志里的 `[sandbox:...]` 前缀。插件沙箱默认开启（Job Object），
`WEXORA_OS_SANDBOX=0` 可以关掉排查。

---

## 行为准则

- 假设对方是好意。
- 批评代码，不批评人。
- 有分歧时，把权衡写清楚，让维护者做决定。