#!/usr/bin/env node
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';

const { values } = parseArgs({options:{
	fixture:{type:'string',default:'jade-cup'}, live:{type:'boolean'}, 'check-profile':{type:'boolean'}, packets:{type:'boolean'},
}});
assert.equal(values.fixture, 'jade-cup', 'Choose the jade-cup fixture.');
const live = values.live || values['check-profile'];
if (live) {
	const { buildRuntimeEnv, resolveRuntimeOptions } = await import('./runtime-config.mjs');
	const options = resolveRuntimeOptions([]);
	assert(['localhost','127.0.0.1'].includes(new URL(options.databaseUrl).hostname), 'Local settings only.');
	Object.assign(process.env,buildRuntimeEnv(options));
}
const vite = await createServer({ configFile:false, envFile:false, appType:'custom', logLevel:'error', optimizeDeps:{noDiscovery:true},
	server:{ middlewareMode:true, hmr:false, ws:false, watch:null }, resolve:{alias:{$lib:resolve('src/lib')}},
	plugins:[{name:'fixture-env',resolveId:id=>id==='$env/dynamic/private'?'\0fixture-env':undefined,
		load:id=>id==='\0fixture-env' ? (live?'export const env = process.env;':'export const env = {};') : undefined}],
});
const load = file => vite.ssrLoadModule('/src/lib/server/' + file + '.ts');
try {
	const { replayFeast, comparison, examplePackets, sceneModel, digest } = await load('evals/sceneEvidence');
	const report = await replayFeast();
	console.log(JSON.stringify(report,null,2));
	if (values.packets) {
		const target=resolve('.codex-run/scene');
		mkdirSync(target,{recursive:true});
		for (const [name,body] of Object.entries(await examplePackets())) {
			writeFileSync(resolve(target,'jade-cup-'+name+'.json'),JSON.stringify(body,null,2)+'\n');
		}
	}
	if (live) {
		const { resolveServiceGeneration } = await load('engine/llmSettings');
		const { closeDb } = await load('db/client');
		// Read a single already assigned profile. The comparison never opens a campaign.
		const service = await resolveServiceGeneration('classifier').finally(closeDb);
		const {profile,generation} = service;
		assert(profile?.providerType==='nanogpt' && generation.model===sceneModel && profile.apiKey,
			'The existing NanoGPT GLM 5.3 Flash profile is unavailable. No fallback.');
		const {generateServerTextWithMetrics} = await load('turn/provider');
		const {splitGmWorldUpdate} = await load('turn/gmLed');
		const settings = {model:sceneModel, temperature:0.3, maxTokens:1600, reasoningEffort:'off', maxRetries:0};
		console.log(JSON.stringify({provider:profile.providerType,settings}));
		if (values.live) {
			const dir = resolve('.codex-run/scene/live');
			mkdirSync(dir,{recursive:true});
			for (const [index,scenario] of report.gm.entries()) for (const name of (index%2 ? ['after','before'] : ['before','after'])) {
				const wire = await comparison(scenario.name,name==='after');
				const request = digest(wire.text + JSON.stringify(settings));
				const path = resolve(dir,scenario.name+'-'+name+'-'+request.slice(0,12)+'.json');
				if (existsSync(path)) {
					assert.equal(JSON.parse(readFileSync(path,'utf8')).request,request);
					console.log(JSON.stringify({scenario:scenario.name,name,cached:true}));
					continue;
				}
				let count = 0, bytes = 0;
				const reply = await generateServerTextWithMetrics({...wire.generation, ...settings, profile,
					signal:AbortSignal.timeout(120_000),onBeforeRequest:({serializedBody})=>{
						assert(++count===1,'One dispatch per example.');
						bytes = Buffer.byteLength(serializedBody);
						// The comparison must send exactly the messages and tool list graded offline.
						const before = JSON.parse(wire.text), actual = JSON.parse(serializedBody);
						assert(digest(JSON.stringify([before.messages,before.tools]))===digest(JSON.stringify([actual.messages,actual.tools])),
							'Fixture changed before dispatch.');
					}}).catch(error=>{
						throw new Error('Comparison stopped at '+scenario.name+' '+name+' ('+(error?.status ?? error?.name ?? 'provider error')+').');
					});
				const block = splitGmWorldUpdate(reply.text);
				const receipt = {scenario:scenario.name,name,request,count,bytes,settings,usage:reply.usage,
					model:reply.model,finish:reply.finishReason,tools:reply.toolCalls?.map(call=>call.name) ?? []};
				writeFileSync(path,JSON.stringify({...receipt,narration:block.narration,response:reply.text},null,2),{flag:'wx'});
				console.log(JSON.stringify(receipt));
			}
		}
	}
} finally {
	await vite.close();
}
