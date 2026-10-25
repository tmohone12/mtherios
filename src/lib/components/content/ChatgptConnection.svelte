<script lang="ts">
 import { onMount,untrack } from 'svelte';
 import { LogIn, LogOut, RefreshCw } from 'lucide-svelte';
 import type {AssistantConnection,AssistantConnectionState} from '$lib/contracts/assistantConnection';
 import { setChatgptCsrf,chatgptCsrfHeaders } from '$lib/services/chatgptBrowser';
 import { Button, Field, Notice } from '$lib/components/ui';
 type Account={key:string;label:string;state:string;expiresAt:number};
 type Status={supported:boolean;csrf:string;pending:boolean;notice:string|null;selection:{accountKey:string;model:string}|null;accounts:Account[];models:Array<{id:string;label:string}>;catalogLoaded?:boolean;connection:AssistantConnection|null;connectionError:string|null};
 type Props={
  projectId:string;gameId:string;onState:(state:AssistantConnectionState)=>void;
  /** The body is shown by the Assistant header's connection chip; the component stays mounted either way. */
  open?:boolean;
  /** Written here for the chip: 'ChatGPT · model', the configured provider, or the checking state. */
  label?:string;
  dot?:'ok'|'warn'|'error'|'off'|'busy';
  bodyId?:string;
 };
 let {projectId,gameId,onState,open=$bindable(false),label=$bindable(''),dot=$bindable('busy'),bodyId='assistant-connection'}:Props=$props();
 let status=$state<Status|null>(null),error=$state(''),busy=$state(false),accountKey=$state(''),model=$state('');
 let models=$state<Array<{id:string;label:string}>>([]);
 let modelsLoaded=$state(false),configuredConfirmed=$state(false);
 const choicePending=$derived(!!status?.selection&&(accountKey!==status.selection.accountKey||(!!model&&model!==status.selection.model)));
 const ready=$derived(!!status?.connection&&!busy&&!error&&!choicePending&&(status.connection.kind==='chatgpt'?!!status.accounts.find(a=>a.key===status!.selection?.accountKey&&!['disconnected','revoked','consent_missing','expired','revocation_unconfirmed'].includes(a.state)):configuredConfirmed));
 $effect(()=>{const value={scope,connection:status?.connection??null,ready};untrack(()=>onState(value));});
 let version=0,actionVersion=0,alive=false,poll:ReturnType<typeof setTimeout>|undefined;
 const selected=$derived(status?.accounts.find(account=>account.key===accountKey));
 const scope=$derived(JSON.stringify({projectId,gameId}));
 const summary=$derived(!status?'Checking connection':status.connection?.kind==='chatgpt'?`ChatGPT · ${status.connection.model}`:status.connection?.kind==='configured'?`${status.connection.provider} · ${status.connection.model}`:'Not connected');
 const summaryDot=$derived<'ok'|'warn'|'error'|'off'|'busy'>(ready?'ok':!status||busy?'busy':error||status.connectionError?'error':status.connection?'warn':'off');
 $effect(()=>{label=summary;dot=summaryDot;});
 async function request(action?:string,extra:Record<string,unknown>={}){
  const response=await fetch(action?'/api/chatgpt/session':'/api/chatgpt/session?'+new URLSearchParams({projectId,gameId}),action?{method:'POST',headers:{'Content-Type':'application/json',...chatgptCsrfHeaders()},body:JSON.stringify({projectId,gameId,action,...extra})}:{cache:'no-store'});
  const value=await response.json();if(!response.ok)throw Error(value.error??'ChatGPT connection failed.');return value;
 }
 async function load(){
  const current=++version,key=scope;
  try{
   const value=await request() as Status;if(!alive||current!==version||scope!==key)return;
   status=value;error='';setChatgptCsrf(value.csrf);
   if(!value.accounts.some(account=>account.key===accountKey)){accountKey=value.selection?.accountKey??value.accounts.at(-1)?.key??'';models=[];modelsLoaded=false;model='';}
   if(value.selection?.accountKey===accountKey){models=value.models;modelsLoaded=value.catalogLoaded??value.models.length>0;model=models.some(entry=>entry.id===value.selection!.model)?value.selection.model:'';}

   if(value.pending)poll=setTimeout(()=>void load(),2000);
  }catch(cause){if(alive&&current===version)error=(cause as Error).message;}
 }
 async function act(action:string,extra:Record<string,unknown>={}){
  if(busy)return;busy=true;error='';const key=scope,current=++actionVersion,requestedAccount=accountKey;
  if(action==='models'){models=[];modelsLoaded=false;}
  try{
   const value=await request(action,extra);
   if(!alive||key!==scope||current!==actionVersion||requestedAccount!==accountKey)return;
   if(action==='models'){if(value.accountKey!==requestedAccount)throw Error('The model catalog belongs to another account. Load the current account models again.');models=value.models;modelsLoaded=true;model=models.some(entry=>entry.id===model)?model:'';}
   else {status=value;setChatgptCsrf(value.csrf);if(action==='logout'){models=[];modelsLoaded=false;model='';}if(action==='select'){configuredConfirmed=value.connection?.kind==='configured';accountKey=value.selection?.accountKey??accountKey;open=false;}}
  }catch(cause){if(key===scope&&current===actionVersion)error=(cause as Error).message;}finally{if(key===scope&&current===actionVersion)busy=false;}
 }
 async function begin(){
  if(busy)return;
  // Open during the author gesture; only a one-time local launch ticket reaches JS.
  const popup=window.open('about:blank','_blank');if(popup)popup.opener=null;
  busy=true;error='';const key=scope;
  try{const value=await request('begin',{...(accountKey?{accountKey}:{})});if(!alive||key!==scope){popup?.close();return;}if(!popup){error='Your browser blocked sign-in. Allow popups for this local app and try again.';await request('cancel');return;}popup.location.replace(value.launchUrl);await load();}
  catch(cause){popup?.close();if(key===scope)error=(cause as Error).message;}finally{if(key===scope)busy=false;}
 }
 function accountChanged(){actionVersion++;busy=false;configuredConfirmed=false;error='';models=[];modelsLoaded=false;model='';if(selected&&!['disconnected','revoked','consent_missing','expired','revocation_unconfirmed'].includes(selected.state))void act('models',{accountKey,refresh:true});}
 onMount(()=>{alive=true;void load();return()=>{alive=false;version++;actionVersion++;clearTimeout(poll);};});
 $effect(()=>{scope;if(alive){version++;actionVersion++;busy=false;status=null;configuredConfirmed=false;accountKey='';model='';models=[];modelsLoaded=false;error='';clearTimeout(poll);void load();}});
 const unusable=(state:string)=>['disconnected','revoked','consent_missing','expired','revocation_unconfirmed'].includes(state);
