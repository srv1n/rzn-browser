import { avatar, mark, markSvg } from './brand';
import { friendly } from './errors';
import { rpc } from './rpc';
import { savedCall, type OpenPage, type PageSave, type SaveFailure, type SiteSwitch, type Unsavable } from './savedPages';
import { standaloneCall } from '../dashboard/account/standalone';
import { loginWallsBanner } from '../dashboard/account/accounts';

export type Snapshot = {
  lost_saves?:number; supervisor_version:string; native_host_connected:boolean; extension_connected:boolean; paused:boolean;
  now_running:(Record<string, unknown> & { run_id?:string; workflow_id?:string })|null;
  fleet:Record<string, unknown>|null;
  recent_runs:unknown[]; flagged_workflows:number;
};
export type Account = { sources?:{cloud:boolean}; helper_access?:string; machine_signed_in?:boolean; signed_in:boolean; user_email?:string|null; user_id?:string|null; server_url?:string|null; fleet?:{ state?:string; login_walls?:string[] }|null };
/** Everything the popup shows: who is signed in, the open page, and what RZN is doing (when the app on this computer answers). */
export type PopupState = { account:Account; open:OpenPage; snapshot:Snapshot|null; tabId?:number; icon?:string|null };

const esc=(value:unknown)=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));

const icon=(paths:string,extra='')=>`<svg class="icon ${extra}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const icons={
  save:icon('<path d="M7 4h10v16l-5-4-5 4z"/>'),
  tick:icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  spinner:icon('<path d="M12 4a8 8 0 1 1-8 8"/>','spin'),
  clock:icon('<circle cx="12" cy="12" r="8"/><path d="M12 8v4.5l3 1.5"/>'),
  retry:icon('<path d="M19 12a7 7 0 1 1-2.2-5.1M19 4v4h-4"/>'),
  find:icon('<circle cx="11" cy="11" r="6"/><path d="M15.5 15.5L20 20"/>'),
};

const header=`<header class="top"><span class="mark">${mark(20)}</span></header>`;

const signIn={
  new:{title:'Welcome to RZN',line:'Save pages you like and find them again.',button:'Sign in'},
  removed:{title:'You are signed out',line:'Sign in again to save pages.',button:'Sign in'},
};
const signedOutHtml=(which:keyof typeof signIn)=>`${header}<main class="hero"><span class="hero-mark">${markSvg(40)}</span><h1>${signIn[which].title}</h1><p>${signIn[which].line}</p><a class="button primary wide" id="sign-in" href="dashboard.html#account?signin=1" target="_blank">${signIn[which].button}</a></main>`;

/** A problem as one title, one plain sentence and a retry; the raw detail goes to the console. */
export function problemHtml(error:unknown):string{
  const outdated=friendly(error,'RZN popup').kind==='outdated';
  return `${header}<main class="hero"><span class="hero-icon" aria-hidden="true">!</span><h1>${outdated?'RZN needs an update':'That didn’t work'}</h1><p>${outdated?'Update RZN on this computer, then try again.':'Please try again in a moment.'}</p><button id="retry" class="primary wide">Try again</button></main>`;
}

const failures:Record<SaveFailure,string>={
  unreadable:'We couldn’t read this page, so it isn’t saved.',
  server:'Something went wrong, so this page isn’t saved yet.',
  full:'Too many pages are waiting, so this one isn’t saved.',
  unknown:'That didn’t work, so this page isn’t saved yet.',
};
const unsavable:Record<Unsavable,string>={
  not_a_website:'This page can’t be saved.',
  private_window:'Pages in a private window are never saved.',
};
const WAITING='Will be saved when you’re back online';

/** What a screen reader hears when the page's state changes. */
export function pageStatus(page:PageSave):string{
  switch(page.state){
    case 'ready':return '';
    case 'saving':return 'Saving…';
    case 'saved':return 'Saved';
    case 'waiting':return WAITING;
    case 'failed':return failures[page.why]??failures.unknown;
    case 'unsavable':return unsavable[page.why];
  }
}

/** The one big control: a button to press, or what happened to the page. It keeps its id in every
 *  state with a button, so keyboard focus stays on it. */
function pageHtml(page:PageSave):string{
  const button=(look:string,glyph:string,text:string,rest='')=>`<button id="save-page" class="save ${look}" ${rest}>${glyph}<span>${text}</span></button>`;
  switch(page.state){
    case 'ready':return button('primary',icons.save,'Save this page');
    case 'saving':return button('primary busy',icons.spinner,'Saving…','aria-disabled="true"');
    case 'saved':return button('done',icons.tick,'Saved','aria-disabled="true"');
    case 'waiting':return button('later',icons.clock,WAITING,'aria-disabled="true"');
    case 'failed':return `<p class="failed" id="save-failed">${pageStatus(page)}</p>${button('primary',icons.retry,'Try again','aria-describedby="save-failed"')}`;
    case 'unsavable':return `<p class="cant">${pageStatus(page)}</p>`;
  }
}

/** The site's own icon when the tab has a web one, else its first letter. */
function siteIcon(site:string,url?:string|null):string{
  const letter=avatar(site,'site');
  return url&&/^(https:|data:image\/)/.test(url)?letter.replace('</span>',`<img src="${esc(url)}" alt=""></span>`):letter;
}

/** One line under the switch in every state; it names the site and says what is saved. */
function siteRow(site:SiteSwitch,url?:string|null):string{
  const name=`<b>${esc(site.site)}</b>`;
  const help=!site.on?`Saves each page you open on ${name}.`:site.skipped?'Not this page: it asks for a password or card number.':`Pages you open on ${name} are saved.`;
  return `<section class="site"><div class="row">${siteIcon(site.site,url)}<label class="row-text" for="site-switch"><b>Save everything here</b></label><input id="site-switch" class="switch" type="checkbox" role="switch" ${site.on?'checked':''} aria-describedby="site-help"></div><p id="site-help" class="help">${help}</p></section>`;
}

const topicRow=`<div class="row soon"><span class="row-text">Save by topic</span><span>Coming soon</span></div>`;

/** At most one quiet notice, the most urgent first. */
function notice(state:PopupState):string{
  const {account,snapshot}=state;
  const note=(text:string,button='')=>`<section class="notice"><p>${text}</p>${button}</section>`;
  if(snapshot?.now_running)return note(snapshot.now_running.origin==='agent'?'Your AI assistant is using this browser.':'RZN is working in the background.','<button id="stop">Stop</button>');
  const wall=account.fleet?.login_walls?.[0];
  if(wall)return loginWallsBanner([wall],'notice');
  const lost=Number(snapshot?.lost_saves)||0;
  if(lost)return note(lost===1?'1 page could not be saved.':`${lost} pages could not be saved.`);
  if(account.sources?.cloud===false)return note('Let RZN open sites and do tasks in this browser.<span id="workflow-error" role="alert" hidden></span>','<button id="take-workflows">Allow</button>');
  return '';
}

export function popupHtml(state:PopupState):string{
  const {account,open}=state;
  const loop=account.fleet?.state;
  if(['stopped_revoked','revoked','stopped_dormant','dormant'].includes(loop??''))return signedOutHtml('removed');
  if(!account.signed_in)return signedOutHtml('new');
  const who=account.user_email||account.user_id||'Your account';
  return `${header}<main>${pageHtml(open.page)}<div class="rows">${open.site?siteRow(open.site,state.icon):''}${topicRow}</div><a class="button find" id="find" href="dashboard.html#saved" target="_blank">${icons.find}<span>Find something I saved</span></a>${notice(state)}<footer><a class="who" href="dashboard.html#account" target="_blank" title="${esc(who)}">${esc(who)}</a><a href="dashboard.html#settings" target="_blank">Settings</a></footer></main>`;
}

/** What the popup's controls do. `savePage` shows "Saving…" at once; `refresh` draws the current state again. */
export type PopupHooks={savePage:()=>void|Promise<void>;refresh:()=>void|Promise<void>;call?:typeof rpc;own?:typeof standaloneCall;saved?:typeof savedCall};

export function bindPopupActions(root:ParentNode,state:PopupState,{savePage,refresh,call=rpc,own=standaloneCall,saved=savedCall}:PopupHooks):void{
  const page=state.open.page.state;
  if(page==='ready'||page==='failed')root.querySelector('#save-page')?.addEventListener('click',()=>{void savePage();});
  root.querySelector('#take-workflows')?.addEventListener('click',async event=>{
    const button=event.currentTarget as HTMLButtonElement;
    button.disabled=true;
    try{await own('account.set_source',{source:'cloud',enabled:true});await refresh();}
    catch{
      button.disabled=false;
      const error=root.querySelector<HTMLElement>('#workflow-error');
      if(error){error.hidden=false;error.textContent=' That didn’t work. Try again.';}
    }
  });
  // A site icon that fails to load falls back to the letter underneath it.
  root.querySelector('.avatar img')?.addEventListener('error',event=>(event.target as HTMLElement).remove());
  root.querySelectorAll?.('[data-site-cleared]').forEach(button=>button.addEventListener('click',()=>{void own('account.site_cleared',{system:(button as HTMLElement).dataset.siteCleared}).then(refresh);}));
  root.querySelector('#stop')?.addEventListener('click',()=>{void call('runs.cancel',{run_id:state.snapshot?.now_running?.run_id}).then(refresh);});
  root.querySelector('#site-switch')?.addEventListener('change',async event=>{
    const input=event.target as HTMLInputElement;
    // Not disabled while saving: disabling would drop keyboard focus. aria-busy marks the wait.
    if(input.getAttribute?.('aria-busy')==='true')return;input.setAttribute?.('aria-busy','true');
    try{await saved('site.set',{tab_id:state.tabId!,on:input.checked});}
    catch(error){
      console.warn('[RZN popup]',error);
      input.checked=!input.checked;input.removeAttribute?.('aria-busy');
      const help=root.querySelector<HTMLElement>('#site-help');if(help)help.textContent='That didn’t work. Please try again.';
      return;
    }
    await refresh();
  });
}
