import { switchedOn } from '../capture';
import { avatar, mark, markSvg } from './brand';
import { friendly } from './errors';
import { rpc } from './rpc';
import { standaloneCall } from '../dashboard/account/standalone';
import { loginWallsBanner } from '../dashboard/account/accounts';

export type Snapshot = {
  lost_saves?:number; supervisor_version:string; native_host_connected:boolean; extension_connected:boolean; paused:boolean;
  now_running:(Record<string, unknown> & { run_id?:string; workflow_id?:string })|null;
  fleet:Record<string, unknown>|null;
  recent_runs:unknown[]; flagged_workflows:number;
};
export type Account = { sources?:{cloud:boolean}; helper_access?:string; machine_signed_in?:boolean; signed_in:boolean; user_email?:string|null; user_id?:string|null; server_url?:string|null; fleet?:{ state?:string; login_walls?:string[] }|null };
export type Settings = { capture_sites?:string[]; capture_index?:string; server_url?:string };
/** Everything the popup shows: the helper's snapshot, the account, settings and the active tab's site. */
export type PopupState = { snapshot:Snapshot|null; account:Account; settings:Settings; site:string|null; icon?:string|null };

const esc=(value:unknown)=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const DEFAULT_SERVER='https://app.rzn.ai';

const header=`<header class="top"><span class="mark">${mark(22)}</span><a class="top-link" href="dashboard.html#settings" target="_blank">Settings</a></header>`;

const signedOutHtml=(removed:boolean)=>`${header}<main class="hero"><span class="hero-mark">${markSvg(40)}</span><h1>${removed?'Signed out from the app':'Welcome to RZN'}</h1><p>Sign in to save the pages you choose and search them any time.</p><a class="button primary wide" id="sign-in" href="dashboard.html#account?signin=1" target="_blank">Sign in to RZN</a></main>`;

/** A problem as one title, one plain sentence and a retry; the raw detail goes to the console. */
export function problemHtml(error:unknown):string{
  const {title,line}=friendly(error,'RZN popup');
  return `${header}<main class="hero"><span class="hero-icon" aria-hidden="true">!</span><h1>${esc(title)}</h1><p>${esc(line)}</p><button id="retry" class="primary wide">Try again</button></main>`;
}

/** Whether pages of the tab's site are saved, and the list entry that covers it. */
function coveringEntry(sites:readonly string[],site:string):string|undefined{return sites.find(entry=>switchedOn([entry],site));}

/** The site's own icon when the tab has a web one, else its first letter. */
function siteIcon(site:string,icon?:string|null):string{
  const letter=avatar(site,'site');
  return icon&&/^(https:|data:image\/)/.test(icon)?letter.replace('</span>',`<img src="${esc(icon)}" alt=""></span>`):letter;
}

function siteCard(state:PopupState):string{
  const {site,settings}=state;
  if(!site)return `<section class="card site"><span class="label">This page</span><p class="quiet">Pages like this one can't be saved.</p></section>`;
  const sites=settings.capture_sites??[];const entry=coveringEntry(sites,site);const on=Boolean(entry);
  const where=settings.capture_index?`Pages you open here are saved to <b>${esc(settings.capture_index)}</b>.`:'Choose where pages go in <a href="dashboard.html#settings" target="_blank">Settings</a>.';
  const via=entry&&entry!==site?`<span class="via">via ${esc(entry)}</span>`:'';
  return `<section class="card site"><span class="label">This site</span><div class="row">${siteIcon(site,state.icon)}<label class="site-name" for="capture-switch"><span class="site-host">${esc(site)}</span>${via}</label><input id="capture-switch" class="switch" type="checkbox" role="switch" ${on?'checked':''} aria-describedby="capture-help"></div><p id="capture-help" class="quiet">${on?where:'Off. Nothing from this site leaves your browser.'}</p></section>`;
}

