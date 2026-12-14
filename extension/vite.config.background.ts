import { defineConfig } from 'vite';
import { fixtureDefines } from './fixtureBuild';
import { workTabPolicyRegistry } from './workTabPolicyBuild';

export default defineConfig({
  plugins: [workTabPolicyRegistry()],
  define: {
    __RZN_DOCUMENT_CAPTURE__: JSON.stringify(process.env.RZN_DOCUMENT_CAPTURE === '1'),
    ...fixtureDefines,
    __RZN_OFFLINE_FIXTURE__: JSON.stringify(process.env.RZN_OFFLINE_FIXTURE === '1' && process.env.RZN_PAGE_TEST_BRIDGE_ENABLED === '1'),
    __RZN_WHOLE_JOB_DEMO__: JSON.stringify(process.env.RZN_WHOLE_JOB_DEMO === '1' && process.env.RZN_PAGE_TEST_BRIDGE_ENABLED === '1'),
    __RZN_BUILD_SIGNATURE__: JSON.stringify(process.env.RZN_BUILD_SIGNATURE || 'dev-unknown'),
    __RZN_EXTENSION_TARGET__: JSON.stringify(process.env.RZN_EXTENSION_TARGET || 'unknown'),
    __RZN_PAGE_TEST_BRIDGE_ENABLED__: JSON.stringify(process.env.RZN_PAGE_TEST_BRIDGE_ENABLED === '1'),
  },
  build: {
    target: 'es2020',
    outDir: process.env.RZN_EXTENSION_OUT_DIR || 'dist',
    emptyOutDir: false,
    lib: {
      entry: 'src/background.ts',
      name: 'background',
      fileName: 'background',
      formats: ['iife']
    },
    rollupOptions: {
      output: {
        extend: true
      }
    }
  }
});
