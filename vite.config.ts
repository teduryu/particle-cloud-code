import { resolve } from 'node:path';
import { defineConfig, Plugin } from 'vite';

function redirectDevTrailingSlash(): Plugin {
  const middleware = (req: { url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: () => void }, next: () => void) => {
    if (req.url === '/dev' || req.url?.startsWith('/dev?')) {
      const qs = req.url.slice(4);
      res.statusCode = 301;
      res.setHeader('Location', `/dev/${qs}`);
      res.end();
      return;
    }
    next();
  };
  return {
    name: 'redirect-dev-trailing-slash',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [redirectDevTrailingSlash()],
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        dev: resolve(__dirname, 'dev/index.html'),
      },
    },
  },
  worker: {
    format: 'es',
  },
});
