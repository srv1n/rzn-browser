// The Account page with no helper (BFL-T-0034): the same `account.*` calls, answered by the
// extension's own service worker (`fleet/account.ts`) instead of the helper. The worker answers
// only its own pages and never sends a token back.
import { ensureBrowserInstanceId } from '../../browserInstanceId';
import type { RpcClient } from '../shared';

const MESSAGE_CMD = 'fleet_account';

/** True when the helper did not answer: no broker is connected, so the extension account is used. */
export const noBroker = (error: unknown): boolean => (error as any)?.name === 'SupervisorUnreachable';

export const standaloneCall: RpcClient = async (method, params = {}) => {
  const withBrowser = params.browser_instance_id ? params : { ...params, browser_instance_id: await ensureBrowserInstanceId() };
  const response = await chrome.runtime.sendMessage({ cmd: MESSAGE_CMD, method, params: withBrowser });
  if (!response?.success) throw new Error(typeof response?.error === 'string' && response.error ? response.error : 'The extension did not answer.');
  return response.result;
};
