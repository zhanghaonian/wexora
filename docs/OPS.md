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
npm run verify:all          # 全量验证入口，清单见 server/scripts/manifest.mjs
```

`verify:all` 从 `server/scripts/manifest.mjs` 生成执行计划并并行执行；跑之前先做双向覆盖
校验（磁盘上有而清单里没有、清单里有而磁盘上没有 → exit 2），所以漏登记的脚本不可能
静静躺在磁盘上。已知红但暂时不想阻塞的条目标 `state: 'quarantined'` 并写明原因。

```bash
node scripts/run-verify.mjs --list       # 看计划
node scripts/run-verify.mjs --only p9    # 只跑子集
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

## 8. 更新与系统通知

- 版本号：`host.updateInfo`（后端 sidecar 版本信息）/ 设置 → 系统 → 版本更新（桌面壳安装包）。
  桌面安装包更新**只走壳侧 `electron-updater`**；`server/src/services/updater.ts`（`update.*` RPC）
  仅服务 `WEXORA_UPDATE_URL` 自定义 manifest 的 sidecar 包下载/校验/暂存，不替换 Electron 主程序，
  `update.apply` 不会伪造桌面已安装状态。两条链路互不混用。
- 签名：`npm run sign:all`；发布前 `WEXORA_REQUIRE_SIGNED=1 npm run dist`。
- 自动更新：`electron-updater` + GitHub Releases（`package.json` 的 `build.publish`）。
  打包时生成 `dist/latest.yml`、`*.blockmap` 与 `resources/app-update.yml`。
  - 调度：启动 **60s** 首次静默自动检查，此后每 4h 一次、系统唤醒后 30s 补查（自动检查有 5 分钟
    冷却且并发合并为一个请求）；也可在「应用 → 检查更新」、托盘菜单或设置 → 系统里手动检查。
    仅 `updater.ts` 持有一个 60s 定时器，`main.ts` 不再重复挂。
  - 策略：默认手动下载、手动安装、静默安装（可选关闭）；自动下载与「退出应用时自动安装」
    默认关闭，可在设置页开启。通道可选正式版（Stable）或含 GitHub prerelease 预览版。
  - 下载与安装：支持取消下载（保留差分缓存供重试）、显示速度与已下载字节；后台自动检查失败
    只显示非阻断提示，不会把「已下载待安装」状态冲掉。安装前弹确认框提醒保存/停止正在运行的任务。
  - 回滚兜底：安装前写 `update-history.json`；`boot-health.json` 区分正常退出（`cleanExit`）
    与 60s 内异常退出，同一版本连续 3 次异常退出才弹回滚指引，不自动卸载或降级。
- 系统通知（`shell/src/notifications.ts` + 全局 `notification-monitor.ts`）：
  - 偏好持久化在 `userData/notification-settings.json`（跨随机端口、跨窗口广播同步），不再依赖 localStorage；
    Windows 启动时设置 AppUserModelID `com.wexora.app` 保证 Toast 身份与安装包一致。
  - 支持总开关、五类分类开关（审批、提问、回合完成、Bot 待办、更新）、提示音、前台也提醒、
    跨午夜免打扰时段（如 22:00–08:00）；手动测试通知绕过免打扰与前台抑制以便验证。
  - 事件监听在全局运行（不再依赖打开「审批」标签页），首次快照只记基线不轰炸历史事项；
    轮询与渲染进程在最小化/隐藏时不暂停。跨窗口按 key 做 10 分钟 TTL 去重。
  - 点击通知直达对应会话（并关闭遮住的 Bots 等页面）、Bot 页面或系统设置更新卡；
    托盘显示待处理计数，后台收到通知闪烁任务栏并在聚焦后清除。
- 发布流程（推荐 tag 自动发版，见 `.github/workflows/release.yml`）：
  1. 同步更新根 `package.json` 与 `server/package.json` 的 `version`、在 `CHANGELOG.md` 写 `## [x.y.z]` 段落，
     运行 `npm run check` 确认 `check-version.mjs` 通过，`git push github main`；
  2. `git tag v<version> && git push github v<version>`，触发 Release 工作流：
     校验版本一致 → `npm run check` / `npm run test` → `npm run prepare:evidence` →
     `npm run release:gate`（strict）→ `npm run sca` → 建 Release 草稿并生成发行说明 →
     `npm run dist:publish` 上传安装包 + `latest.yml` + `*.blockmap` → 发布（手动 `workflow_dispatch`
     填 `tag` 时会 checkout 该标签提交并使用该标签发版）；
  3. 仓库 Settings → Actions → General → Workflow permissions 需选「Read and write permissions」；
  4. 应用启动 60s 自动检查，或在「设置 → 系统 → 版本更新」手动检查、下载并安装重启。
- 本地手动发布：`GH_TOKEN=<pat> npm run dist:publish`（PAT 需 `repo` 权限）；
  或 `npm run dist` 后手动在 GitHub Releases 上传 `*.exe` / `latest.yml` / `*.blockmap`。
- 更新源只认发布页上的 `latest.yml`；换源改 `build.publish` 后重新打包。
- 宣传页（`.github/workflows/pages.yml`）：推送 `site/` 到 `main` 即部署到
  <https://zhanghaonian.github.io/wexora/>，页面运行期从 GitHub Releases API 动态读取
  最新版本、安装包与发行说明，发版后无需改页面。仓库 Settings → Pages → Source 选 GitHub Actions。

