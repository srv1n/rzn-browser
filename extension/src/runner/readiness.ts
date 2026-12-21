// One synchronous observation in the isolated world. The worker owns all timers.
// Nothing here depends on focus, the page's event loop scheduling a timeout,
// or a document-wide mutation count.
interface Readiness {
  context_selector: string;
  context_attribute: string;
  context_value: string;
  result_selector: string;
  empty_selector?: string;
  blocked_selector?: string;
  partial_selector?: string;
  loading_selector?: string;
  route_path?: string;
  route_query?: Record<string, string>;
}

type State = 'pending' | 'ready' | 'empty' | 'blocked' | 'partial';
const documentToken = crypto.getRandomValues(new Uint32Array(4)).join('-');

function matchesRoute(url: URL, spec: Readiness): boolean {
  return url.origin === location.origin && url.pathname === spec.route_path &&
    Object.entries(spec.route_query ?? {}).every(([name, value]) => {
      const values = url.searchParams.getAll(name);
      return values.length === 1 && values[0] === value;
    });
}

function visible(root: ParentNode, selector?: string): boolean {
  if (!selector) return false;
  return Array.from(root.querySelectorAll(selector)).some(el =>
    !el.closest('[hidden], [aria-hidden="true"]') && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility === 'visible');
}

function observe(spec: Readiness): State {
  if (visible(document, spec.blocked_selector)) return 'blocked';
  if (visible(document, spec.loading_selector)) return 'pending';
  const contexts = document.querySelectorAll(spec.context_selector);
  if (contexts.length !== 1) return 'pending';
  const context = contexts[0];
  const actual = spec.context_attribute === 'value' && 'value' in context
    ? context.value : context.getAttribute(spec.context_attribute);
  if (actual !== spec.context_value) return 'pending';

  // On server-rendered pages the input and results can be siblings. Require
  // the actual navigation URL as well as the displayed URL; history.replaceState
  // and an edited input cannot make an earlier response current.
  let root: ParentNode = context;
  if (spec.route_path) {
    const navigation = performance.getEntriesByType('navigation')[0];
    if (!navigation || !matchesRoute(new URL(navigation.name), spec) ||
        !matchesRoute(new URL(location.href), spec)) return 'pending';
    root = document;
  }
  const rows = visible(root, spec.result_selector);
  const empty = visible(root, spec.empty_selector);
  if (visible(root, spec.partial_selector) || (rows && empty)) return 'partial';
  if (empty) return 'empty';
  return rows ? 'ready' : 'pending';
}

export function probeReadiness(readiness?: Readiness) {
  return {
    document_token: documentToken,
    href: location.href,
    state: readiness ? observe(readiness) : 'ready' as State,
  };
}
