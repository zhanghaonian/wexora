; ============================================================================
; Wexora 自定义 NSIS 安装界面与流程优化
;   由 electron-builder 的 build.nsis.include 注入到脚本头（MUI2.nsh 之前），
;   因此这里的 MUI_* 定义会覆盖默认英文向导文案与配色。
;   品牌头图 / 侧栏 / 图标由 package.json 的 installerHeader / installerSidebar /
;   installerIcon 指定，资源由 scripts/make-installer-assets.py 生成。
;   注：electron-builder 编译卸载器（BUILD_UNINSTALLER）时也会注入本文件，
;       安装完成页专属定义必须包在 !ifndef BUILD_UNINSTALLER 中。
; ============================================================================

BrandingText "Wexora · 抵达未至之境"

!ifndef nsProcess::FindProcess
  !include "nsProcess.nsh"
!endif

!ifndef BUILD_UNINSTALLER
  ; ---- 欢迎页（不用 _3LINES，正文保留完整 130u 高度，避免换行截断） ----
  !define MUI_WELCOMEPAGE_TITLE "欢迎使用 Wexora"
  !define MUI_WELCOMEPAGE_TEXT "抵达未至之境 · 本地优先的智能体工作台。$\r$\n$\r$\n• 本地优先 · 数据在本机，服务仅监听 127.0.0.1$\r$\n• 7 种协议 · 12 家提供方，内置后端免装 Node / Python$\r$\n• 80+ 工具 · 智能体 Bots 与三档权限沙箱$\r$\n$\r$\n点击「下一步」开始安装。"

  ; ---- 目录页 ----
  !define MUI_DIRECTORYPAGE_TEXT_TOP "选择 Wexora 的安装位置。会话、凭据、技能与记忆仍保存在你的用户目录，升级与卸载都不会被覆盖。"
  !define MUI_DIRECTORYPAGE_TEXT_DESTINATION "安装位置："

  ; ---- 安装进度页 ----
  !define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "安装完成"
  !define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "安装已中止"
  !define MUI_INSTFILESPAGE_PROGRESSBAR "colored"

  ; ---- 完成页：只保留「立即启动」+ 一个官网入口，去掉重复的指南勾选项 ----
  !define MUI_FINISHPAGE_TITLE "Wexora 已就绪"
  !define MUI_FINISHPAGE_TEXT "本地优先的智能体工作台已安装完成。$\r$\nMIT 开源 · 免费使用 · 无需注册账号"
  !define MUI_FINISHPAGE_RUN_TEXT "立即启动 Wexora"
  !define MUI_FINISHPAGE_LINK "访问官网与更新动态"
  !define MUI_FINISHPAGE_LINK_LOCATION "https://zhanghaonian.github.io/wexora/"
  !define MUI_FINISHPAGE_LINK_COLOR "4176e6"
!else
  ; ---- 卸载向导 ----
  !define MUI_UNWELCOMEPAGE_TITLE "卸载 Wexora"
  !define MUI_UNWELCOMEPAGE_TEXT "将从本机移除 Wexora 程序文件与快捷方式。$\r$\n$\r$\n你的会话、记忆、凭据与工作区文件仍保存在用户目录中，不会被删除；重装后可直接继续使用。"
  !define MUI_UNFINISHPAGE_TITLE "卸载完成"
!endif

; ---- 配色 ----
!define MUI_BGCOLOR "0xFFFFFF"
!define MUI_TEXTCOLOR "0x0F1115"
!define MUI_INSTFILESPAGE_COLORS "0x0F1115 0xFFFFFF"

; 全新安装默认「仅当前用户」并跳过安装范围页：免一次点击、免 UAC 管理员弹窗；
; 若用户显式传入 /allusers 或历史上有全机安装，则保留原有模式选择逻辑。
!macro customInstallmode
  !ifndef BUILD_UNINSTALLER
    ${If} $hasPerMachineInstallation != "1"
      StrCpy $isForceCurrentInstall "1"
    ${EndIf}
  !endif
!macroend

; 原生 nsProcess 检测运行中的 Wexora：
;   - 不再反复启动 cmd.exe / tasklist / find.exe，进程查找毫秒级完成；
;   - 先发送 WM_CLOSE 优雅退出（让 Electron 落盘会话与索引），超时后再强制结束，减少文件占用导致的卡顿。
!macro customCheckAppRunning
  Push $R8
  Push $R9
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R8
  ${If} $R8 == 0
    !ifdef BUILD_UNINSTALLER
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "检测到 Wexora 正在运行。$\r$\n$\r$\n点击「确定」自动关闭它并继续卸载；点击「取消」退出卸载程序。" /SD IDOK IDOK close_wexora
      Pop $R9
      Pop $R8
      Quit
    !else
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "检测到 Wexora 正在运行。$\r$\n$\r$\n点击「确定」自动关闭它并继续安装；点击「取消」退出安装程序。" /SD IDOK IDOK close_wexora
      Pop $R9
      Pop $R8
      Quit
    !endif

    close_wexora:
    DetailPrint "正在关闭运行中的 Wexora..."
    ${nsProcess::CloseProcess} "${APP_EXECUTABLE_FILENAME}" $R9
    StrCpy $R9 0
    close_loop:
      IntOp $R9 $R9 + 1
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R8
      ${If} $R8 != 0
        Goto close_done
      ${EndIf}
      ${If} $R9 >= 3
        nsExec::Exec `"$SYSDIR\taskkill.exe" /f /t /im "${APP_EXECUTABLE_FILENAME}"`
      ${EndIf}
      Sleep 400
      ${If} $R9 > 12
        MessageBox MB_RETRYCANCEL|MB_ICONINFORMATION "Wexora 进程仍未完全退出，请手动关闭后点击「重试」。" /SD IDRETRY IDRETRY close_retry
        Pop $R9
        Pop $R8
        Quit
      ${EndIf}
      Goto close_loop
    close_retry:
      StrCpy $R9 0
      Goto close_loop
  ${EndIf}
  close_done:
  Pop $R9
  Pop $R8
!macroend