### 发布门禁（release gate）

`npm run release:gate`（= `node scripts/release-gate.mjs --strict`）与 `npm run sca`
（= `node scripts/sca.mjs`）现在真的挂在发布链上，不是只写在 `package.json` 里的摆设：

| 入口 | 挂在哪 | 失败后果 |
| --- | --- | --- |
| `npm run prepare:evidence` | `release.yml`、`scripts/build-exe.ps1` | exit 2，证据采不到就停 |
| `npm run release:gate` | 同上 | exit 1，**阻断出包**（不生成安装包） |
| `npm run sca` | 同上 | exit 1，high/critical 依赖漏洞**阻断出包** |

`scripts/build-exe.ps1` 在 electron-builder 之前跑这三步（`Invoke-Native` 会看
`$LASTEXITCODE` 并 `throw`），所以本地 `npm run dist` / `npm run pack` 也一样被拦住。
CI 里在「静态检查与单元测试」之后、「打包并发布」之前跑。

- 证据目录：`$WEXORA_SERVER_DATA`（默认 `server/data`）。
  - `sbom/wexora.json`：SBOM（`prepare:evidence` 生成，含包清单与来源）；
  - `advisories.json`：`npm audit --json` 的原始结果（`prepare:evidence` 生成）；
  - `preset-governance.json`：预设治理报告（live eval 证据，**必须真的跑过 eval 才有**）。
- 门禁要求（strict）：SBOM 能读到且无 high/critical advisory；eval 证据存在且通过。
  缺 live eval 证据 → `! eval:evidence-missing` 警告 → strict 下 exit 1。
  这是故意的：门禁不靠猜，没有真实评估证据就不发版。
- 空 advisory 与「没扫」是两回事：`advisories.json` 带 `scan` 字段（说明真的跑过
  `npm audit`）且 0 条才算通过；文件里什么都没扫到 → `sbom:advisories-empty` 警告。
- 依赖口径：`sca` 默认 `--omit=dev`（只审打进安装包的生产依赖），`npm run sca -- --include-dev`
  审全量。当前 prod 口径下 `exceljs@4.4.0` 带进来的 `unzipper@0.10.14`（Zip Slip）
  是 high，会让门禁红——修掉它之前发版会被拦。
- 本地排查/演练：`node scripts/release-gate.mjs --data-dir <dir>` 指向另一份证据，
  或 `--sbom-dir` / `--advisories` / `--eval` 单独指定；`--json` 出机器可读结果。
- 确实需要跳过门禁时用 `npm run dist -- -SkipReleaseGate`（npm 的 `--` 之后原样传给
  `scripts/build-exe.ps1`），**会打印黄字警告**，只用于本地调试，不要用于正式发布。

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
- **更新签名校验已开启**（`build.win.verifyUpdateCodeSignature: true`）：
  `publisherName` 为 `Wexora`，签名在 `scripts/after-sign.cjs` 中统一完成
  （`Wexora.exe` 启动器与 `Wexora-core.exe` 主程序一起签），发布路径（`-Publish`）
  自动设置 `WEXORA_REQUIRE_SIGNED=1`，签名非 `Valid` 直接阻断出包；除此之外
  electron-updater 仍校验 `latest.yml` 的 sha512。
  - 自签名证书（`CN=Wexora`）默认不在系统受信任根里：目标机器必须先运行
    `scripts\trust-wexora-cert.ps1` 导入根证书，否则链校验不通过时更新会被拒。
    换成受信任的 OV/EV 证书后开箱即可通过校验。
  - 打包配置清理（第 5 批顺手修掉的存量阻断）：
    - `build.compression` 原来是非法值 `"fast"`，electron-builder 25 的 schema 只允许
      `maximum | normal | store`，不改它任何 `electron-builder` 入口都会在配置校验直接失败；
      现已改为 `"normal"`。
    - `build.npmRebuild: false`：`node-pty` 自带 N-API 预编译（`prebuilds/win32-x64/conpty.node`，
      跨 Node / Electron ABI 稳定），且经 `collect:server` 走 `extraResources` 分发，不在 asar 里；
      关掉 `@electron/rebuild` 可避免打包期对根 `node_modules` 做 node-gyp 源码重编译
      （在只装 VS 2017 或 Git Bash 环境会找不到 MSVC link 而失败）。
    - `npm run build:launcher` 改为调用 `scripts/build-launcher.mjs`：自动定位
      `%USERPROFILE%\.cargo\bin\rustc.exe`，并用 `vswhere` 找到 `vcvars64.bat` 初始化 MSVC
      环境（写临时 `.bat` 执行），避开 Git Bash `/usr/bin/link.exe`（Unix `ln`）抢占链接器的坑。
    - CI 的 `package-smoke`（`ci.yml`）只验证打包、签名、体积与端到端启动：在一次性 GitHub runner
      上临时导入自签公钥到受信根并设 `WEXORA_REQUIRE_SIGNED=1` 跑 `npm run verify:signature`；
      它显式传 `-SkipReleaseGate` 跳过 strict 发布门禁（干净 runner 没有 live-eval 证据）。
      正式发版链 `release.yml` / `dist:publish` 从不跳过 `release:gate --strict` 与 `sca`。
- 最终 `resources/app-update.yml` 形如：
  ```yaml
  owner: zhanghaonian
  repo: wexora
  provider: github
  updaterCacheDirName: wexora-updater
  ```
