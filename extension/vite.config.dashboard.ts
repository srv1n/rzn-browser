import path from 'path';
import { defineConfig } from 'vite';
import { fixtureDefines } from './fixtureBuild';

export default defineConfig({
  define: {
    ...fixtureDefines,
    __RZN_WHOLE_JOB_DEMO__: JSON.stringify(process.env.RZN_WHOLE_JOB_DEMO === '1' && process.env.RZN_PAGE_TEST_BRIDGE_ENABLED === '1'),
  },
  build: {
    target: 'es2020',
    outDir: process.env.RZN_EXTENSION_OUT_DIR || 'dist',
    emptyOutDir: false,
    rollupOptions: { input: { dashboard: path.resolve(__dirname, 'dashboard.html') } },
  },
});
