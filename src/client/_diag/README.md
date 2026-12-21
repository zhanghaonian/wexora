# 绘制问题对照实验证据（诊断用，可删）

## 结论
根因：`html / body / #root` 没有高度链。`src/features/chat/ChatDomain.tsx`
的根容器是 `height:100% + overflow:hidden`，其子节点（dsh UI 挂载点、品牌位、
状态条）全是绝对定位，所以这层塌成 0 高，把整个界面裁掉。页面背景透明，
窗口便只剩 native 背景色 `#f5f6f7`。

## 对照（同一 Electron 窗口配置：frame:true + titleBarStyle:'hidden'
+ titleBarOverlay 透明 40px + preload + backgroundColor '#f5f6f7'）

| 构建 | html/body/#root 高度 | ChatDomain 根高 | 截图 |
|---|---|---|---|
| 修复前 `web/` | 16 / 0 / 0 | 0 | `probe/shot_before_shellcfg.png`（4514B，纯背景） |
| 修复后 | 800 / 800 / 800 | 800 | `probe/shot_after_shellcfg.png`（58158B，完整界面） |

几何_dump：`probe/dom_before.json`、`probe/dom_after.json`。

## 排除项
- 普通窗口（无 titleBarStyle/overlay、无 preload）+ 修复后构建 → 正常
  （`probe/shot_fixed_plain.png`），说明壳窗口配置不是根因。
- 壳配置 + 注入 `#wexora-titlebar`（fixed/40px/transparent）+ 修复后构建 → 正常
  （`probe/shot_fixed_brand.png`），说明品牌注入不是根因。
- 构建产物 CSS 无 `content-visibility / contain / transform / opacity / filter`
  命中；`base:'/static/'` 资源加载完整（页面日志显示 30 个 client 插件装配成功）。

## 复现方式
`probe/main.js` 是可控探针：内置与壳同形的静态服务，窗口选项由环境变量切换，
到点导出 DOM 几何并 `capturePage`。

```
PROBE_WEB=src/client/_diag/web PROBE_TITLEBAR=hidden PROBE_OVERLAY=1 \
  PROBE_FRAME=1 PROBE_PRELOAD=1 PROBE_SHOT=out.png npx electron src/client/_diag/probe
```

`src/client/_diag/web/` 是修复后前端的构建产物（`vite build --outDir`，未写 `web/`）。
