// Spike runs (BFL-T-0050): `bun x playwright test -c spikes/self-update`. Bundled Chromium only.
import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: '.', testMatch: '*.pw.ts', timeout: 120_000, retries: 0, workers: 1, reporter: 'list' });
