import { expect, it } from 'vitest';
import { createFleetAccount, STORAGE_KEY } from './account';

const person = { server_url: 'https://rzn.test', user_id: 'u1' };
function setup(answer: (url: string, init: any) => Response | Promise<Response>) {
  const held: Record<string, any> = { [STORAGE_KEY]: { version: 'rzn.fleet.account', ...person, refresh_token: 'refresh-old', access_token: 'access-old', access_expires_at: 2 ** 50 } };
  const sent: string[] = [];
  const account = createFleetAccount({
    storage: { get: async key => ({ [key]: held[key] }), set: async items => { Object.assign(held, items); }, remove: async key => { delete held[key]; } },
    fetch: (async (url: string, init: any) => {
      sent.push(`${new URL(url).pathname} ${init.headers.authorization ?? ''}`.trim());
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 });
      return answer(url, init);
    }) as typeof fetch,
  });
  return { account, held, sent };
}

it('a refused token is renewed once and the call sent once more', async () => {
  const { account, sent } = setup((_, init) => Response.json({}, { status: init.headers.authorization === 'Bearer access-new' ? 202 : 401 }));
  expect(await account.personRequest(person, 'POST', '/x', { a: 1 })).toEqual({ status: 202, data: {} });
  expect(sent).toEqual(['/x Bearer access-old', '/oauth/token', '/x Bearer access-new']);
  const never = setup(() => new Response('', { status: 401 }));
  expect((await never.account.personRequest(person, 'GET', '/x')).status).toBe(401);
  expect(never.sent).toHaveLength(3);
});

it('nothing is sent for a person who is not the one signed in', async () => {
  const { account, sent } = setup(() => Response.json({}));
  expect((await account.personRequest({ ...person, user_id: 'u2' }, 'GET', '/x')).status).toBe(401);
  expect((await account.personRequest({ ...person, server_url: 'https://other.test' }, 'GET', '/x')).status).toBe(401);
  await account.signOut();
  expect((await account.personRequest(person, 'GET', '/x')).status).toBe(401);
  expect(sent.filter(line => line.startsWith('/x'))).toEqual([]);
});

it('no connection is told apart from a refusal, and an answer that repeats a token is dropped', async () => {
  expect((await setup(() => { throw new TypeError('failed'); }).account.personRequest(person, 'GET', '/x')).status).toBe(0);
  expect((await setup(() => Response.json({}, { status: 503 })).account.personRequest(person, 'GET', '/x')).status).toBe(503);
  for (const secret of ['access-old', 'refresh-old']) {
    expect(await setup(() => Response.json({ echo: secret })).account.personRequest(person, 'GET', '/x')).toEqual({ status: 502 });
  }
});
