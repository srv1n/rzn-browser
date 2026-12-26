import { defineConfig } from 'vite';
import { fixtureBuildSettings, fixtureDefines } from './fixtureBuild';
import { packagedScripts } from './packagedScriptsBuild';
import { workTabPolicyRegistry } from './workTabPolicyBuild';

const { documentCapture, offlineFixture, testBridge } = fixtureBuildSettings();

export default defineConfig({
  plugins: [workTabPolicyRegistry(), packagedScripts()],
  define: {
    __RZN_DOCUMENT_CAPTURE__: JSON.stringify(documentCapture),
    ...fixtureDefines,
    __RZN_OFFLINE_FIXTURE__: JSON.stringify(offlineFixture),
    __RZN_BUILD_SIGNATURE__: JSON.stringify(process.env.RZN_BUILD_SIGNATURE || 'dev-unknown'),
    __RZN_EXTENSION_TARGET__: JSON.stringify(process.env.RZN_EXTENSION_TARGET || 'unknown'),
    __RZN_PAGE_TEST_BRIDGE_ENABLED__: JSON.stringify(testBridge),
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
