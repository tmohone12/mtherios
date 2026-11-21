<script lang="ts">
	import { onMount } from 'svelte';
	import { agentSettingLabels, type AgentSettingKey, type AgentSettingsDocument } from '$lib/contracts/agentTools';
	import type { ProjectImageStyle } from '$lib/contracts/imageStyle';
	import SourceMountSettings from './SourceMountSettings.svelte';
	import { Button, Disclosure } from '$lib/components/ui';

	type ScopeRow = { id: string; name?: string; title?: string; shelfId?: string };
	type SettingsView = { project: AgentSettingsDocument; game: AgentSettingsDocument | null; imageStyle: ProjectImageStyle; effective: Record<AgentSettingKey, boolean>; sources: Record<AgentSettingKey, string>; profiles: Array<{ service_id: string; model: string | null; enabled: boolean }> };
	let projects = $state<ScopeRow[]>([]);
	let games = $state<ScopeRow[]>([]);
	let projectId = $state('');
	let gameId = $state('');
	let view = $state<SettingsView | null>(null);
	let choices = $state<Partial<Record<AgentSettingKey, string>>>({});
	let stylePrompt = $state('');
	let busy = $state(false);
	let message = $state('');
	let requestNumber = 0;
	const groups: Array<{ title: string; description: string; keys: AgentSettingKey[] }> = [
		{ title: 'Run your conversations', description: 'Choose how the Assistant runs its tools. GM turns always use the recoverable runtime; saved runs keep their original runtime and selected model.', keys: ['assistantPiRuntime'] },
		{ title: 'At the game table', description: 'Give the GM tools to investigate the world and involve you in the scene.', keys: ['gmLed', 'gmInvestigation', 'gmResearch', 'gmAdaptiveResearch', 'gmNames', 'gmPlayerRolls', 'gmQuestions'] },
		{ title: 'Your writing Assistant', description: 'Control how the Assistant asks for direction and works on project material.', keys: ['assistantQuestions', 'assistantSubagents'] },
		{ title: 'Illustrate your world', description: 'Chat images and automatic project covers are independent choices.', keys: ['gmImages', 'assistantImages', 'automaticCovers'] },
	];
	const descriptions: Partial<Record<AgentSettingKey, string>> = {
		assistantPiRuntime: 'Saves tool activity so a run can recover after a restart. Off uses the older Assistant runtime.',
		gmLed: 'The GameMaster model runs the whole turn: it rolls its own dice, writes the passage and records what changed itself. No helper model decides the scene, the outcome or the state update. The same model writes the chapters, arcs and sagas of the story and how its characters changed in each chapter, with the Summaries and Character continuity models as backup. It looks records up only where "GM investigation" is on; each lookup or dice roll adds a request to the turn. Off: the older pipeline, where separate models set up the scene before narration and extract the changes after it.',
		gmInvestigation: 'Let the GM look things up with tools before it narrates. Each lookup re-sends the whole turn prompt, so this costs many more tokens. Off: one narration request per turn, and the GM cannot ask for rolls or questions mid-turn.',
		gmResearch: 'Allow research into available story and world sources.',
		gmAdaptiveResearch: 'Extra research for turns sent straight to the server (CLI and scripts). Turns from the story composer already plan their own research.',
		gmNames: 'Let the GM use the name generator.',
		gmPlayerRolls: 'Let the GM request a roll from you. GM dice remain available independently.',
		gmQuestions: 'Let the GM pause and ask you a question before continuing.',
		assistantQuestions: 'Let the Assistant pause for your answer.',
		assistantSubagents: 'Let the Assistant delegate batches of authoring work to helpers.',
		gmImages: 'Allow the GM to request artwork during a conversation.',
		assistantImages: 'Allow the Assistant to request artwork during a conversation.',
		automaticCovers: 'Project-wide cover generation. Change this in Project defaults.',
	};

	async function command(name: string, args: Record<string, unknown> = {}) {
		const response = await fetch('/api/engine/command', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storyId: '__app__', command: name, args }) });
		const body = await response.json();
		if (!response.ok || body.status !== 'succeeded') throw new Error(body.error ?? 'Unable to load tool settings.');
		return body.result;
	}

	function setView(value: SettingsView) {
		view = value;
		stylePrompt = value.imageStyle.prompt;
		const overrides = (gameId ? value.game : value.project)?.overrides ?? {};
		choices = Object.fromEntries((Object.keys(agentSettingLabels) as AgentSettingKey[]).map(key => [key, overrides[key] === undefined ? 'inherit' : String(overrides[key])]));
	}

	async function loadScope() {
		const request = ++requestNumber;
		busy = true; view = null; message = '';
		try {
			const value = await command('settings.agent.get', { projectId, ...(gameId ? { gameId } : {}) });
			if (request === requestNumber) setView(value);
		} catch (error) { if (request === requestNumber) message = String(error); }
		finally { if (request === requestNumber) busy = false; }
	}

	async function selectProject() {
		gameId = ''; busy = true;
		try { const result = await command('story.list', { shelfId: projectId }); games = result.stories ?? []; await loadScope(); }
		catch (error) { message = String(error); busy = false; }
	}

	onMount(() => {
		void (async () => {
			busy = true;
			try { const result = await command('shelf.list'); projects = result.shelves ?? []; projectId = projects[0]?.id ?? ''; if (projectId) await selectProject(); }
			catch (error) { message = String(error); }
			finally { busy = false; }
		})();
	});

	async function save() {
		if (!view) return;
		const current = gameId ? view.game! : view.project;
		const changes: Record<string, boolean | null> = {};
		for (const key of Object.keys(agentSettingLabels) as AgentSettingKey[]) {
			if (gameId && key === 'automaticCovers') continue;
			const value = choices[key] === 'inherit' ? undefined : choices[key] === 'true';
			if (value !== current.overrides[key]) changes[key] = value ?? null;
		}
		if (!Object.keys(changes).length) { message = 'No preferences changed.'; return; }
		busy = true; message = '';
		try { setView(await command('settings.agent.save', { projectId, ...(gameId ? { gameId } : {}), expectedRevision: current.revision, changes })); message = 'Tool preferences saved.'; }
		catch (error) { message = String(error); }
		finally { busy = false; }
	}

	async function saveStyle() {
		if (!view) return;
		busy = true; message = '';
		try {
			const result = await command('settings.image.save', { projectId, expectedRevision: view.imageStyle.revision, prompt: stylePrompt });
			view = { ...view, imageStyle: result.imageStyle };
			stylePrompt = result.imageStyle.prompt;
			message = 'Project image style saved.';
		} catch (error) { message = String(error); }
		finally { busy = false; }
	}
