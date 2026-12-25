import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const isLoopback = (address = '') => /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/.test(address)

// 两个发布入口：
// - 默认（`vite build`）        → 主入口 src/index.ts（WorkflowIDE + 共享类型），产出 ES + UMD
// - `vite build --mode ai`      → AI 入口 src/ai.ts（AiWorkflowIDE），仅产出 ES
//   （UMD 需要单一全局变量、不支持真正的多 entry 代码分割，AI 场景不做 UMD 承诺）
export default defineConfig(({ mode }) => {
  const isDemo = mode === 'demo'
  const isAi = mode === 'ai'
  const isDev = mode === 'development'

  // 开发服务器重写插件：将 /app 请求自动重定向到 /app.html，/v1-0、/v1-1、/v1-2、/v1-3、/v1-3-2、/v1-3-3 分别重定向到对应 html；已删除的 /v1-4-preview 回到首页
  const devAppRewritePlugin = {
    name: 'dev-app-rewrite',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/app' || req.url === '/app/') {
          req.url = '/app.html'
        } else if (req.url === '/v1-0' || req.url === '/v1-0/') {
          req.url = '/v1-0.html'
        } else if (req.url === '/v1-1' || req.url === '/v1-1/') {
          req.url = '/v1-1.html'
        } else if (req.url === '/v1-2' || req.url === '/v1-2/') {
          req.url = '/v1-2.html'
        } else if (req.url === '/v1-3' || req.url === '/v1-3/') {
          req.url = '/v1-3.html'
        } else if (req.url === '/v1-3-2' || req.url === '/v1-3-2/') {
          req.url = '/v1-3-2.html'
        } else if (req.url === '/v1-3-3' || req.url === '/v1-3-3/') {
          req.url = '/v1-3-3.html'
        } else if (req.url === '/v1-4-preview' || req.url === '/v1-4-preview/' || req.url === '/v1-4-preview.html') {
          req.url = '/'
        }
        next()
      })
    },
  }

  // Demo SPA 模式（用于独立站点与 Vercel / GitHub Pages 等平台托管部署）或本地开发模式
  if (isDemo || isDev) {
    return {
      base: loadEnv(mode, __dirname, 'DEPLOY_').DEPLOY_BASE || '/',
      plugins: [react(), devAppRewritePlugin],
      server: {
        host: '0.0.0.0',
        port: 5173,
        // 能力实验室（lab.html）连接本机的 services/cmaster-ai-worker；没启动时页面使用样本数据。
        // 开发服务器监听所有网卡，而 AI 服务只对本机免令牌，所以这里只转发本机发来的请求
        proxy: {
          '/lab-api': { target: loadEnv(mode, __dirname, 'AI_WORKER_').AI_WORKER_URL || 'http://127.0.0.1:8090', rewrite: (p) => p.replace(/^\/lab-api/, ''), bypass: (req) => (isLoopback(req.socket.remoteAddress) ? undefined : false) },
        },
      },
      build: {
        outDir: 'dist',
        emptyOutDir: true,
        rollupOptions: {
          input: {
            main: path.resolve(__dirname, 'index.html'),
            v10: path.resolve(__dirname, 'v1-0.html'),
            v11: path.resolve(__dirname, 'v1-1.html'),
            v12: path.resolve(__dirname, 'v1-2.html'),
            v13: path.resolve(__dirname, 'v1-3.html'),
            v132: path.resolve(__dirname, 'v1-3-2.html'),
            v133: path.resolve(__dirname, 'v1-3-3.html'),
            app: path.resolve(__dirname, 'app.html'),
            admin: path.resolve(__dirname, 'admin.html'),
            lab: path.resolve(__dirname, 'lab.html'),
          },
        },
      },
    }
  }

  // 库模式打包（供 npm 发布引用）
  return {
    plugins: [react()],
    build: {
      // 两次构建产出到同一个 dist/，第二次构建（ai）不应清空第一次的产物
      emptyOutDir: !isAi,
      lib: {
        entry: path.resolve(__dirname, isAi ? 'src/ai.ts' : 'src/index.ts'),
        name: isAi ? 'ReactflowUIAi' : 'ReactflowUI',
        formats: isAi ? ['es'] : ['es', 'umd'],
        fileName: (format) => isAi ? `reactflow-ui-ai.${format}.js` : `reactflow-ui.${format}.js`,
      },
      rollupOptions: {
        // 确保外部化处理那些你不想打包进库的依赖
        external: ['react', 'react-dom', 'reactflow'],
        output: {
          // 在 UMD 构建模式下为这些外部化的依赖提供一个全局变量
          globals: {
            react: 'React',
            'react-dom': 'ReactDOM',
            reactflow: 'ReactFlow'
          }
        }
      }
    }
  }
})
