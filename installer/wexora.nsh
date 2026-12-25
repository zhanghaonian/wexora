; ============================================================================
; Wexora 自定义 NSIS 安装界面
;   由 electron-builder 的 build.nsis.include 注入到脚本头（MUI2.nsh 之前），
;   因此这里的 MUI_* 定义会覆盖默认英文向导文案与配色。
;   品牌头图 / 侧栏 / 图标由 package.json 的 installerHeader / installerSidebar /
;   installerIcon 指定，资源由 scripts/make-installer-assets.py 生成。
; ============================================================================

; ---- 欢迎页 ----
!define MUI_WELCOMEPAGE_TITLE "欢迎使用 Wexora"
!define MUI_WELCOMEPAGE_TITLE_3LINES
!define MUI_WELCOMEPAGE_TEXT "抵达未至之境 · 本地优先的智能体工作台。$\r$\n$\r$\n  • 数据留在本机，后端仅监听 127.0.0.1$\r$\n  • 内置自研后端与 Rust 沙箱，无需预装 Node / Python$\r$\n  • 7 种模型协议、80+ 工具、有身份的 Bots$\r$\n$\r$\n点击「下一步」开始安装。"

; ---- 目录页 ----
!define MUI_DIRECTORYPAGE_TEXT_TOP "选择 Wexora 的安装目录。会话、凭据、技能与记忆仍保存在你的用户目录，不会被覆盖。"
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "安装文件夹："

; ---- 安装进度页 ----
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "安装完成"
!define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "安装已中止"

; ---- 完成页 ----
!define MUI_FINISHPAGE_TITLE "Wexora 已就绪"
!define MUI_FINISHPAGE_TITLE_3LINES
!define MUI_FINISHPAGE_TEXT "现在可以启动 Wexora，开始在自己的机器上运行智能体。$\r$\n$\r$\nMIT 开源 · 免费使用 · 无需账号"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 Wexora"
!define MUI_FINISHPAGE_LINK "访问官网与文档"
!define MUI_FINISHPAGE_LINK_LOCATION "https://zhanghaonian.github.io/wexora/"

; ---- 卸载向导 ----
!define MUI_UNWELCOMEPAGE_TITLE "卸载 Wexora"
!define MUI_UNWELCOMEPAGE_TEXT "将从本机移除 Wexora 程序文件。你的会话、记忆、凭据与工作区文件保存在用户目录，不会被删除。"
!define MUI_UNFINISHPAGE_TITLE "卸载完成"

; ---- 配色与窗口铭牌 ----
!define MUI_BGCOLOR "0xFFFFFF"
!define MUI_TEXTCOLOR "0x0F1115"
!define MUI_INSTFILESPAGE_COLORS "0x0F1115 0xFFFFFF"

!macro customInit
  SetBrandingText "Wexora · 抵达未至之境"
!macroend