</script>

<section class="agent-preferences" aria-label="Agent tool preferences" aria-busy={busy}>
	<div class="scope">
		<label class="scope-field"><span class="ui-label">Project</span><select class="ui-select" bind:value={projectId} onchange={selectProject} disabled={busy}>{#each projects as project}<option value={project.id}>{project.name ?? project.title ?? project.id}</option>{/each}</select></label>
		<label class="scope-field"><span class="ui-label">Game override</span><select class="ui-select" bind:value={gameId} onchange={loadScope} disabled={busy || !projectId}><option value="">Project defaults</option>{#each games as game}<option value={game.id}>{game.title}</option>{/each}</select></label>
	</div>
	<p class="ui-hint scope-note">{gameId ? 'Editing this game only. Inherited choices follow your project preferences.' : 'Editing defaults for this project. Individual games can override these choices.'}</p>
	{#if view}
		{#each groups as group}
			<fieldset class="preference-group">
				<legend>{group.title}</legend>
				<p class="ui-hint group-description">{group.description}</p>
				{#each group.keys as setting}
					<label class="setting"><span class="setting-copy"><strong>{agentSettingLabels[setting]}</strong><small id={`agent-setting-hint-${setting}`}>{descriptions[setting]}</small><span class="effective" class:enabled={view.effective[setting]}>Saved: {view.effective[setting] ? 'On' : 'Off'} <span>· {view.sources[setting] === 'default' ? 'shipped default' : view.sources[setting]}</span></span></span>
						<select class="ui-select" aria-label={agentSettingLabels[setting]} aria-describedby={`agent-setting-hint-${setting}`} bind:value={choices[setting]} disabled={busy || (!!gameId && setting === 'automaticCovers')}>
							<option value="inherit">{gameId ? 'Use project default' : 'Use shipped default'}</option><option value="true">On</option><option value="false">Off</option>
						</select>
					</label>
				{/each}
			</fieldset>
		{/each}
		<div class="actions"><Button variant="primary" onclick={save} disabled={busy}>Save tool preferences</Button><Button variant="ghost" onclick={loadScope} disabled={busy}>Reload saved preferences</Button></div>
		<p class="ui-hint save-status" role="status">{busy ? 'Updating preferences…' : message}</p>
		<div class="model-note"><strong>Models are configured separately</strong><p>Assistant: {view.profiles.find(profile => profile.service_id === 'assistant' && profile.enabled)?.model ?? 'Configuration required'}<br />Batch helpers: {view.profiles.find(profile => profile.service_id === 'batchAuthoring' && profile.enabled)?.model ?? 'Configuration required'}</p><small>Choose these models in Settings → Models (Authoring).</small></div>
		<Disclosure summary="Project image style" class="image-style">
			<div class="image-style-body">
				<label class="scope-field">
					<span class="ui-label">Project image style instructions</span>
					<small>Revision {view.imageStyle.revision}. Applies to automatic covers and image tools in this project. Chat image switches and automatic covers remain independent.</small>
					<textarea class="ui-textarea" aria-label="Project image style instructions" bind:value={stylePrompt} maxlength="800" rows="4" disabled={busy}></textarea>
				</label>
				<div><Button onclick={saveStyle} disabled={busy || stylePrompt === view.imageStyle.prompt}>Save project image style</Button></div>
			</div>
		</Disclosure>
		<SourceMountSettings {projectId} />
	{:else if !busy && !projectId && !message}
		<p class="empty-state">Create a project in the Library to set GM and Assistant preferences.</p>
	{/if}
	{#if !view}<p class="ui-hint save-status" role="status">{busy ? 'Loading preferences…' : message}</p>{/if}
</section>

<style>
	.agent-preferences { display: grid; gap: var(--space-5); padding: 0; }
	.scope { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); padding: var(--space-4); border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.scope-field { display: grid; gap: 6px; min-width: 0; }
	.scope-note { margin-top: calc(var(--space-3) * -1); }
	.preference-group { min-width: 0; margin: 0; padding: var(--space-5) var(--space-5) var(--space-1); border: 0; border-radius: var(--r-lg); background: var(--bg-tertiary); }
	legend { float: left; width: 100%; padding: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / 1.3 var(--font-display); letter-spacing: -0.01em; }
	.group-description { clear: both; padding-top: 4px; }
	.setting { display: flex; justify-content: space-between; align-items: center; gap: var(--space-5); padding: var(--space-4) 0; box-shadow: inset 0 -1px 0 var(--border-secondary); }
	.setting:last-child { box-shadow: none; }
	.setting-copy { display: grid; gap: 4px; min-width: 0; }
	.setting strong { color: var(--text-primary); font-size: var(--fs-14); font-weight: var(--weight-medium); }
	small { display: block; color: var(--text-muted); font-size: var(--fs-12); line-height: var(--lh-ui); }
	.effective { justify-self: start; padding: 1px 8px; border-radius: var(--r-sm); background: var(--tint-2); color: var(--text-secondary); font-size: var(--fs-12); line-height: 1.5; }
	.effective.enabled { background: var(--accent-soft); color: var(--text-accent); }
	.effective span { color: var(--text-muted); }
	.setting .ui-select { flex-shrink: 0; width: 11rem; }
	.actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.save-status { min-height: 1.5em; margin-top: calc(var(--space-3) * -1); }
	.model-note { display: grid; gap: 6px; padding: var(--space-4); border-radius: var(--r-lg); background: var(--bg-tertiary); color: var(--text-secondary); font-size: var(--fs-13); overflow-wrap: anywhere; }
	.model-note strong { color: var(--text-primary); font-weight: var(--weight-medium); }
	.agent-preferences :global(.image-style) { background: var(--bg-tertiary); }
	.image-style-body { display: grid; gap: var(--space-3); padding-top: var(--space-2); }
	.empty-state { padding: var(--space-8) var(--space-4); color: var(--text-secondary); text-align: center; }
	@media (max-width: 700px) {
		.scope { grid-template-columns: 1fr; }
		.setting { align-items: flex-start; flex-direction: column; gap: var(--space-2); }
		.setting .ui-select { width: 100%; }
	}
</style>
