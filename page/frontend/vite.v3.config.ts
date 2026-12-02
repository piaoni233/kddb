import { defineConfig } from 'vite'

// 矿洞夺宝 v3 的网页（docs/V3_MAP.md §6）。三份构建：
// site：放到游戏站的 /v3/ 下，接口同源 /v3/api/；
// kit：给开发包的模拟器（npm run page，从 page/ 发出），接口在本机 wrangler dev 上；
// pages：放到 GitHub Pages 的 /kddb/ 下（游客模式），接口走环境变量 KDDB_API_BASE。
export default defineConfig(({ mode }) => {
  const kit = mode === 'kit'
  const pages = mode === 'pages'
  let apiBase = '/v3/api/'
  if (pages) {
    if (!process.env.KDDB_API_BASE) {
      throw new Error('pages 构建要设 KDDB_API_BASE，例如 https://kddb-guest.<子域>.workers.dev/v3/api/')
    }
    apiBase = process.env.KDDB_API_BASE
  } else if (kit) {
    apiBase = 'http://127.0.0.1:8787/v3/api/'
  }
  return {
    root: 'v3',
    base: pages ? '/kddb/' : kit ? './' : '/v3/',
    publicDir: '../public',
    define: {
      __API_BASE__: JSON.stringify(apiBase),
    },
    build: {
      outDir: pages ? '../dist-v3-pages' : kit ? '../dist-v3-kit' : '../dist-v3',
      emptyOutDir: true,
      assetsDir: 'assets',
      target: 'es2022',
      sourcemap: false,
      rollupOptions: {
        onwarn(warning, warn) {
          if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('use client')) return
          warn(warning)
        },
      },
    },
  }
})