</script>

<div class="connection" id={bodyId} hidden={!open}>
 <p class="status" role="status">{ready?`Ready to send via ${status?.connection?.kind==='chatgpt'?'ChatGPT plan':status?.connection?.kind==='configured'?status.connection.provider:''} · ${status?.connection?.model}`:choicePending?'Your new account or model choice is not active. Apply it before sending.':status?.connection?.kind==='configured'?'Choose ChatGPT below, or confirm the configured provider before sending.':'The Assistant cannot send until its connection is ready.'}</p>
 {#if status?.connectionError}<Notice tone="danger">{status.connectionError}</Notice>{/if}
 {#if error}<Notice tone="danger">{error}{#snippet actions()}<Button size="sm" icon={RefreshCw} disabled={busy} onclick={()=>{configuredConfirmed=false;void load();}}>Reload connection</Button>{/snippet}</Notice>{/if}
 <p class="ui-hint">This connection controls Assistant messages for {gameId?'the selected story':'these shelf documents'}. GM narration, images, batch jobs and indexing keep their own configured providers. ChatGPT offers story reads and reviewed edits without auxiliary model calls. Connection failures never fall back to another provider.</p>
 {#if !status}<p class="ui-hint" role="status">{error||'Checking the local connection…'}</p>{/if}
 {#if status && !status.supported}<Notice tone="info">This integration needs Windows protected credential storage. Keep using your configured service on this platform.</Notice>{/if}
 {#if status?.notice}<Notice tone="info">{status.notice}</Notice>{/if}
 {#if gameId && status?.supported}
  <Field label="ChatGPT account">
   {#snippet children(f)}<select class="ui-select" id={f.id} aria-label="ChatGPT account" value={accountKey} onchange={event=>{accountKey=event.currentTarget.value;accountChanged();}} disabled={busy||!!status?.pending}><option value="">Add account or workspace</option>{#each status?.accounts ?? [] as account}<option value={account.key}>{account.label} - {account.state}</option>{/each}</select>{/snippet}
  </Field>
  {#if status.pending}
   <Notice tone="info">Finish registration and plan consent in the OpenAI browser window. Your previous account is unchanged until validation.{#snippet actions()}<Button size="sm" variant="ghost" onclick={()=>act('cancel')} disabled={busy}>Cancel sign-in</Button>{/snippet}</Notice>
  {:else}
   <div class="actions"><Button variant="primary" icon={LogIn} onclick={begin} disabled={busy}>Continue with ChatGPT</Button></div>
  {/if}
  {#if selected}
   <p class="ui-hint" role="status">{selected.state==='connected'?'Connected. Choose an eligible model for this story.':selected.state==='consent_missing'?'Plan permission was not granted. Continue with ChatGPT to authorize it.':selected.state==='limit'?'The last request reached a ChatGPT usage limit. Review your app limits before trying again.':selected.state==='unsupported'?'The last model or request was unavailable for this plan. Choose another eligible model.':selected.state==='revocation_unconfirmed'?'Signed out locally. Remote revocation was not confirmed. You can disconnect MythEngine in ChatGPT Settings.':selected.state==='network'?'The last request could not complete. No automatic model retry was made.':'Disconnected or expired. Continue with ChatGPT to reconnect.'}</p>
   <div class="actions"><Button size="sm" icon={RefreshCw} onclick={()=>act('models',{accountKey,refresh:true})} disabled={busy||status.pending||unusable(selected.state)}>{modelsLoaded?'Refresh account models':'Load account models'}</Button></div>
   {#if modelsLoaded}<p class="ui-hint" role="status">{models.length} selectable {models.length===1?'model':'models'} returned for this account. ChatGPT Chat and Codex can show different catalogs.</p>{/if}
   {#if models.length}
    <Field label="ChatGPT model">
     {#snippet children(f)}<select class="ui-select" id={f.id} aria-label="ChatGPT model" bind:value={model} onchange={()=>{configuredConfirmed=false;}} disabled={busy}><option value="">Choose a model</option>{#each models as entry}<option value={entry.id}>{entry.label}</option>{/each}</select>{/snippet}
    </Field>
    <div class="actions"><Button onclick={()=>act('select',{accountKey,model})} disabled={busy||!model||unusable(selected.state)}>Use ChatGPT for this story</Button></div>
   {:else if modelsLoaded}<p class="ui-hint">This account catalog returned no selectable models. Check the selected account or workspace and its plan permission; a model shown in another OpenAI app may not be offered through this connection.</p>
   {:else}<p class="ui-hint">No current model catalog is loaded. Load the account models before choosing one; availability is checked again by inference.</p>{/if}
   <div class="actions"><Button size="sm" variant="ghost" icon={LogOut} onclick={()=>act('logout',{accountKey})} disabled={busy}>Sign out of this account</Button></div>
  {/if}
 {/if}
 {#if status?.connection?.kind==='configured'}
  <p class="ui-hint">Configured Assistant: {status.connection.provider} · {status.connection.model}. Its provider can charge separately from your ChatGPT plan.</p>
  <div class="actions"><Button onclick={()=>{error='';configuredConfirmed=true;accountKey=status?.selection?.accountKey??'';}} disabled={busy}>Confirm {status.connection.provider} for {gameId?'this story':'these shelf documents'}</Button></div>
 {:else if status?.selection}
  <div class="actions"><Button variant="ghost" onclick={()=>act('select',{accountKey:null})} disabled={busy}>Use configured service for this story</Button></div>
 {/if}
 <p class="ui-hint">Plan usage and app limits: <a class="ui-link" href="https://chatgpt.com/#settings/Usage" target="_blank" rel="noreferrer">ChatGPT Settings › Usage</a>. Subscription usage is not an API key; currency cost is not estimated here.</p>
</div>

<style>
 .connection{display:grid;gap:var(--space-3);min-width:0;max-height:min(40dvh,max(160px,calc(100dvh - 480px)));overflow:auto;overscroll-behavior:contain;padding:var(--space-1) var(--space-5) var(--space-4);box-shadow:0 1px 0 var(--border-secondary)}
 .connection[hidden]{display:none}
 .status{color:var(--text-primary);font-size:var(--fs-13);line-height:var(--lh-ui);overflow-wrap:anywhere}
 .actions{display:flex;flex-wrap:wrap;gap:var(--space-2)}
 @media (max-width:639px){.connection{padding-inline:var(--space-4)}}
</style>
