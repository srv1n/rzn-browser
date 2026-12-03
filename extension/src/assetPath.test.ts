import { describe, expect, it } from 'vitest';
import { assetDir, assetPath } from './assetPath';

describe('assetPath', () => {
  it('is the root in a flat build', () => {
    expect(assetDir({ background: { service_worker: 'background.js' } })).toBe('');
    expect(assetPath('contentScript.js', { background: { service_worker: 'background.js' } })).toBe('contentScript.js');
  });

  it('is v/<version>/ in a release', () => {
    const m = { background: { service_worker: 'v/0.1.7/background.js' } };
    expect(assetDir(m)).toBe('v/0.1.7/');
    expect(assetPath('runner/rzn_runner_bg.wasm', m)).toBe('v/0.1.7/runner/rzn_runner_bg.wasm');
    expect(assetPath('/dashboard.html#account', m)).toBe('v/0.1.7/dashboard.html#account');
  });

  it('is the root without a service worker', () => {
    expect(assetDir({})).toBe('');
  });
});
