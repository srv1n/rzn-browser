import path from 'path';
import { defineConfig } from 'vite';
import { fixtureDefines } from './fixtureBuild';

export default defineConfig({
  define: fixtureDefines,
  build: {
    target: 'es2020',
    outDir: process.env.RZN_EXTENSION_OUT_DIR || 'dist',
    emptyOutDir: false,
    rollupOptions: { input: { dashboard: path.resolve(__dirname, 'dashboard.html') } },
  },
});
