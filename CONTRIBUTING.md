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

七道静态检查：分层边界 / 协议兼容 / 依赖闭包 / 服务端类型 / 前端类型 / shell 类型。

启用 git 钩子（新 clone 后第一件事）：

```powershell
git config core.hooksPath .githooks
```

### 推送前（pre-push 自动跑）

pre-push 会按改动面跑相关的验证脚本。想手动跑全量（CI 跑的也是这一条）：

```powershell
npm run verify:all
```

**验证入口的唯一清单是 `server/scripts/manifest.mjs`**，`verify:all` 由它生成执行计划：
`scripts/verify-*.mjs`、`server/scripts/verify*.mjs`、`server/tests/*.test.ts`、`e2e/run.mjs`。
runner 在跑之前做双向覆盖校验——磁盘上有而清单里没有（**漏注册**）、清单里有而磁盘上没有
（**幽灵登记**）、重复登记、隔离项没写 `reason`，任一条都直接 **exit 2**。
所以「新写了脚本但忘了接线」现在会立刻红，不会像以前那样静静躺在磁盘上。

```powershell
node scripts/run-verify.mjs --list     # 看执行计划（A=active / Q=隔离）
node scripts/run-verify.mjs --only llm # 只跑路径含 llm 的条目
```

已登记但已知红的条目在 manifest 里标 `state: 'quarantined'` 并写明原因，照跑照报但**不计入退出码**。
新增脚本就是往 `entries` 里加一行 `{ file: 'server/scripts/verify-xxx.mjs', kind: 'node' }`。

需要真后端的脚本（`verify.mjs`、`verify-shapes.mjs` 等）要先起服务：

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
- 改了后端行为，**必须**在 `server/scripts/` 下补或改对应的 verify 脚本，并**同时把它登记进
  `server/scripts/manifest.mjs` 的 `entries`**（漏登记会让 `npm run verify:all` 直接 exit 2）。
- 改了前端，跑 `npm run check`（里面已经包含 `tsc -p tsconfig.json --noEmit` 与 shell 的 tsc）。

### 分支

- `main` 是稳定分支，不要直接推。
- 功能分支：`feat/<简短描述>`
- 修复分支：`fix/<简短描述>`

---

## 架构约定

这几条是硬约束，改之前先想清楚：

1. **UI 与后端语义以 dsh 桌面版为准。** 不要自创形态；优先复用 dsh 已安装但未装配的 bundle。
2. **扩展面只保留 MCP 与技能市场**；dsh 插件与插件市场已从应用中移除，不要重新引入。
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