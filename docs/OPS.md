# Wexora 运维手册（P9-12）

## 1. 启动 / 停止

```bash
# 开发态
npm run dev

# 只起后端
npm run dev:server

# 打包
npm run pack      # 解包
npm run dist      # NSIS 安装包
```

后端数据目录：`server/data`（存在时）或 `~/.wexora-server/data`。
备份：`backup.create` RPC 或智能体页「备份」标签页。

## 2. 日志与审计

| 文件 | 内容 |
| --- | --- |
| `<data>/audit.jsonl` | 审批 / 权限 / 凭据 / 插件 / MCP / 备份审计 |
| `<data>/crashes.jsonl` | 未捕获异常 / unhandledRejection |
| `<data>/usage.jsonl` | 每次 LLM 调用的 token / 成本 |
| `<data>/telemetry.jsonl` | opt-in 使用埋点（默认关闭） |
| `<data>/job-logs/` | 后台任务 stdout / stderr |

查看：

```bash
tail -n 50 server/data/audit.jsonl
node -e "const fs=require('fs');console.log(fs.readFileSync('server/data/crashes.jsonl','utf8'))"
```

## 3. 常用 RPC

```bash
# 健康
curl http://127.0.0.1:8000/api/health

# 用量 / 指标 / 审计
curl -s -X POST http://127.0.0.1:8000/api/usage.summary -H 'content-type: application/json' -d '{}'
curl -s -X POST http://127.0.0.1:8000/api/metrics.snapshot -H 'content-type: application/json' -d '{}'
curl -s -X POST http://127.0.0.1:8000/api/audit.summary -H 'content-type: application/json' -d '{}'
```

## 4. 评估与回归

```bash
npm run build:server
node server/scripts/verify-p9.mjs
node server/scripts/verify-memory-hybrid.mjs
node server/scripts/verify-tool-retry.mjs
node server/scripts/verify-p3.mjs
node server/scripts/verify-p4.mjs
node server/scripts/verify-p5.mjs
node server/scripts/verify-p6.mjs
node server/scripts/verify-p7.mjs
node server/scripts/verify-p8.mjs
```

评估集：`eval.save` 写入 `eval-cases.json`，`eval.run` 用指定模型跑一遍，返回通过率。

## 5. 备份 / 恢复

- 备份：`backup.create`（默认不含插件目录；`includePlugins:true` 包含）。
- 恢复：`backup.restore`，恢复前自动打「恢复前」快照。
- 手动：复制 `<data>/backups/<id>/` 到安全位置。

## 6. 安全

- 默认访问模式：`workspace-write`；写 / 执行 / 联网走审批。
- 参数级规则：`toolPermission.setRule`（deny > ask > allow）。
- 网络 allowlist：`networkPolicy.set`。
- 凭据：AES + `.credential-key`（0600）；轮换：`credentials.rotateKey`。
- 插件：权限声明 + 静态扫描 + 签名验签 + `pluginMarket.audit`。
- MCP：工具级 allowlist + 域名 allowlist + 审计。

## 7. 故障排查

| 现象 | 排查 |
| --- | --- |
| 前端连不上后端 | `GET /api/health`；检查 `WEXORA_SERVER_TOKEN` 与壳注入 |
| 工具一直审批 | `toolPermission.list` / `listRules`；检查会话访问模式 |
| MCP 工具失败 | `mcp.health`；`mcp.get` 看 `last_error` |
| 上下文爆 | `usage.summary`；调 `WEXORA_MAX_TURN_TOKENS` |
| 崩溃 | `crash.list` / `crashes.jsonl` |
| 成本异常 | `usage.summary` 按模型 / 会话看 |

## 8. 更新

- 版本号：`host.updateInfo`（后端）/ 设置 → 系统 → 版本更新（壳）。
- 签名：`npm run sign:all`；发布前 `WEXORA_REQUIRE_SIGNED=1 npm run dist`。
- 自动更新：`electron-updater` + GitHub Releases（`package.json` 的 `build.publish`）。
  打包时生成 `dist/latest.yml` 与 `resources/app-update.yml`；应用启动 60s 后静默
  检查一次，也可在「应用 → 检查更新」或设置 → 系统里手动检查。
- 发布流程：
  1. `git push github main`（远端 `github` = `https://github.com/zhanghaonian/wexora.git`）；
  2. `npm run dist` 产出 `dist/Wexora Setup <version>.exe` + `latest.yml`；
  3. `GH_TOKEN=<pat> npx electron-builder --win --publish always` 上传 Release
     （或手动在 GitHub Releases 里上传 `*.exe` / `latest.yml` / `*.blockmap`）；
  4. 下次启动时应用即可检测到新版本并下载安装。
- 更新源只认发布页上的 `latest.yml`；换源改 `build.publish` 后重新打包。

### 换到 Gitee（不用服务器）

Gitee 没有 electron-updater 原生 provider，但可以用 `generic` + Gitee 发布的附件，
同样不需要自建服务器：

1. Gitee 仓库 → 发布 → 新建发布（标签 `v0.1.0`），把 `Wexora Setup 0.1.0.exe`、
   `latest.yml`、`*.blockmap` 三个文件作为附件上传；
2. `package.json` 的 `build.publish` 改成：
   ```json
   "publish": {
     "provider": "generic",
     "url": "https://gitee.com/ss-132121242/wexora/releases/download/v0.1.0"
   }
   ```
3. 重新 `npm run dist`，`resources/app-update.yml` 会变成 `provider: generic` +
   `url: ...`；
4. 以后每次发版：改版本号 → `npm run dist` → 在 Gitee 新建发布并上传这三个文件。
   附件名必须和 `latest.yml` 里的 `path` 一致（electron-builder 用的是
   `Wexora-Setup-0.1.0.exe` 这种无空格的名字）。

注意：

- Gitee 发布附件的下载地址是 `.../releases/download/<tag>/<file>`，公开仓库无需
  登录即可下载；私有仓库需要登录，electron-updater 不带 cookie，会 403。
- Gitee 单个 git 文件上限 100MB，安装包 154MB 不能直接提交进仓库，只能走发布附件。
- `generic` 只支持下载，`npm run dist:publish` 不适用；发布是手动上传附件。
- Gitee Pages 也可以（`https://<owner>.gitee.io/<repo>/`），但同样受 100MB 文件
  上限限制，且要手动开启 Pages，不如发布附件直接。
- **签名校验已关闭**（`build.win.verifyUpdateCodeSignature: false`），与 DSH 桌面版
  同一套做法：DSH 的 exe 全部未签名，其 `resources/app-update.yml` 也没有
  `publisherName`。项目用自签证书（`CN=Wexora`，不在系统受信任根里），
  `Get-AuthenticodeSignature` 会返回 `UntrustedRoot`，electron-updater 的 publisher
  校验会拒绝安装包。关掉后只校验 `latest.yml` 里的 sha512。
  换成受信任的 OV/EV 证书后，删掉该字段即可恢复校验。
- 最终 `resources/app-update.yml` 形如：
  ```yaml
  owner: zhanghaonian
  repo: wexora
  provider: github
  updaterCacheDirName: wexora-updater
  ```
