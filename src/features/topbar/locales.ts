import { registerLocalDict } from '../i18n-bridge'
/** U-15：顶部栏命名空间字典（中英键集严格一致）。 */
export const WEXORA_TOPBAR_NS = 'wexora-topbar'

export const zh = {
  appMenu: '应用',
  editMenu: '编辑',
  updateAvailable: '发现新版本 {version}',
  updateDownloading: '正在下载更新 {percent}%',
  updateReady: '更新已就绪，点击安装',
}

export const en: typeof zh = {
  appMenu: 'File',
  editMenu: 'Edit',
  updateAvailable: 'Update {version} available',
  updateDownloading: 'Downloading update {percent}%',
  updateReady: 'Update ready — click to install',
}

registerLocalDict(WEXORA_TOPBAR_NS, zh, en)
