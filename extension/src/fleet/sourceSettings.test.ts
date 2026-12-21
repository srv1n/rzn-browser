import { describe, expect, it } from 'vitest';
import { MemoryKeyValueStore } from './catalog';
import { createSourceSettings } from './sourceSettings';

const extensionId = 'rzn-extension-id';
const origin = `chrome-extension://${extensionId}/`;
const dashboard = { id: extensionId, url: `${origin}dashboard.html#account` };

describe('workflow source settings', () => {
  it('source_settings_persist', async () => {
    const kv = new MemoryKeyValueStore();
    const sources = createSourceSettings(kv);
    expect(await sources.view()).toEqual({ cloud: false, local: true });
    await sources.set('cloud', true);
    await sources.set('local', false);

    const restored = createSourceSettings(kv);
    expect(await restored.view()).toEqual({ cloud: true, local: false });
    expect(await kv.get('sources.cloud')).toBe(true);
    expect(await kv.get('sources.local')).toBe(false);
    await restored.set('cloud', false);
    expect(await createSourceSettings(kv).view()).toEqual({ cloud: false, local: false });
  });

  it('source_settings_sender_checked', async () => {
    const kv = new MemoryKeyValueStore();
    const sources = createSourceSettings(kv);
    for (const [source, enabled] of [['cloud', true], ['local', false]] as const) {
      const message = { method: 'account.set_source', params: { source, enabled }, sender: dashboard };
      for (const sender of [
        { id: extensionId, url: 'https://example.test/' },
        { id: 'foreign-extension', url: dashboard.url },
        { id: extensionId, url: `chrome-extension://${extensionId}.evil/dashboard.html` },
        {},
      ]) {
        expect(await sources.handleMessage(message, sender, extensionId, origin)).toEqual({ success: false, error: 'not allowed' });
      }
    }
    expect(await kv.get('sources.cloud')).toBeUndefined();
    expect(await kv.get('sources.local')).toBeUndefined();
    expect(await sources.handleMessage({ method: 'account.set_source', params: { source: 'cloud', enabled: 'true' } }, dashboard, extensionId, origin))
      .toMatchObject({ success: false });
    expect(await sources.handleMessage({ method: 'account.set_source', params: { source: 'cloud', enabled: true } }, dashboard, extensionId, origin))
      .toEqual({ success: true, result: { cloud: true, local: true } });
  });
});
