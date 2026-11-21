<script lang="ts">
	import { ArrowDown, ArrowUp, Copy, Download, Plus, Save, Trash2, Upload } from 'lucide-svelte';
	import { Button, Disclosure, IconButton, Notice, Pill } from '$lib/components/ui';
	import { PROMPT_SECTION_TRIGGER_MAX, PROMPT_VARIABLES, REQUIRED_PROMPT_ENGINE_BLOCKS, type PromptPresetDocument, type PromptPresetSection, type PromptPresetSummary, type PromptPresetUse } from '$lib/contracts/promptPresets';

	interface Props { storyId: string | null; storyTitle?: string | null }
	let { storyId, storyTitle = null }: Props = $props();

	type ListResult = { presets: PromptPresetSummary[]; story: { storyId: string; selection: { presetId: string; revision: number } | null; effective: PromptPresetUse | null; newerRevision: boolean } | null };
	type PresetResult = { preset: PromptPresetSummary; revision: number; document: PromptPresetDocument; revisions: Array<{ revision: number; note: string; createdAt: string }> };
	type PreviewSection = { id: string; label: string; source: 'engine' | 'preset'; included: boolean; omittedReason: string | null; tokens: number; text: string };
	type Preview = { sections: PreviewSection[]; totalTokens: number };

	let list = $state<ListResult | null>(null);
	let editing = $state<PresetResult | null>(null);
	let draft = $state<PromptPresetDocument | null>(null);
	let draftName = $state('');
	let preview = $state<Preview | null>(null);
	let error = $state('');
	let status = $state('');
	let busy = $state(false);
	let importInput = $state<HTMLInputElement | null>(null);

	const variableNames = Object.keys(PROMPT_VARIABLES);

	async function command<T>(name: string, args: Record<string, unknown> = {}, scope = '__app__'): Promise<T> {
		const response = await fetch('/api/engine/command', { method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ storyId: scope, command: name, args }) });
		const body = await response.json().catch(() => ({}));
		if (!response.ok || body.status !== 'succeeded') throw new Error(body.error ?? `HTTP ${response.status}`);
		return body.result as T;
	}

	async function run(action: () => Promise<void>, message = '') {
		busy = true; error = ''; status = '';
		try { await action(); status = message; } catch (caught) { error = caught instanceof Error ? caught.message : String(caught); } finally { busy = false; }
	}

	async function loadList() { list = await command<ListResult>('prompts.presets.list', storyId ? { storyId } : {}); }

	async function openPreset(presetId: string, revision?: number) {
		editing = await command<PresetResult>('prompts.presets.get', { presetId, ...(revision ? { revision } : {}) });
		draft = $state.snapshot(editing.document) as PromptPresetDocument;
		draftName = editing.preset.name;
		await refreshPreview();
	}

	async function refreshPreview() {
		if (!draft) return;
		try { preview = await command<Preview>('prompts.presets.preview', { document: $state.snapshot(draft), ...(storyId ? { storyId } : {}) }); }
		catch (caught) { preview = null; error = caught instanceof Error ? caught.message : String(caught); }
	}

	$effect(() => {
		storyId;
		void run(async () => {
			await loadList();
			const current = list?.story?.effective?.presetId ?? list?.presets.find(preset => preset.isDefault)?.id ?? list?.presets[0]?.id;
			if (current) await openPreset(current, list?.story?.effective?.presetId === current ? list?.story?.effective?.revision : undefined);
		});
	});

	function selectForStory(presetId: string | null, revision?: number) {
		if (!storyId) return;
		void run(async () => {
			list = await command<ListResult>('prompts.presets.select', { storyId, presetId, ...(revision ? { revision } : {}) }, storyId);
		}, presetId ? `This story now uses the selected preset revision. Other stories are unchanged.` : 'This story now follows the default preset.');
	}

	function moveSection(index: number, delta: number) {
		if (!draft) return;
		const sections = [...draft.sections];
		const [section] = sections.splice(index, 1);
		sections.splice(Math.max(0, Math.min(sections.length, index + delta)), 0, section);
		draft.sections = sections;
		void refreshPreview();
	}

	function updateSection(index: number, change: Partial<PromptPresetSection>) {
		if (!draft) return;
		draft.sections[index] = { ...draft.sections[index], ...change } as PromptPresetSection;
	}

	function addSection() {
		if (!draft) return;
		const id = `style-${draft.sections.length + 1}-${Math.random().toString(36).slice(2, 6)}`;
		draft.sections = [...draft.sections, { kind: 'text', id, label: 'New style section', template: '', literal: false, enabled: true }];
	}

	function removeSection(index: number) {
		if (!draft) return;
		draft.sections = draft.sections.filter((_, position) => position !== index);
		void refreshPreview();
	}

	function saveRevision() {
		if (!editing || !draft) return;
		const presetId = editing.preset.id;
		void run(async () => {
			editing = await command<PresetResult>('prompts.presets.save', { presetId, expectedRevision: editing!.preset.currentRevision, name: draftName, document: $state.snapshot(draft) });
			draft = $state.snapshot(editing.document) as PromptPresetDocument;
			await loadList();
		}, 'Saved a new revision. Stories keep their current revision until you apply this one.');
	}

	function duplicate() {
		if (!editing) return;
		void run(async () => {
			const copy = await command<PresetResult>('prompts.presets.duplicate', { presetId: editing!.preset.id, revision: editing!.revision, name: `${draftName} (copy)` });
			await loadList();
			await openPreset(copy.preset.id);
		}, 'Duplicated the preset.');
	}

	function makeDefault() {
		if (!editing) return;
		void run(async () => {
			await command('prompts.presets.setDefault', { presetId: editing!.preset.id, revision: editing!.revision });
			await loadList();
		}, 'Stories without their own choice now use this revision.');
	}

	function exportPreset() {
		if (!editing) return;
		void run(async () => {
			const payload = await command<Record<string, unknown>>('prompts.presets.export', { presetId: editing!.preset.id, revision: editing!.revision });
			const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
			const link = Object.assign(document.createElement('a'), { href: url, download: `${editing!.preset.name.replace(/[^\w-]+/g, '-')}-r${editing!.revision}.json` });
			link.click();
			URL.revokeObjectURL(url);
		});
	}

	async function importPreset(event: Event) {
		const file = (event.target as HTMLInputElement).files?.[0];
		if (!file) return;
		await run(async () => {
			const imported = await command<PresetResult>('prompts.presets.import', JSON.parse(await file.text()));
			await loadList();
			await openPreset(imported.preset.id);
		}, 'Imported the preset.');
		if (importInput) importInput.value = '';
	}

	const effective = $derived(list?.story?.effective ?? null);
	const effectivePreset = $derived(list?.presets.find(preset => preset.id === effective?.presetId) ?? null);
	const defaultPreset = $derived(list?.presets.find(preset => preset.isDefault) ?? null);
	const previewById = $derived(new Map((preview?.sections ?? []).map(section => [section.id, section])));
