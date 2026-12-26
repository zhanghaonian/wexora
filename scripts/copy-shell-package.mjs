import fs from 'node:fs'
import path from 'node:path'

/** E-8：替代 build:shell 内联 node -e 复制（可追踪、跨平台）。 */
const dest = path.join(process.cwd(), 'shell', 'dist', 'package.json')
fs.mkdirSync(path.dirname(dest), { recursive: true })
fs.copyFileSync(path.join(process.cwd(), 'shell', 'package.json'), dest)
