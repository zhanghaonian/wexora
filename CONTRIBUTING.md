# 贡献指南

感谢你愿意为 Wexora 出力。这份文档说明怎么把环境跑起来、怎么提改动、以及我们期望的
提交与 PR 形态。

---

## 一、提 Issue 之前

- 先搜一遍已有 Issue，避免重复
- 缺陷报告请写清：**复现步骤**、**期望结果**、**实际结果**、**版本 / 提交号**、
  **操作系统版本**
- 功能建议请说明**使用场景**，而不只是「加个 X」
- 安全问题**不要**公开提 Issue，见 [SECURITY.md](SECURITY.md)

## 二、环境要求

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| Node.js | 18+（建议 20+） | 构建与本地后端 |
| npm | 9+ | 依赖安装 |
| Windows | 10 1809+ | 目标平台 |
| Rust（可选） | 1.70+ | 仅在重新编译启动器时需要 |
| WebView2 | 系统自带 | Electron 在 Windows 上的运行时依赖 |

## 三、跑起来

```powershell
git clone https://gitee.com/ss-132121242/wexora.git
cd wexora
npm install
npm run dev
```

`npm run dev` 会同时拉起前端 dev server（端口 5273）与 Electron 壳。
只跑后端（另开终端）：

```powershell
npm run dev:server
```

## 四、常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 开发模式（前端热更新 + 桌面壳） |
| `npm run dev:server` | 只启动本地后端 |
| `npm run build` | 依次构建 server → web → shell |
| `npm run pack` | 构建并解包（`electron-builder --dir`，更快） |
| `npm run dist` | 构建并产出 NSIS 安装包 |
| `npm run server:verify` | 后端 RPC 冒烟测试 |
| `npm run sca` | 依赖漏洞检查（high/critical 失败） |
| `npm run sign` | 给产物签名 |
| `npm run verify:signature` | 校验签名 |

后端另有三个针对性脚本：

```powershell
node server/scripts/verify-shapes.mjs   # 用真实客户端校验返回形状
node server/scripts/test-chat.mjs       # 假端点上跑完整对话链（含工具循环）
node server/scripts/verify.mjs          # RPC 全量冒烟
```

## 五、分支约定

- `main`：与最新发布保持一致，**不直接推**
- `feat/<主题>`：新功能
- `fix/<主题>`：缺陷修复
- `chore/<主题>`：构建、依赖、文档等

从 `main` 切出，改完提 PR 回 `main`。

## 六、提交规范

使用 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)：

```
feat: 插件市场支持按分类筛选
fix: 修复 Ollama 工具参数为空对象
docs: 补充安全策略
refactor: 拆分会话持久化逻辑
test: 补工具审批哨兵测试
chore: 升级 electron 到 41.3.0
```

- 主题用中文，动词开头，不加句号
- 正文说明**为什么**改，而不是逐行复述改了什么
- 一个提交只做一件事

## 七、提 PR 之前

- [ ] 本地 `npm run build` 通过
- [ ] 相关验证脚本通过（后端改动至少跑 `npm run server:verify`）
- [ ] 依赖变更时 `npm run sca` 通过
- [ ] 新增 / 修改的行为有对应测试或验证步骤
- [ ] 提交信息符合上面的规范
- [ ] 没有把构建产物、凭据、`.env`、签名私钥带进提交

PR 描述建议包含：**改了什么**、**为什么改**、**怎么验证的**、**有哪些取舍**。

## 八、代码风格

- TypeScript，严格模式
- 2 空格缩进，无分号，单引号
- 注释解释**意图与约束**，不复述代码
- 新增模块尽量保持单一职责，跨域调用走既有服务层而不是直接摸存储

## 九、关于签名与发布

发布产物需要代码签名证书。仓库**不包含**证书私钥，维护者需在本机准备
`build/wexora-signing.pfx`（已被 `.gitignore` 排除）。没有证书时产物可以正常构建，
但会被 Windows SmartScreen 拦截。

```powershell
npm run selfsign                                  # 生成本地自签证书（仅验证链路）
npm run sign -- -CertPath .\wexora.pfx -CertPassword $env:CSC_KEY_PASSWORD
npm run sign:all -- -CertPath .\wexora.pfx -CertPassword $env:CSC_KEY_PASSWORD
npm run verify:signature
```

`sign:all` 会签 `dist\win-unpacked` 下的启动器 / core，以及 `dist\*.exe`
（NSIS 安装包 / portable）。发布前可强制校验：

```powershell
$env:WEXORA_REQUIRE_SIGNED = "1"
npm run dist
```

## 十、行为准则

参与本项目即表示你遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
