import { describe, expect, it, vi } from 'vitest';
import { createEmailAlerts, NOT_SIGNED_IN } from './email_alerts';

const DEVICE = { server_url: 'https://app.rzn.ai/', device_token: 'tok-secret' };
const make = (reply: () => Response | Promise<Response>, device: typeof DEVICE | null = DEVICE) => {
  const fetchFn = vi.fn(async (_url: any, _init?: any) => reply());
  return { fetchFn, api: createEmailAlerts({ getDeviceToken: async () => device, fetch: fetchFn as any }) };
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('email alerts (worker side)', () => {
  it('reads the choice with the device token', async () => {
    const { api, fetchFn } = make(() => json({ enabled: true }));
    expect(await api.getEmailAlerts()).toBe(true);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://app.rzn.ai/v1/fleet/device/email-alerts');
    expect(init.method).toBe('GET'); expect(init.headers.Authorization).toBe('Bearer tok-secret');
  });

  it('writes the choice as {"enabled": bool}', async () => {
    const { api, fetchFn } = make(() => json({ enabled: false }));
    expect(await api.setEmailAlerts(false)).toBe(false);
    const init = fetchFn.mock.calls[0][1];
    expect(init.method).toBe('PUT'); expect(JSON.parse(init.body)).toEqual({ enabled: false });
  });

  it('throws the server error, never the token', async () => {
    const { api } = make(() => json({ error: 'No verified email on this account.' }, 422));
    const err = await api.setEmailAlerts(true).catch(e => e);
    expect(err.message).toBe('No verified email on this account.');
    const net = await make(() => { throw new Error('boom tok-secret'); }).api.getEmailAlerts().catch(e => e);
    expect(net.message).not.toContain('tok-secret');
  });

  it('falls back to the status when the error has no body; refuses a malformed answer', async () => {
    expect((await make(() => new Response('', { status: 503 })).api.getEmailAlerts().catch(e => e)).message).toBe('RZN answered 503.');
    expect((await make(() => json({ nope: 1 })).api.getEmailAlerts().catch(e => e)).message).toMatch(/does not understand/);
  });

  it('with no device it says to sign in, and makes no call', async () => {
    const { api, fetchFn } = make(() => json({ enabled: true }), null);
    expect(await api.signedIn()).toBe(false);
    expect((await api.setEmailAlerts(true).catch(e => e)).message).toBe(NOT_SIGNED_IN);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
