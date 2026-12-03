// "Email me if my browser stops working for RZN" (backend docs/plans/browser-fleet/
// extension-runner.md section 3.9). One per-user choice held by the server, read and written with
// the device token. Service-worker module: the token never reaches a page, and no error carries it.
export type DeviceCredentials = { server_url: string; device_token: string } | null;
export type EmailAlertsDeps = {
  getDeviceToken: () => Promise<DeviceCredentials>;
  fetch?: typeof fetch;
};

export const NOT_SIGNED_IN = 'Sign in to RZN in this browser to turn this on.';

export function createEmailAlerts(deps: EmailAlertsDeps) {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));

  async function call(method: 'GET' | 'PUT', body?: { enabled: boolean }): Promise<boolean> {
    const device = await deps.getDeviceToken();
    if (!device) throw new Error(NOT_SIGNED_IN);
    let response: Response;
    try {
      response = await doFetch(`${device.server_url.replace(/\/+$/, '')}/v1/fleet/device/email-alerts`, {
        method,
        headers: { Authorization: `Bearer ${device.device_token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error("Couldn't reach RZN. Check your connection and try again.");
    }
    const json: any = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = typeof json?.error === 'string' ? json.error : typeof json?.error?.message === 'string' ? json.error.message : typeof json?.message === 'string' ? json.message : '';
      throw new Error(detail || `RZN answered ${response.status}.`);
    }
    if (typeof json?.enabled !== 'boolean') throw new Error('RZN gave an answer this extension does not understand.');
    return json.enabled;
  }

  return {
    /** False when the server says off. Throws the server's error, or NOT_SIGNED_IN with no device. */
    getEmailAlerts: () => call('GET'),
    setEmailAlerts: (enabled: boolean) => call('PUT', { enabled }),
    /** Whether this browser has a device token at all. */
    signedIn: async () => !!(await deps.getDeviceToken()),
  };
}

export type EmailAlerts = ReturnType<typeof createEmailAlerts>;
