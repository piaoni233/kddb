import { build } from 'vite'
import { requireAssets } from '../../scripts/minecraft-assets.mjs'

// v3 游客模式（GitHub Pages）：只构建 pages 这一份，输出在 dist-v3-pages/
requireAssets()
await build({ configFile: new URL('./vite.v3.config.ts', import.meta.url).pathname, mode: 'pages' })
console.log('v3 游客模式：输出在 dist-v3-pages/，拷进 piaoni233.github.io 的 kddb/ 子路径')
