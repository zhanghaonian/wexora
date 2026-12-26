# 安全策略

Wexora 是**本地优先**的桌面应用：数据不出门，后端只监听 `127.0.0.1`。
但「本地」不等于「没有攻击面」——插件、MCP 服务器、模型返回的内容都可能携带恶意输入。

---

## 报告漏洞

**不要公开提 Issue。** 请通过以下方式之一私下联系：

- 在仓库 Issue 里标注 `[SECURITY]` 并说明「请私下联系」，维护者会回应一种私下渠道；
- 或直接联系仓库所有者（见 GitHub Profile）。

请在报告里包含：

1. **影响**：能造成什么后果（数据泄露 / 任意代码执行 / 权限绕过 / …）
2. **复现**：最小复现步骤，最好带 PoC 脚本
3. **环境**：版本号、操作系统、是否打包态
4. **建议**：如果你已经想到修法，写出来

收到报告后会在 **7 天内**给出初步回应，并在修复后公开致谢（除非你要求匿名）。

---

## 威胁模型

### 我们防什么

| 威胁 | 现有措施 |
|---|---|
| 恶意插件读凭据 / 执行任意命令 | 插件跑在独立子进程 + Job Object（`wexora-sandbox.exe`）；能力声明 + 静态扫描；签名校验 |
| agent 被提示词注入后破坏工作区 | 工具审批门；路径越界校验；写范围限制；git 安全网（`git_checkpoint` / `git_restore`） |
| 工具子进程泄露环境变量 | `toolEnv` 白名单，`WEXORA_*` / `*_API_KEY` / `*_TOKEN` 一律不透传 |
| 审计日志被篡改 | 每条记录带 `seq` / `prev` / `hash`，`audit.verify` 可检出断裂 |
| 凭据明文落盘 | AES-256-GCM + DPAPI（`credentials` 域） |
| SSRF（抓取内网 / 云元数据） | `assertPublicUrl` 逐跳校验重定向 |
| 危险命令（`rm -rf /`、`format`、下载执行） | `classifyCommand` 高/中风险分类 + 强制审批 |

### 我们不防什么（已知边界）

- **agent 工具的 OS 隔离是 Job Object 级**，不是文件系统 / 网络级。
  `run_command` 仍然能读写工作区外的文件。真正的 FS 隔离需要受限令牌或
  AppContainer，而 `CreateProcessAsUser` 要求标准用户没有的特权。
  目前靠「路径校验 + env 白名单 + 网络 allowlist」三层承担。
- **自签名安装包**。SmartScreen 仍会提示「未知发布者」，这是预期的。
- **模型返回的内容不可信**。工具结果、网页正文、文件内容都可能携带
  提示词注入。审批门是最后一道防线，不是第一道。

---

## 安全相关的配置

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `WEXORA_OS_SANDBOX` | 插件 OS 沙箱 | `1`（开启） |
| `WEXORA_TOOL_SANDBOX` | 工具执行沙箱 | `1`（开启） |
| `WEXORA_TOOL_ENV_ALLOW` | 额外放行的环境变量（逗号分隔） | 空 |
| `WEXORA_TOOL_ALLOW_PRIVATE_HOSTS` | 允许抓取内网地址 | 未设置（拒绝） |
| `WEXORA_WEB_SEARCH_PROVIDER` | 搜索 provider（`duckduckgo` / `endpoint` / `none`） | `duckduckgo` |

**不要**在没有充分理由的情况下关闭前两个开关。

---

## 依赖

- 后端与前端的运行时依赖都声明在**根** `package.json`；`server/package.json` 仅包含构建期 `devDependencies`（无运行时 `dependencies`）。
- 打包时 `collect-server-deps.mjs` 会把后端依赖收进 `resources/server/node_modules`。
- 发现依赖漏洞时，优先升级到修复版本；无法升级时在 Issue 里说明影响面。

---

## 许可

安全相关的代码沿用仓库的 [MIT](LICENSE) 许可。