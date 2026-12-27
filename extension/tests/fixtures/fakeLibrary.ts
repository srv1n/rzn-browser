// The server's side of saved pages, strict: it refuses unknown fields and a second create with another body.
// Behaviour as in the backend's code on branch idx/saved-pages, 116420ef9 (27 Dec 2026): saved_pages.rs,
// index_push_items.rs, index_takedown.rs, indexes.rs and source_item_presentation.rs.
import { itemProblem } from '../../src/saved/item';

type Library = { index_id: string; surface_id: string; body: string; items: Map<string, { item: any; saved_at: number }>; removed: Set<string> };
export type Answer = { status: number; data?: unknown };

const CREATE = ['label', 'title', 'idempotency_key', 'embedding', 'dimension', 'source', 'runners'];
const only = (body: any, fields: string[]) => body && typeof body === 'object' && Object.keys(body).every(field => fields.includes(field));
const problem = (status: number, code: string): Answer => ({ status, data: { type: `urn:rzn:error:${code}`, title: code, status, detail: code, code } });

export class FakeLibrary {
  /** By user. */
  readonly libraries = new Map<string, Library>();
  readonly calls: { user: string; method: string; path: string; body: any; status: number }[] = [];
  /** Who a token belongs to. */
  users = new Map<string, string>([['access-1', '1b7c0f1e-0000-4000-8000-000000000001']]);
  /** Answers this instead, before anything else. */
  before: ((path: string, body: any) => Answer | undefined | Promise<Answer | undefined>) | undefined;
  /** Keys the server finds a fault in that the extension can't see. */
  bad = new Set<string>();
  /** Keys someone other than the person took out. */
  notAllowed = new Set<string>();
  /** So many pages, then no new one. */
  limit = 5_000;
  /** Pushed pages can be searched. Off: as before the first publish. */
  published = true;
  private clock = 0;

  pushes = () => this.calls.filter(call => call.path.endsWith('/items'));
  creates = () => this.calls.filter(call => call.path === '/api/indexes' && call.method === 'POST');
  saved = (user = [...this.users.values()][0]) => { const library = this.libraries.get(user); return library ? this.kept(library).map(({ item }) => item) : []; };
  private kept = (library: Library) => [...library.items.values()].filter(({ item }) => !library.removed.has(item.key) && !this.notAllowed.has(item.key));

  async handle(method: string, path: string, authorization: string | undefined, body: any): Promise<Answer> {
    const user = this.users.get((authorization ?? '').replace(/^Bearer /, '')) ?? '';
    const answer = await this.before?.(path, body) ?? (user ? this.answer(user, method, new URL(path, 'http://x'), body) : { status: 401 });
    this.calls.push({ user, method, path, body: structuredClone(body), status: answer.status });
    return answer;
  }

  private answer(user: string, method: string, { pathname: path, searchParams }: URL, body: any): Answer {
    const library = this.libraries.get(user);
    const ids = library && { index_id: library.index_id, surface_id: library.surface_id };
    const [, index, action] = /^\/api\/indexes\/([^/]+)(?:\/sources\/main\/(items|takedown))?$/.exec(path) ?? [];
    if (method === 'GET') {
      if (path === '/me') return { status: 200, data: { data: { id: user, roles: [], groups: [], is_anonymous: false } } };
      if (path === '/api/indexes') return { status: 200, data: { indexes: ids ? [{ ...ids, access: 'owner' }] : [], saved_pages: ids ?? null } };
      if (!index || action || searchParams.get('include') !== 'saved_pages') return { status: 405 };
      return library?.index_id === index ? this.list(library, Number(searchParams.get('limit') ?? 100), searchParams.get('after')) : { status: 404 };
    }
    if (method !== 'POST') return { status: 405 };
    // serde_json refuses half a surrogate pair, and with it the whole body; in JSON text only such a half is written as an escape.
    if (/\\ud[89a-f]/.test(JSON.stringify(body))) return { status: 400 };
    if (path === '/api/indexes') {
      const text = JSON.stringify(body);
      if (!only(body, CREATE) || body.label !== `saved-pages-${user.replace(/-/g, '')}` || !body.title || !body.idempotency_key || !body.runners?.job) return { status: 400 };
      if (library) return library.body === text ? { status: 200, data: { ...ids, state: 'ready' } } : { status: 409 };
      const n = this.libraries.size + 1;
      this.libraries.set(user, { index_id: `ix_${n}`, surface_id: `lib_${n}`, body: text, items: new Map(), removed: new Set() });
      return { status: 200, data: { index_id: `ix_${n}`, surface_id: `lib_${n}`, state: 'ready' } };
    }
    if (path === '/api/search') {
      if (!only(body, ['schema', 'kind', 'surface_id', 'query', 'page']) || body.schema !== 'rzn.search_intent/v1' || body.kind !== 'first_page'
        || !only(body.query, ['text', 'mode']) || !['auto', 'keyword', 'semantic', 'hybrid'].includes(body.query.mode) || !only(body.page, ['limit'])) return { status: 400 };
      if (library?.surface_id !== body.surface_id) return problem(404, 'surface_not_served');
      if (!this.published) return problem(404, 'no_active_search_version');
      const words = body.query.text.toLowerCase().split(/\s+/);
      const results = this.kept(library!).filter(({ item }) => words.every((word: string) => JSON.stringify(item).toLowerCase().includes(word)))
        .map((held, i) => { const { document_id: _, ...display_fields } = this.row(held); return { result_id: `r${i}`, unit_kind: 'passage', title: held.item.title, snippet: held.item.blocks[0].text, display_fields }; });
      return { status: 200, data: { results, next_cursor: null } };
    }
    if (!action || library?.index_id !== index) return { status: 404 };
    return action === 'items' ? this.push(library!, body) : this.takedown(library!, body);
  }

