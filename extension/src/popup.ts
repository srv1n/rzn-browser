import './popup.css';
import { RZN_STANDALONE_FIXTURE } from './buildInfo';
import { rpc } from './ui/rpc';
import { pageStatus, savedCall, type OpenPage, type PageSave } from './ui/savedPages';
import { standaloneCall } from './dashboard/account/standalone';
import { bindPopupActions, popupHtml, problemHtml, type Account, type PopupState, type Snapshot } from './ui/popupView';

const app=document.querySelector<HTMLElement>('#app')!;
// Outside #app, so a redraw does not replace it and a screen reader hears each change.
const live=document.body.appendChild(Object.assign(document.createElement('p'),{className:'sr-only'}));
live.setAttribute('role','status');
let shown='';
let refreshTimer:ReturnType<typeof setTimeout>|undefined;
let current:PopupState|null=null;
/** Set from the press until the worker answers, so a refresh in between can't undo "Saving…". */
let pressed:PageSave|null=null;
let revision=0;

// Re-render only when something changed, so the 2 s refresh never steals keyboard focus.
function show(html:string,bind:()=>void){if(html===shown)return;const focused=(document.activeElement as HTMLElement|null)?.id;shown=html;app.innerHTML=html;bind();if(focused)(app.querySelector<HTMLElement>(`#${focused}`)??(focused==='save-again'?app.querySelector<HTMLElement>('#save-page'):null))?.focus();}

function draw(state:PopupState){
  current=pressed?{...state,open:{...state.open,page:pressed}}:state;
  const drawn=current;
  const said=drawn.account.signed_in?pageStatus(drawn.open.page):'';
  if(live.textContent!==said)live.textContent=said;
  show(popupHtml(drawn),()=>bindPopupActions(app,drawn,{savePage,refresh}));
}

async function savePage(){
  if(pressed||!current)return;
  const state=current;
  pressed={state:'saving'};draw(state);
  let page:PageSave;
  try{page=await savedCall('page.save',{tab_id:state.tabId!});}
  catch(error){console.warn('[RZN popup]',error);page={state:'failed',why:'unknown'};}
  pressed=null;revision++; // an answer read before the press is stale
  draw({...current!,open:{...current!.open,page}});
}

export async function refresh(){
  if(refreshTimer)clearTimeout(refreshTimer);
  const started=revision;
  try{
    const [account,[tab]]=await Promise.all([standaloneCall<Account>('account.status'),chrome.tabs.query({active:true,currentWindow:true})]);
    const nothing:OpenPage={page:{state:'unsavable',why:'not_a_website'},site:null};
    const [snapshot,open]=await Promise.all([
      account.helper_access==='ready'?rpc<Snapshot>('status.snapshot').catch(()=>null):null,
      account.signed_in&&tab?.id!==undefined?savedCall('page.state',{tab_id:tab.id}):nothing,
    ]);
    if(started===revision)draw({account,open,snapshot,tabId:tab?.id,icon:tab?.favIconUrl||null});
  }catch(error){
    const retry=()=>app.querySelector('#retry')?.addEventListener('click',async()=>{await chrome.runtime.sendMessage({type:'RZN_WAKE_NATIVE',resetTerminal:true});await refresh();});
    if(!pressed)show(problemHtml(error),retry);
  }finally{refreshTimer=setTimeout(refresh,2000);}
}
if (RZN_STANDALONE_FIXTURE) {
  app.innerHTML = '<main class="hero"><h1>Standalone mode</h1><p>Offline fixture</p><a class="button primary wide" href="dashboard.html#account" target="_blank" rel="noopener">Open dashboard</a></main>';
} else {
  app.innerHTML='<p class="skeleton muted">One moment…</p>';
  void refresh();
}
