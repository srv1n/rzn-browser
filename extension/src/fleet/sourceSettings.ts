import { isOwnExtensionPageSender, type RuntimeSenderIdentity } from '../runtimeSender';
import type { KeyValueStore } from './catalog';

export type WorkflowSource = 'cloud' | 'local';
export type SourceSettingsView = Record<WorkflowSource, boolean>;

const keys = { cloud: 'sources.cloud', local: 'sources.local' } as const;

export function createSourceSettings(kv: KeyValueStore) {
  const view = async (): Promise<SourceSettingsView> => {
    const [cloud, local] = await Promise.all([kv.get(keys.cloud), kv.get(keys.local)]);
    return { cloud: cloud === true, local: local === undefined || local === true };
  };
  const set = (source: WorkflowSource, enabled: boolean) => kv.set(keys[source], enabled);

  return {
    view,
    set,
    async handleMessage(
      message: { method?: unknown; params?: unknown },
      sender: RuntimeSenderIdentity,
      runtimeId = globalThis.chrome?.runtime?.id,
      origin = globalThis.chrome?.runtime?.getURL?.(''),
    ): Promise<{ success: boolean; result?: SourceSettingsView; error?: string }> {
      if (!runtimeId || !origin || !sender || !isOwnExtensionPageSender(sender, runtimeId, origin)) {
        return { success: false, error: 'not allowed' };
      }
      if (message?.method !== 'account.set_source') return { success: false, error: 'unknown account method' };
      const { source, enabled } = (message.params ?? {}) as { source?: unknown; enabled?: unknown };
      if ((source !== 'cloud' && source !== 'local') || typeof enabled !== 'boolean') {
        return { success: false, error: 'invalid workflow source setting' };
      }
      try {
        await set(source, enabled);
        return { success: true, result: await view() };
      } catch {
        return { success: false, error: 'Could not save workflow sources.' };
      }
    },
  };
}