  private row = ({ item, saved_at }: { item: any; saved_at: number }) =>
    ({ item_key: item.key, document_id: `d ${item.key}`, title: item.title, link: item.url, saved_at, truncated: item.truncated != null, searchable: this.published });

  private list(library: Library, limit: number, after: string | null): Answer {
    if (!(limit >= 1 && limit <= 500)) return { status: 400 };
    const cursor = ({ item, saved_at }: { item: any; saved_at: number }) => `${String(saved_at).padStart(20, '0')}-${item.key}`;
    const rest = this.kept(library).filter(held => after === null || cursor(held) < after).sort((a, b) => cursor(a) < cursor(b) ? 1 : -1);
    const pages = rest.slice(0, limit);
    return { status: 200, data: { pages: pages.map(this.row), after: rest.length > limit ? cursor(pages[pages.length - 1]) : null } };
  }

  private push(library: Library, body: any): Answer {
    if (!only(body, ['type', 'items', 'save_again', 'allow_truncated']) || body.type !== 'rzn.items/v2' || !body.items?.length || body.items.length > 500) return { status: 400 };
    const not_taken: { key: string; reason: string }[] = [], documents: object[] = [], seen = new Set<string>();
    for (const item of body.items) {
      const held = library.items.get(item.key), removed = library.removed.has(item.key);
      const reason = item.truncated && !body.allow_truncated ? 'part_not_allowed'
        : itemProblem(item) || this.bad.has(item.key) || seen.has(item.key) || (item.truncated && item.truncated.returned_blocks !== item.blocks.length) ? 'bad_item'
        : this.notAllowed.has(item.key) ? 'not_allowed'
        : removed && !body.save_again ? 'removed'
        : (!held || removed) && this.kept(library).length >= this.limit ? 'saved_pages_limit'
        : item.truncated && held && !held.item.truncated && !removed ? 'full_kept' : undefined;
      seen.add(item.key);
      if (reason) { not_taken.push({ key: item.key, reason }); continue; }
      library.removed.delete(item.key);
      library.items.set(item.key, { item, saved_at: this.clock = Math.max(this.clock + 1, Date.now()) });
      documents.push({ key: item.key, document_id: `d ${item.key}` });
    }
    return { status: 202, data: { source_key: 'main', not_taken, job_id: documents.length ? 'j' : null, documents } };
  }

  private takedown(library: Library, body: any): Answer {
    if (!only(body, ['keys', 'immediate']) || !body.keys?.length) return { status: 400 };
    const known = body.keys.filter((key: string) => library.items.has(key)), not_found = body.keys.filter((key: string) => !library.items.has(key));
    for (const key of known) library.removed.add(key);
    return { status: 202, data: { source_key: 'main', immediate: false, taken_down: known.map((key: string) => ({ key, document_id: `d ${key}` })),
      ...(not_found.length ? { not_found } : {}), ...(known.length ? { visibility: 'removed from your library and from search' } : { note: 'No matching saved pages.' }) } };
  }
}
