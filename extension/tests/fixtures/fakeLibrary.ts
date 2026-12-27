// The server's side of saved pages, strict: it refuses unknown fields, a second create with another
// body, and a whole push for one bad item. Behaviour as read in the backend's route cards (27 Dec 2026).
import { itemProblem } from '../../src/saved/item';

type Library = { index_id: string; surface_id: string; body: string; items: Map<string, any>; removed: Set<string> };
export type Answer = { status: number; data?: unknown };

const CREATE = ['label', 'title', 'idempotency_key', 'embedding', 'dimension', 'source', 'runners'];
const only = (body: any, fields: string[]) => body && typeof body === 'object' && Object.keys(body).every(field => fields.includes(field));

export class FakeLibrary {
  /** By user. */
  readonly libraries = new Map<string, Library>();
  readonly calls: { user: string; method: string; path: string; body: any; status: number }[] = [];
  /** Who a token belongs to. */
  users = new Map<string, string>([['access-1', '1b7c0f1e-0000-4000-8000-000000000001']]);
  /** Answers this instead, before anything else. */
  before: ((path: string, body: any) => Answer | undefined | Promise<Answer | undefined>) | undefined;
  /** Keys refused by the server alone, for a reason the extension can't check. */
  refuse = new Set<string>();
  /** Not live yet: today's server refuses a push with an item marked `truncated`. */
  takesPartial = false;
  /** Not live yet (IDX-T-0127): the flag that lets a removed page in, the removed keys in the push answer, the key in a result. */
  saveAgain: string | undefined;
  namesRemoved = false;
  resultKeys = false;
  /** Pushed pages can be searched. Off: as before the index's first publish. */
  published = true;

  pushes = () => this.calls.filter(call => call.path.endsWith('/items'));
  creates = () => this.calls.filter(call => call.path === '/api/indexes');
  saved = (user = [...this.users.values()][0]) => [...(this.libraries.get(user)?.items.values() ?? [])];

  async handle(method: string, path: string, authorization: string | undefined, body: any): Promise<Answer> {
    const user = this.users.get((authorization ?? '').replace(/^Bearer /, '')) ?? '';
    const answer = await this.before?.(path, body) ?? (user ? this.answer(user, method, path, body) : { status: 401 });
    this.calls.push({ user, method, path, body: structuredClone(body), status: answer.status });
    return answer;
  }

  private answer(user: string, method: string, path: string, body: any): Answer {
    if (method === 'GET' && path === '/me') return { status: 200, data: { data: { id: user, roles: [], groups: [], is_anonymous: false } } };
    if (method !== 'POST') return { status: 405 };
    const library = this.libraries.get(user);
    if (path === '/api/indexes') {
      const text = JSON.stringify(body);
      if (!only(body, CREATE) || !body.label || !body.title || !body.idempotency_key || !body.runners?.job) return { status: 400 };
      if (library) return library.body === text ? { status: 200, data: { index_id: library.index_id, surface_id: library.surface_id, state: 'ready' } } : { status: 409 };
      if ([...this.libraries.values()].some(other => JSON.parse(other.body).label === body.label)) return { status: 409 };
      const n = this.libraries.size + 1;
      this.libraries.set(user, { index_id: `ix_${n}`, surface_id: `lib_${n}`, body: text, items: new Map(), removed: new Set() });
      return { status: 200, data: { index_id: `ix_${n}`, surface_id: `lib_${n}`, state: 'ready' } };
    }
    if (path === '/api/search') {
      if (!only(body, ['schema', 'kind', 'surface_id', 'query', 'page']) || body.schema !== 'rzn.search_intent/v1' || body.kind !== 'first_page'
        || !only(body.query, ['text', 'mode']) || !['auto', 'keyword', 'semantic', 'hybrid'].includes(body.query.mode) || !only(body.page, ['limit'])) return { status: 400 };
      if (library?.surface_id !== body.surface_id) return { status: 401 };
      if (!this.published) return { status: 404, data: { type: 'urn:rzn:error:no_active_search_version', title: 'No active search version', status: 404, detail: 'no active SearchVersion is available for the requested scope', code: 'no_active_search_version' } };
      const words = body.query.text.toLowerCase().split(/\s+/);
      const results = [...library!.items.values()].filter(item => words.every((word: string) => JSON.stringify(item).toLowerCase().includes(word)))
        .map((item, i) => ({ result_id: `r${i}`, unit_kind: 'passage', title: item.title, snippet: item.blocks[0].text, display_fields: { link: item.url }, ...(this.resultKeys ? { item_key: item.key } : {}) }));
      return { status: 200, data: { results, next_cursor: null } };
    }
    const [, index, action] = /^\/api\/indexes\/([^/]+)\/sources\/main\/(items|takedown)$/.exec(path) ?? [];
    if (!action || library?.index_id !== index) return { status: 404 };
    if (action === 'takedown') {
      if (!only(body, ['keys', 'immediate']) || !body.keys?.length) return { status: 400 };
      for (const key of body.keys) { library!.items.delete(key); library!.removed.add(key); }
      return { status: 202, data: { source_key: 'main', taken_down: body.keys.map((key: string) => ({ key })) } };
    }
    const again = this.saveAgain !== undefined && body?.[this.saveAgain] === true;
    if (!only(body, ['type', 'items', ...(this.saveAgain ? [this.saveAgain] : [])]) || body.type !== 'rzn.items/v2' || !body.items?.length || body.items.length > 500) return { status: 400 };
    if (body.items.some((item: any) => itemProblem(item) || (item.truncated && !this.takesPartial) || this.refuse.has(item.key)) || new Set(body.items.map((item: any) => item.key)).size !== body.items.length) return { status: 400 };
    const removed: string[] = [];
    for (const item of body.items) {
      if (again) library!.removed.delete(item.key);
      if (library!.removed.has(item.key)) removed.push(item.key); else library!.items.set(item.key, item);
    }
    return { status: 202, data: { source_key: 'main', job_id: 'j', documents: [], ...(this.namesRemoved ? { removed_keys: removed } : {}) } };
  }
}
