<script lang="ts">
 import {persistentProjectInspection} from '$lib/services/factionInspection';
 import { Search } from 'lucide-svelte';
 import { Button, Disclosure, Notice } from '$lib/components/ui';
 type Row=Record<string,any>;
 let {storyId,data,parentBusy=false,onrefresh}:{storyId:string|undefined;data:Row|null;parentBusy?:boolean;onrefresh:()=>void}=$props();
 let generation=0;
 let search=$state(''),extraEvents=$state<Row[]>([]);
 let saving=$state(false),message=$state(''),error=$state('');
 const empty=()=>({id:`relief_${crypto.randomUUID()}`,grant:'',route:'',authority:'',goal:'',supplierResource:'',recipientResource:'',deliveryDays:2,verification:false,verificationActor:'',verificationSubject:'',verificationExpected:0,verificationDeadline:0});
 let form=$state(empty());
 const blankEvidence=()=>({kind:'route',event:'',quote:'',location:'',faction:'',supplier:'',recipient:'',owner:'',means:'',limit:20,blocked:false,mode:'routine',consent:'not_required',reusable:false,reviewed:false});
 let evidence=$state(blankEvidence());
 const blankReport=()=>({project:'',event:'',claim:'',quote:'',result:'verified',reviewed:false});
 let report=$state(blankReport());
 const options=$derived(data?.authoring??{}),events=$derived([...new Map([...(options.events??[]),...extraEvents].map((e:Row)=>[e.id,e])).values()] as Row[]),actors=$derived((options.actors??[]) as Row[]),factions=$derived((options.factions??[]) as Row[]);
 const grants=$derived(events.filter(e=>e.metadata?.reliefExecutionGrant?.version===2||e.metadata?.reliefExecution?.projectId===form.id));
 const grant=$derived(grants.find(e=>e.id===form.grant)?.metadata.reliefExecutionGrant??grants.find(e=>e.id===form.grant)?.metadata.reliefExecution);
 const routes=$derived(events.filter(e=>grant&&e.metadata?.deliveryRoute&&e.metadata.deliveryRoute.locationId===grant.locationId));
 const authorities=$derived(events.filter(e=>grant&&e.metadata?.tollAuthority&&e.metadata.tollAuthority.factionId===grant.recipientId));
 const goals=$derived((options.goals??[]).filter((g:Row)=>g.factionId===grant?.supplierId));
 const inventories=$derived((options.resources??[]).filter((r:Row)=>r.status==='available'&&!r.issue));
 const projects=$derived(persistentProjectInspection(data?.projects).filter(p=>p.reusable));
 const decisionOwners=$derived(grant?[grant.ownerEntityId,factions.find(f=>f.id===grant.recipientId)?.authority?.ownerEntityId].filter(Boolean) as string[]:[]);
 const verificationSubjects=$derived(events.filter(e=>decisionOwners.length===2&&decisionOwners.every(id=>e.knownByActor?.includes(id))&&!['rumor','scheme'].includes(e.type)));
 const reportProject=$derived(projects.find(p=>p.id===report.project));
 const reportSources=$derived(events.filter(e=>e.knownByActor?.includes(reportProject?.verification?.recipientEntityId)&&e.worldTime&&(!e.metadata?.verificationReport||e.metadata.verificationReport.condition?.projectId===report.project)));
 const reportClaims=$derived((reportSources.find(e=>e.id===report.event)?.metadata?.actorClaims??[]).filter((c:Row)=>['learned','witnessed','shared'].includes(c.kind)&&c.knownBy?.includes(reportProject?.verification?.recipientEntityId)));
 const missing=$derived.by(()=>{
  const items:string[]=[];
  if(!grant)items.push('Select a reviewed execution authorization.');
  if(grant&&!factions.some(f=>f.id===grant.supplierId&&f.authority?.status==='ready'&&f.authority.ownerEntityId===grant.ownerEntityId))items.push('The recorded supplier owner is no longer authorized.');
  if(grant&&!factions.some(f=>f.id===grant.recipientId&&f.authority?.status==='ready'))items.push('The recipient needs an active, unambiguous decision owner.');
  if(!form.goal)items.push('Select an active objective owned by the supplier.');
  if(!form.supplierResource||!form.recipientResource)items.push('Select both available grain inventories.');
  if(!form.route)items.push('Select a matching committed route record.');
  if(!form.authority)items.push('Select the recipient’s committed toll authority.');
  if(form.grant&&grant&&!grants.find(e=>e.id===form.grant)?.knownByFaction?.includes(grant.supplierId))items.push('The supplier has not personally received the selected execution authority.');
  if(form.route&&grant&&!routes.find(e=>e.id===form.route)?.knownByFaction?.includes(grant.supplierId))items.push('The supplier has not personally learned the selected route.');
  if(form.authority&&grant&&!authorities.find(e=>e.id===form.authority)?.knownByFaction?.includes(grant.recipientId))items.push('The recipient has not personally learned the selected toll mandate.');
  if(grant&&[grant.supplierId,grant.recipientId].some(id=>factions.find(f=>f.id===id)?.eligible!==true))items.push('Both factions must be eligible for autonomous relief.');
  if(grant&&grant.meansEntityIds.some((id:string)=>!actors.some(a=>a.id===id&&['character','item'].includes(a.type))))items.push('The recorded execution means are unavailable.');
  if(typeof data?.reliefWorldDay!=='number')items.push('Establish canonical world time.');
  if(form.verification){
   if(!decisionOwners.includes(form.verificationActor))items.push('Select the authorized actor who must receive the report.');
   if(!verificationSubjects.some(e=>e.id===form.verificationSubject))items.push('Select a committed verification subject personally known to both owners.');
   if(typeof data?.reliefWorldDay==='number'&&!(form.verificationExpected>=data.reliefWorldDay&&form.verificationDeadline>=form.verificationExpected&&form.verificationDeadline<=data.reliefWorldDay+30))items.push('Set an ordered expected day and deadline within thirty world days.');
  }
  return items;
 });
 $effect(()=>{const id=storyId;generation++;search='';extraEvents=[];form=empty();evidence=blankEvidence();report=blankReport();message='';error='';saving=false;});
 function resetSources(){form.verificationActor='';form.verificationSubject='';form.verificationExpected=Number(data?.reliefWorldDay??0)+1;form.verificationDeadline=Number(data?.reliefWorldDay??0)+3;form.route='';form.authority='';form.goal='';form.supplierResource='';form.recipientResource='';}
 async function submit(operation:string,payload:Row){
  if(!storyId||saving||parentBusy)return;
  const ownStory=storyId,ownGeneration=generation;saving=true;error='';message='';
  try{
   const response=await fetch(`/api/factions/${encodeURIComponent(ownStory)}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operation,...payload})});
   const receipt=await response.json();if(storyId!==ownStory||generation!==ownGeneration)return;
   if(!response.ok)throw new Error(receipt.error??'Unable to save relief project.');
   const result=receipt.settlement??receipt;
   message=operation==='create-relief-project'?(receipt.repeated?'This project was already created.':'Relief project created. Its prerequisites will be checked before any negotiation or dispatch.'):operation==='record-verification-report'?'Sourced report recorded for this request. Review this project to check receipt; delivery remains unconfirmed.':operation==='record-relief-evidence'?'Existing evidence recorded. Actor knowledge was not changed.':`Project review: ${result.status}${result.reason?` (${result.reason})`:''}.`;
   if(['record-relief-evidence','record-verification-report'].includes(operation))extraEvents=[];
   onrefresh();
  }catch(e){if(storyId===ownStory&&generation===ownGeneration)error=e instanceof Error?e.message:'Unable to save relief project.';}
  finally{if(storyId===ownStory&&generation===ownGeneration)saving=false;}
 }
 async function findEvidence(){
  if(!storyId||saving||parentBusy||!search.trim())return;
  const ownStory=storyId,ownGeneration=generation;saving=true;error='';
  try{const response=await fetch(`/api/factions/${encodeURIComponent(ownStory)}?evidenceQuery=${encodeURIComponent(search)}`);const receipt=await response.json();if(storyId!==ownStory||generation!==ownGeneration)return;if(!response.ok)throw new Error(receipt.error??'Evidence search failed.');extraEvents=receipt.authoring?.events??[];message='Canonical evidence search updated the source choices.';}
  catch(e){if(storyId===ownStory&&generation===ownGeneration)error=e instanceof Error?e.message:'Evidence search failed.';}
  finally{if(storyId===ownStory&&generation===ownGeneration)saving=false;}
 }
 function create(replanId?:string){
  if(missing.length||!grant)return;
  const route=routes.find(e=>e.id===form.route)?.metadata.deliveryRoute,authority=authorities.find(e=>e.id===form.authority)?.metadata.tollAuthority;
  void submit(replanId?'replan-relief-project':'create-relief-project',{project:{id:replanId??form.id,objectiveId:form.goal,ownerEntityId:grant.ownerEntityId,executionProofId:form.grant,expectedStoryVersion:data?.serverVersion,...(!replanId&&form.verification?{verification:{recipientEntityId:form.verificationActor,subjectEventId:form.verificationSubject,expectedDay:Number(form.verificationExpected),deadlineDay:Number(form.verificationDeadline)}}:{}),...(replanId?{expectedProjectVersion:projects.find(p=>p.id===replanId)?.serverVersion}:{})},
   config:{supplierId:grant.supplierId,recipientId:grant.recipientId,supplierResourceId:form.supplierResource,recipientResourceId:form.recipientResource,locationId:grant.locationId,deliveryDays:Number(form.deliveryDays),maxTollDays:authority.maxDays,authoritySourceId:form.authority,routeSourceId:form.route,blocked:route.blocked}});
 }
 function recordEvidence(){
  const event=events.find(e=>e.id===evidence.event);if(!event||!evidence.reviewed)return;
  const value=evidence.kind==='route'?{locationId:evidence.location,blocked:evidence.blocked}:evidence.kind==='authority'?{factionId:evidence.faction,maxDays:Number(evidence.limit)}:{...(evidence.reusable?{scope:'relief_authority',version:2}:{scope:'relief_execution',projectId:form.id}),ownerEntityId:evidence.owner,supplierId:evidence.supplier,recipientId:evidence.recipient,locationId:evidence.location,meansEntityIds:[evidence.means],maxGrain:Number(evidence.limit),mode:evidence.mode,playerConsent:evidence.consent};
  void submit('record-relief-evidence',{evidence:{eventId:evidence.event,expectedVersion:event.serverVersion,evidence:evidence.quote,reviewedCanonicalEvidence:true,projection:{kind:evidence.kind,value}}});
 }
 function recordReport(){
  const event=reportSources.find(e=>e.id===report.event);if(!event||!reportProject||!report.reviewed||!report.claim)return;
  void submit('record-verification-report',{report:{projectId:report.project,eventId:event.id,expectedVersion:event.serverVersion,expectedProjectVersion:reportProject.serverVersion,claimText:report.claim,evidence:report.quote,result:report.result,reviewedSourcedReceipt:true}});
 }
</script>

<div class="relief">
 <div class="relief-head"><h4 class="relief-title">Relief projects</h4><p class="ui-hint">Each shipment keeps its own agreement, reservation and observed outcome. Existing projects remain in the ledger.</p></div>
 {#if error}<Notice tone="danger">{error}</Notice>{/if}{#if message}<Notice tone="info">{message}</Notice>{/if}
 <form class="relief-search" onsubmit={(event)=>{event.preventDefault();void findEvidence();}}>
  <label class="field"><span class="ui-label">Find canonical evidence</span><input class="ui-input" aria-label="Find canonical evidence" bind:value={search} placeholder="Source title or quoted words"/></label>
  <Button type="submit" size="sm" icon={Search} disabled={saving||parentBusy||!search.trim()}>Find evidence</Button>
 </form>
 <Disclosure summary="Create relief project">
  <div class="relief-body">
   <p class="ui-hint">Choose committed records. You can require one sourced verification report before dispatch. Reports never supply execution authority or physical delivery evidence.</p>
   <div class="fields">
    <label class="field"><span class="ui-label">Execution authorization</span><select class="ui-select" aria-label="Execution authorization" bind:value={form.grant} onchange={resetSources}><option value="">Select authorization</option>{#each grants as e}<option value={e.id}>{e.title}</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Supplier objective</span><select class="ui-select" aria-label="Supplier objective" bind:value={form.goal}><option value="">Select objective</option>{#each goals as g}<option value={g.id}>{g.label}</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Supplier grain</span><select class="ui-select" aria-label="Supplier grain" bind:value={form.supplierResource}><option value="">Select inventory</option>{#each inventories.filter((r:Row)=>r.factionId===grant?.supplierId) as r}<option value={r.id}>{r.name} — {r.available} available; {r.reserved} reserved</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Recipient grain</span><select class="ui-select" aria-label="Recipient grain" bind:value={form.recipientResource}><option value="">Select inventory</option>{#each inventories.filter((r:Row)=>r.factionId===grant?.recipientId) as r}<option value={r.id}>{r.name} — {r.available} available</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Route record</span><select class="ui-select" aria-label="Route record" bind:value={form.route}><option value="">Select route</option>{#each routes as e}<option value={e.id}>{e.title}{e.metadata.deliveryRoute.blocked?' (blocked)':''}</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Toll authority</span><select class="ui-select" aria-label="Toll authority" bind:value={form.authority}><option value="">Select authority</option>{#each authorities as e}<option value={e.id}>{e.title} — up to {e.metadata.tollAuthority.maxDays} days</option>{/each}</select></label>
    <label class="check wide"><input type="checkbox" bind:checked={form.verification}/> Require verification before dispatch</label>
    {#if form.verification}
     <label class="field"><span class="ui-label">Report recipient</span><select class="ui-select" aria-label="Report recipient" bind:value={form.verificationActor}><option value="">Select authorized actor</option>{#each actors.filter(a=>decisionOwners.includes(a.id)) as actor}<option value={actor.id}>{actor.name}</option>{/each}</select></label>
     <label class="field"><span class="ui-label">Verification subject</span><select class="ui-select" aria-label="Verification subject" bind:value={form.verificationSubject}><option value="">Select known source</option>{#each verificationSubjects as event}<option value={event.id}>{event.title}</option>{/each}</select></label>
     <label class="field"><span class="ui-label">Expected report world day</span><input class="ui-input" aria-label="Expected report world day" type="number" min={data?.reliefWorldDay??0} bind:value={form.verificationExpected}/></label>
     <label class="field"><span class="ui-label">Report deadline world day</span><input class="ui-input" aria-label="Report deadline world day" type="number" min={form.verificationExpected} max={(data?.reliefWorldDay??0)+30} bind:value={form.verificationDeadline}/></label>
     <p class="ui-hint wide">The named actor must receive a sourced claim about this exact source revision. Travel starts at recorded departure after verification. A missed deadline releases an undelivered reservation; it changes no relationship.</p>
    {/if}
    <label class="field"><span class="ui-label">Delivery interval in world days</span><input class="ui-input" type="number" min="1" max="5" bind:value={form.deliveryDays}/></label>
   </div>
   {#if form.supplierResource}<p class="ui-hint">Shared supplier pool: {inventories.find((r:Row)=>r.id===form.supplierResource)?.available??'Unknown'} grain available; {inventories.find((r:Row)=>r.id===form.supplierResource)?.reserved??'Unknown'} reserved across projects.</p>{/if}
   {#if missing.length}<ul class="missing" aria-label="Missing relief prerequisites">{#each missing as item}<li>{item}</li>{/each}</ul>{/if}
   {#if grant}<p class="ui-hint">{factions.find(f=>f.id===grant.supplierId)?.name} → {factions.find(f=>f.id===grant.recipientId)?.name}. Owner: {actors.find(a=>a.id===grant.ownerEntityId)?.name}.</p><p class="ui-hint">Maximum per shipment: {grant.maxGrain} grain. Contested or player-dependent execution waits for adjudication.</p>{/if}
   <div class="actions">
    <Button variant="primary" size="sm" onclick={()=>create()} disabled={saving||parentBusy||missing.length>0}>Create project</Button>
    <Button variant="ghost" size="sm" onclick={()=>{form.id=`relief_${crypto.randomUUID()}`;form.grant='';resetSources();message='Ready to author another shipment.';}} disabled={saving||parentBusy}>Start another shipment</Button>
   </div>
  </div>
 </Disclosure>
 <Disclosure summary="Review existing relief evidence">
  <div class="relief-body">
   <p class="ui-hint">Use this only when a committed event explicitly establishes every selected fact. Quote that event and review the fields. This records existing canon; it creates no event, knowledge, transport or consent. Uncertain reports cannot authorize execution.</p>
   <div class="fields">
    <label class="field"><span class="ui-label">Record kind</span><select class="ui-select" aria-label="Record kind" bind:value={evidence.kind}><option value="route">Route</option><option value="authority">Toll authority</option><option value="execution">Execution authorization</option></select></label>
    <label class="field"><span class="ui-label">Committed source</span><select class="ui-select" aria-label="Committed source" bind:value={evidence.event} onchange={()=>{evidence.quote='';evidence.reviewed=false;}}><option value="">Select source</option>{#each events.filter(e=>!['rumor','scheme'].includes(e.type)) as e}<option value={e.id}>{e.title}</option>{/each}</select></label>
    {#if evidence.kind!=='authority'}<label class="field"><span class="ui-label">Location</span><select class="ui-select" aria-label="Location" bind:value={evidence.location}><option value="">Select location</option>{#each actors.filter(a=>a.type==='location') as a}<option value={a.id}>{a.name}</option>{/each}</select></label>{/if}
    {#if evidence.kind==='route'}<label class="check"><input type="checkbox" bind:checked={evidence.blocked}/> Route is blocked</label>{/if}
    {#if evidence.kind==='authority'}<label class="field"><span class="ui-label">Recipient faction</span><select class="ui-select" aria-label="Recipient faction" bind:value={evidence.faction}><option value="">Select faction</option>{#each factions as f}<option value={f.id}>{f.name}</option>{/each}</select></label>{/if}
    {#if evidence.kind==='execution'}
     <label class="field"><span class="ui-label">Supplier</span><select class="ui-select" aria-label="Supplier" bind:value={evidence.supplier}><option value="">Select supplier</option>{#each factions as f}<option value={f.id}>{f.name}</option>{/each}</select></label>
     <label class="field"><span class="ui-label">Recipient</span><select class="ui-select" aria-label="Recipient" bind:value={evidence.recipient}><option value="">Select recipient</option>{#each factions as f}<option value={f.id}>{f.name}</option>{/each}</select></label>
     <label class="field"><span class="ui-label">Authorized decision owner</span><select class="ui-select" aria-label="Authorized decision owner" bind:value={evidence.owner}><option value="">Select owner</option>{#each actors.filter(a=>a.type==='character') as a}<option value={a.id}>{a.name}</option>{/each}</select></label>
     <label class="field"><span class="ui-label">Established means</span><select class="ui-select" aria-label="Established means" bind:value={evidence.means}><option value="">Select means</option>{#each actors.filter(a=>['character','item'].includes(a.type)) as a}<option value={a.id}>{a.name}</option>{/each}</select></label>
     <label class="field"><span class="ui-label">Execution mode</span><select class="ui-select" aria-label="Execution mode" bind:value={evidence.mode}><option value="routine">Routine authority</option><option value="contested">Contested; GM adjudication</option></select></label>
     <label class="field"><span class="ui-label">Player dependency</span><select class="ui-select" aria-label="Player dependency" bind:value={evidence.consent}><option value="not_required">Player choice not required</option><option value="pending">Player response pending</option><option value="confirmed">Consent recorded; still requires GM adjudication</option></select></label>
     <label class="check wide"><input type="checkbox" bind:checked={evidence.reusable}/> Source explicitly permits repeated shipments (otherwise one-off).</label>
    {/if}
    {#if evidence.kind!=='route'}<label class="field"><span class="ui-label">{evidence.kind==='authority'?'Maximum toll days':'Maximum grain per shipment'}</span><input class="ui-input" type="number" min="1" max={evidence.kind==='authority'?30:undefined} bind:value={evidence.limit}/></label>{/if}
   </div>
   {#if evidence.event}<blockquote class="quote">{events.find(e=>e.id===evidence.event)?.body}</blockquote>{/if}
   <label class="field"><span class="ui-label">Exact supporting quote</span><textarea class="ui-textarea" aria-label="Exact supporting quote" bind:value={evidence.quote} rows="3"></textarea></label>
   <label class="check"><input type="checkbox" bind:checked={evidence.reviewed}/> I reviewed the source: it explicitly establishes these canonical facts and limits.</label>
   <div class="actions"><Button variant="primary" size="sm" onclick={recordEvidence} disabled={saving||parentBusy||!evidence.reviewed||!evidence.event||!evidence.quote.trim()}>Record reviewed evidence</Button></div>
   <p class="ui-hint">Up to {options.sourceLimit??200} recent and supported committed sources are shown. Use Find evidence for older records.</p>
  </div>
 </Disclosure>
 <Disclosure summary="Review verification report">
  <div class="relief-body">
   <p class="ui-hint">Choose an actual committed report already received by the named actor. Quote its sourced claim. This records a learned claim; it establishes no physical delivery or relationship change.</p>
   <div class="fields">
    <label class="field"><span class="ui-label">Verification project</span><select class="ui-select" aria-label="Verification project" bind:value={report.project} onchange={()=>{report.event='';report.claim='';report.quote='';report.reviewed=false;}}><option value="">Select shipment request</option>{#each projects.filter(p=>p.verification) as project}<option value={project.id}>{project.objective} · {project.id.slice(-8)}</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Received report source</span><select class="ui-select" aria-label="Received report source" bind:value={report.event} onchange={()=>{report.claim='';report.quote='';report.reviewed=false;}}><option value="">Select personally received source</option>{#each reportSources as event}<option value={event.id}>{event.title} · {event.worldTime}</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Established actor claim</span><select class="ui-select" aria-label="Established actor claim" bind:value={report.claim}><option value="">Select exact received claim</option>{#each reportClaims as claim}<option value={claim.text}>{claim.text}</option>{/each}</select></label>
    <label class="field"><span class="ui-label">Report disposition</span><select class="ui-select" aria-label="Report disposition" bind:value={report.result}><option value="verified">Supports verification</option><option value="contradictory">Contradicts verification</option><option value="revoked">Revokes verification</option></select></label>
   </div>
   {#if reportProject}<p class="ui-hint">Receipt required by {actors.find(a=>a.id===reportProject.verification?.recipientEntityId)?.name??'the specified actor'}. Expected day {reportProject.verification?.expectedDay}; deadline day {reportProject.verification?.deadlineDay}.</p>{/if}
   {#if report.event}<blockquote class="quote">{reportSources.find(e=>e.id===report.event)?.body}</blockquote>{/if}
   <label class="field"><span class="ui-label">Report supporting quote</span><textarea class="ui-textarea" aria-label="Report supporting quote" rows="3" bind:value={report.quote}></textarea></label>
   <label class="check"><input type="checkbox" bind:checked={report.reviewed}/> I reviewed this exact request, source revision and personally received claim.</label>
   <div class="actions"><Button variant="primary" size="sm" onclick={recordReport} disabled={saving||parentBusy||!report.reviewed||!reportProject||!report.event||!report.claim||!report.quote.trim()}>Record sourced report</Button></div>
   {#if reportProject&&!reportSources.length}<p class="ui-hint">No personally received source with canonical world time is available. Use Find evidence for older records. Waiting creates no report.</p>{/if}
  </div>
 </Disclosure>
 {#each projects as project (project.id)}
  <article class="project">
   <p class="project-title">{project.objective}</p>
   <p class="ui-meta"><span>Shipment {project.id.slice(-8)}</span><span>{project.label}</span></p>
   <p>{project.nextStep}</p>
   <p>{project.reserved??0} grain reserved for this project. Arrival due: {project.dueWorldTime??'Not committed'}.</p>
   {#if project.confirmationSourceId}<p>Outcome receipt: {project.confirmationSourceId}</p>{/if}
   {#if project.verification}<p>Verification: {project.verification.status}. Report recipient: {actors.find(a=>a.id===project.verification?.recipientEntityId)?.name??'the specified actor'}. Expected day {project.verification.expectedDay}; deadline day {project.verification.deadlineDay}.</p>{#if project.verification.receipt}<p>Learned report receipt: {project.verification.receipt.eventId}. Physical delivery requires a separate observed outcome.</p>{/if}{#if ['contradictory','expired'].includes(project.verification.status)}<Notice tone="warning">Review the source and cancel any remaining undelivered commitment before authoring a new request. An accepted condition cannot be silently replaced.</Notice>{/if}{/if}
   <div class="actions">
    {#if ['replan','blocked','adjudication'].includes(project.phase)&&!['contradictory','expired'].includes(project.verification?.status)}<Button size="sm" onclick={()=>create(project.id)} disabled={saving||parentBusy||missing.length>0}>Reconsider with selected records</Button>{/if}
    <Button size="sm" onclick={()=>void submit('negotiation-step',{projectId:project.id,stepId:`manual:${crypto.randomUUID()}`})} disabled={saving||parentBusy}>Review this project</Button>
    {#if !['completed','failed','cancelled'].includes(project.phase)&&project.negotiationPhase!=='delivered'}<Button variant="ghost" size="sm" class="is-danger" onclick={()=>void submit('cancel-relief-project',{project:{id:project.id,expectedStoryVersion:data?.serverVersion,expectedProjectVersion:project.serverVersion}})} disabled={saving||parentBusy}>Cancel project</Button>{/if}
   </div>
  </article>
 {/each}
</div>

<style>
 .relief { display: grid; gap: var(--space-3); min-width: 0; margin-top: var(--space-3); }
 .relief-head { display: grid; gap: var(--space-1); }
 .relief-title { color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
 .relief-search { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
 .relief-search .field { flex: 1 1 14rem; }
 .relief-body { display: grid; gap: var(--space-3); min-width: 0; }
 .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
 .field { display: grid; gap: 6px; min-width: 0; }
 .wide { grid-column: 1 / -1; }
 .check { display: flex; align-items: flex-start; gap: var(--space-2); min-height: 32px; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
 .check input { flex-shrink: 0; margin-top: 3px; }
 .quote { margin: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); white-space: pre-wrap; overflow-wrap: anywhere; }
 .missing { display: grid; gap: var(--space-1); padding-left: 1.1em; color: var(--warning); font-size: var(--fs-13); line-height: var(--lh-ui); list-style: disc; }
 .actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
 .project { display: grid; gap: var(--space-1); min-width: 0; padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--accent-line); overflow-wrap: anywhere; }
 .project p:not(.ui-meta) { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
 .project .project-title { color: var(--text-primary); font-weight: var(--weight-medium); }
 @media (max-width: 639px) { .fields { grid-template-columns: minmax(0, 1fr); } .check { min-height: 44px; } }
</style>