</script>

<div class="presets">
	<div class="presets-story">
		{#if storyId}
			<p class="text-fg-soft">Narrator preset for <strong class="text-fg">{storyTitle ?? storyId}</strong>:
				{#if effective && effectivePreset}<strong class="text-fg">{effectivePreset.name}</strong> revision {effective.revision} ({effective.source === 'story' ? 'chosen for this story' : 'default'}){:else}built-in{/if}</p>
			{#if list?.story?.newerRevision && effectivePreset}
				<div><Button size="sm" disabled={busy} onclick={() => selectForStory(effectivePreset.id, effectivePreset.currentRevision)}>Apply revision {effectivePreset.currentRevision} to this story</Button></div>
			{/if}
			<label class="presets-field"><span class="ui-label">Use for this story</span>
				<select class="ui-select" disabled={busy}
					value={list?.story?.selection?.presetId ?? ''} onchange={(event) => selectForStory((event.target as HTMLSelectElement).value || null)}>
					<option value="">Follow the default{defaultPreset ? ` (${defaultPreset.name} r${defaultPreset.defaultRevision})` : ''}</option>
					{#each list?.presets ?? [] as preset (preset.id)}<option value={preset.id}>{preset.name} (latest r{preset.currentRevision})</option>{/each}
				</select>
			</label>
		{:else}
			<p class="text-fg-muted">Open a story to choose its preset. Stories without a choice use the default{defaultPreset ? `: ${defaultPreset.name} revision ${defaultPreset.defaultRevision}` : ''}.</p>
		{/if}
	</div>

	<div class="flex flex-wrap items-end gap-2">
		<label class="presets-field min-w-[12rem] flex-1"><span class="ui-label">Edit preset</span>
			<select class="ui-select" disabled={busy}
				value={editing?.preset.id ?? ''} onchange={(event) => void run(() => openPreset((event.target as HTMLSelectElement).value))}>
				{#each list?.presets ?? [] as preset (preset.id)}<option value={preset.id}>{preset.name}{preset.isDefault ? ' — default' : ''}</option>{/each}
			</select>
		</label>
		{#if editing}
			<label class="presets-field"><span class="ui-label">Revision</span>
				<select class="ui-select" disabled={busy}
					value={editing.revision} onchange={(event) => void run(() => openPreset(editing!.preset.id, Number((event.target as HTMLSelectElement).value)))}>
					{#each editing.revisions as revision (revision.revision)}<option value={revision.revision}>r{revision.revision}</option>{/each}
				</select>
			</label>
			<Button variant="ghost" icon={Copy} disabled={busy} onclick={duplicate}>Duplicate</Button>
			<Button variant="ghost" icon={Download} disabled={busy} onclick={exportPreset}>Export</Button>
		{/if}
		<Button variant="ghost" icon={Upload} disabled={busy} onclick={() => importInput?.click()}>Import</Button>
		<input bind:this={importInput} type="file" accept="application/json" class="hidden" onchange={importPreset} />
	</div>

	{#if error}<Notice tone="danger">{error}</Notice>{/if}
	{#if status}<Notice tone="success">{status}</Notice>{/if}

	{#if editing && draft}
		<label class="presets-field"><span class="ui-label">Preset name</span>
			<input class="ui-input" bind:value={draftName} /></label>
		<p class="ui-hint">Engine rules are locked and always follow current engine contracts. Style sections may use {variableNames.map(name => `{{${name}}}`).join(', ')}; a section built only from empty variables is left out.</p>
		<ol class="presets-sections">
			{#each draft.sections as section, index (section.id)}
				{@const rendered = previewById.get(section.id)}
				{@const locked = section.kind === 'engine' && REQUIRED_PROMPT_ENGINE_BLOCKS.includes(section.engineBlock)}
				<li class="preset-section">
					<div class="preset-section-head">
						<input type="checkbox" class="preset-check" aria-label="Include {section.label}" checked={section.enabled} disabled={busy || locked}
							onchange={(event) => { updateSection(index, { enabled: (event.target as HTMLInputElement).checked }); void refreshPreview(); }} />
						<span class="preset-section-label">{section.label}</span>
						<Pill>{section.kind === 'engine' ? (locked ? 'engine · required' : 'engine') : section.kind === 'text' && section.literal ? 'text · literal' : section.kind === 'text' && section.trigger ? 'style · situational' : 'style'}</Pill>
						<span class="preset-section-tokens">{rendered ? (rendered.included ? `${rendered.tokens} tokens` : `omitted (${rendered.omittedReason})`) : ''}</span>
						<IconButton size="sm" icon={ArrowUp} label="Move {section.label} up" disabled={busy || index === 0} onclick={() => moveSection(index, -1)} />
						<IconButton size="sm" icon={ArrowDown} label="Move {section.label} down" disabled={busy || index === draft.sections.length - 1} onclick={() => moveSection(index, 1)} />
						{#if section.kind === 'text'}<IconButton size="sm" icon={Trash2} label="Remove {section.label}" disabled={busy} onclick={() => removeSection(index)} />{/if}
					</div>
					{#if section.kind === 'text'}
						<textarea class="ui-code preset-template"
							value={section.template} spellcheck={false} disabled={busy}
							oninput={(event) => updateSection(index, { template: (event.target as HTMLTextAreaElement).value })} onchange={() => void refreshPreview()}></textarea>
						{#if !section.literal}
							<label class="presets-field"><span class="ui-label">Only when (leave empty to send every turn)</span>
								<input class="ui-input" maxlength={PROMPT_SECTION_TRIGGER_MAX} placeholder="When a battle or a duel is fought" disabled={busy}
									value={section.trigger ?? ''}
									oninput={(event) => updateSection(index, { trigger: (event.target as HTMLInputElement).value.trim() ? (event.target as HTMLInputElement).value : undefined })}
									onchange={() => void refreshPreview()} /></label>
						{/if}
					{:else if rendered?.text}
						<Disclosure summary="Show engine text" quiet><pre class="ui-code">{rendered.text}</pre></Disclosure>
					{/if}
				</li>
			{/each}
		</ol>
		<div class="flex flex-wrap items-center gap-2">
			<Button variant="ghost" icon={Plus} disabled={busy} onclick={addSection}>Add style section</Button>
			<Button variant="primary" icon={Save} disabled={busy} onclick={saveRevision}>Save as revision {editing.preset.currentRevision + 1}</Button>
			{#if !editing.preset.isDefault || editing.preset.defaultRevision !== editing.revision}
				<Button disabled={busy} onclick={makeDefault}>Make r{editing.revision} the default</Button>
			{/if}
			{#if preview}<span class="preset-section-tokens ml-auto">Rendered: {preview.totalTokens.toLocaleString()} tokens</span>{/if}
		</div>
	{/if}
</div>

<style>
	.presets { display: grid; gap: 12px; min-width: 0; }
	.presets-story { display: grid; gap: 8px; padding: 12px; border-radius: var(--r-md); background: var(--bg-primary); font-size: var(--fs-13); }
	.presets-field { display: grid; gap: 6px; min-width: 0; }
	.presets-sections { display: grid; gap: 8px; }
	.preset-section { display: grid; gap: 6px; min-width: 0; padding: 10px 12px; border-radius: var(--r-md); background: var(--bg-primary); }
	.preset-section-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: var(--fs-13); }
	.preset-check { width: 16px; height: 16px; }
	.preset-section-label { color: var(--text-primary); font-weight: var(--weight-medium); }
	.preset-section-tokens { margin-left: auto; color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
	.preset-template { min-height: 4.5rem; background: var(--bg-secondary); color: var(--text-primary); }
	.preset-template:disabled { opacity: 0.5; }
</style>