function notices(snapshot:Snapshot|null,own:Account):string{
  const running=snapshot?.now_running?`<section class="notice"><p>${snapshot.now_running.origin === 'agent' ? 'Agent session' : 'RZN is working in a background window.'}</p><button id="stop" class="quiet">Stop</button></section>`:'';
  return loginWallsBanner(own?.fleet?.login_walls??[],'notice')+running;
}

export function popupHtml(state:PopupState):string{
  const {account}=state;
  const loop=account.fleet?.state;
  const removed=loop==='stopped_revoked'||loop==='revoked';
  const lost=state.snapshot?.lost_saves;
  const warning=lost ? `<p role="alert">Saves lost since the helper started: ${esc(lost)}.</p>` : '';
  if(!account.signed_in||removed)return signedOutHtml(removed)+warning;
  const who=account.user_email||account.user_id||'your account';
  const take=account.sources?.cloud===false && loop!=='stopped_dormant'?
    '<button class="primary wide" id="take-workflows">Take workflows</button><span id="workflow-error" role="alert" hidden></span>':'';
  const capture=account.helper_access==='update'?
    '<p>Update the desktop helper to save pages and get workflow updates.</p>':
    state.snapshot?siteCard(state):'<p>Connect the desktop helper to save pages.</p>';
  const status=loop==='stopped_dormant'?'<span class="chip warn">Inactive</span>':'<span class="chip ok">Connected</span>';
  const server=(account.server_url||state.settings.server_url||DEFAULT_SERVER).replace(/\/+$/,'');
  return `${header}<main><section class="account">${avatar(who)}<div class="account-text"><span class="label">Signed in as</span><span class="who" title="${esc(who)}">${esc(who)}</span></div>${status}</section>${warning}${take}${capture}${notices(state.snapshot,account)}<a class="button primary wide" id="open-rzn" href="${esc(server)}" target="_blank" rel="noopener">Open RZN</a></main>`;
}

export function bindPopupActions(root:ParentNode,state:PopupState,refresh:()=>void|Promise<void>,call=rpc,own=standaloneCall):void{
  root.querySelector('#take-workflows')?.addEventListener('click',async event=>{
    const button=event.currentTarget as HTMLButtonElement;
    button.disabled=true;
    try{await own('account.set_source',{source:'cloud',enabled:true});await refresh();}
    catch{
      button.disabled=false;
      const error=root.querySelector<HTMLElement>('#workflow-error');
      if(error){error.hidden=false;error.textContent="Couldn't turn on workflows. Try again.";}
    }
  });
  // A site icon that fails to load falls back to the letter underneath it.
  root.querySelector('.avatar img')?.addEventListener('error',event=>(event.target as HTMLElement).remove());
  root.querySelectorAll?.('[data-site-cleared]').forEach(button=>button.addEventListener('click',()=>{void own('account.site_cleared',{system:(button as HTMLElement).dataset.siteCleared}).then(refresh);}));
  root.querySelector('#stop')?.addEventListener('click',()=>{void call('runs.cancel',{run_id:state.snapshot?.now_running?.run_id}).then(refresh);});
  root.querySelector('#capture-switch')?.addEventListener('change',async event=>{
    const input=event.target as HTMLInputElement;const site=state.site;if(!site)return;
    // Not disabled while saving: disabling would drop keyboard focus. aria-busy marks the wait.
    if(input.getAttribute?.('aria-busy')==='true')return;input.setAttribute?.('aria-busy','true');
    try{
      // Read the list fresh: this view may be older than the stored settings.
      const sites=(await call<Settings>('settings.get',{})).capture_sites??[];
      // Off removes whichever entry covers this site (it may be a parent domain); on adds the site.
      const next=input.checked?[...sites,site]:sites.filter(entry=>!switchedOn([entry],site));
      await call('settings.set',{patch:{capture_sites:next}});
    }catch(error){
      input.checked=!input.checked;input.removeAttribute?.('aria-busy');
      const help=root.querySelector('#capture-help');if(help)help.textContent=`Couldn't change this. ${friendly(error,'RZN popup').line}`;
      return;
    }
    await refresh();
  });
}
