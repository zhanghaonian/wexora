import React from 'react'
import ReactDOM from 'react-dom/client'
// 设计 token 必须先于其它样式就绪：语义别名桥接框架的 --dsw-* 主题变量，
// 外壳（顶部栏 / 启动页 / 遮罩）据此跟随亮 / 暗 / 跟随系统。
import '@/brand/tokens.css'
import { App } from './app/App'

const container = document.getElementById('root')
if (container === null) throw new Error('wexora: missing #root')

ReactDOM.createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
