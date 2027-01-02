import './style.css';
import { RZN_STANDALONE_FIXTURE } from '../buildInfo';
import { mark } from '../ui/brand';
import { rpc, SupervisorUnreachable } from '../ui/rpc';
import { pendingSignIn } from './account/signin';
import { mountAccount } from './account';
import { standaloneCall } from './account/standalone';
import { mountActivity } from './activity';
import { mountLogs } from './logs';
import { mountRuns } from './runs';
import { advancedTabs, applicationError, DashboardRoute, mainTabs, tabLabels, tabs, unavailable } from './shared';
import { mountSaved } from './saved';
import { mountSettings } from './settings';
import { mountWorkflows } from './workflows';

const app = document.querySelector<HTMLElement>('#app');
let dispose: (() => void) | undefined;
let renderGeneration = 0;

export function route(hash = location.hash): DashboardRoute {
  const [path, queryString = ''] = hash.slice(1).split('?');
  const [tab = 'account', id] = path.split('/');
  return { tab: tabs.includes(tab) ? tab : 'account', id, query: new URLSearchParams(queryString) };
}

export async function render(): Promise<void> {
  if (!app) return;
  dispose?.(); dispose = undefined;
  const generation = ++renderGeneration;
  // A hash change during a slow mount starts a newer render; dispose the stale mount as soon
  // as it resolves instead of letting its timers leak.
  const adopt = (d: (() => void) | undefined) => {
    if (generation === renderGeneration) dispose = d;
    else d?.();
  };
  const current = route(RZN_STANDALONE_FIXTURE ? '#account' : location.hash);
  const link = (tab: string) => `<a class="${tab === current.tab ? 'active' : ''}" href="#${tab}" ${tab === current.tab ? 'aria-current="page"' : ''}>${tabLabels[tab]}</a>`;
  // With the helper connected its tools sit in the navigation; without it they stay under Settings › Advanced.
  const signingIn = current.tab === 'account' && (pendingSignIn() || current.query.get('signin') === '1');
  if (signingIn) app.innerHTML = '<main><p class="muted" role="status">Signing in…</p></main>';
  const helper = await helperConnected();
  if (generation !== renderGeneration) return;
  const advanced = helper || advancedTabs.includes(current.tab) ? `<span class="label nav-label">Advanced</span>${advancedTabs.map(link).join('')}` : '';
  app.innerHTML = `<aside class="sidebar"><div class="brand mark">${mark(24)}</div><nav aria-label="RZN">${(RZN_STANDALONE_FIXTURE ? ['account'] : mainTabs).map(link).join('')}${advanced}</nav></aside><main><p class="muted">${signingIn ? 'Signing in…' : 'Loading…'}</p></main>`;
  const main = app.querySelector<HTMLElement>('main')!;
  const navigate = (hash: string) => { location.hash = hash; };
  try {
    if (current.tab === 'runs') await mountRuns(main, rpc, current, { navigate });
    else if (current.tab === 'workflows') await mountWorkflows(main, rpc, current, { navigate });
    else if (current.tab === 'saved') adopt(await mountSaved(main));
    else if (current.tab === 'account') adopt(await mountAccount(main, standaloneCall, current, { settings: rpc }));
    else if (current.tab === 'activity') adopt(await mountActivity(main));
    else if (current.tab === 'logs') adopt(await mountLogs(main, rpc, current));
    else adopt(await mountSettings(main, rpc, current));
  } catch (error) {
    if (error instanceof SupervisorUnreachable) unavailable(main, error);
    else applicationError(main, error);
  }
}

/** The extension's worker knows whether the helper is connected; no answer means no helper. */
async function helperConnected(): Promise<boolean> {
  try { return (await standaloneCall<{ connected: boolean }>('account.helper', {})).connected === true; }
  catch { return false; }
}

export function startDashboard(): void {
  window.addEventListener('hashchange', () => { void render(); });
  void render();
}

if (app) startDashboard();
