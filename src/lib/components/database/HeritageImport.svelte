<script lang="ts">
	import { onMount } from 'svelte';
	import { BookOpen, Check, FileUp, Loader2 } from 'lucide-svelte';
	import { Button, Disclosure, Notice, Sheet } from '$lib/components/ui';
	import type { HeritageChange, HeritageImportSource, HeritagePreview } from '$lib/contracts/heritage';
	import { kinds } from './heritageEditor';

	let { sample, busy, error, onPreview, onSave, onClose }: {
		sample: boolean;
		busy: boolean;
		error: string;
		onPreview: (source: HeritageImportSource) => Promise<HeritagePreview>;
		onSave: (change: HeritageChange) => Promise<void>;
		onClose: () => void;
	} = $props();

	let preview = $state.raw<HeritagePreview>();
	let source = $state.raw<HeritageImportSource>();
	let name = $state('');
	let loading = $state(false);
	let problem = $state('');
	let picker = $state<HTMLInputElement>();
	const otherNames: Record<string, string> = { language: 'Language', religion: 'Religion', houseTradition: 'House tradition' };

	async function read(file?: File) {
		if (loading || busy) return;
		name = file?.name ?? 'Character-Definitions.xml';
		loading = true;
		problem = '';
		preview = undefined;
		try {
			if (file && file.size > 4 * 1_048_576) throw new Error('This file is too large. Choose a smaller character library.');
			source = file ? {xml: await file.text()} : {sample:true};
			preview = await onPreview(source);
		} catch (e) {
			problem = e instanceof Error ? e.message : 'Could not read these definitions.';
		} finally {
			loading = false;
		}
	}

	onMount(() => { if (sample) void read(); });
</script>

<Sheet open title="Import definitions" size="lg" {onClose} beforeClose={() => !busy}
	subtitle="Review the shared options before adding them to this story. Existing assignments stay as they are.">
	<div class="import">
		{#if !preview && !loading}
			<div class="choices">
				<input type="file" hidden bind:this={picker} accept=".xml,text/xml,application/xml" onchange={event => {
					const file = event.currentTarget.files?.[0];
					event.currentTarget.value = '';
					if (file) void read(file);
				}} />
				<Button icon={FileUp} onclick={() => picker?.click()}>Choose XML file</Button>
				<Button icon={BookOpen} onclick={() => void read()}>Preview examples</Button>
			</div>
			<p class="ui-hint">The example library includes High Valyrian, Lengii and the Court of Leng.</p>
		{/if}
		{#if problem}<Notice tone="danger">{problem}</Notice>{/if}
		{#if loading}<p role="status"><Loader2 class="animate-spin" size={16} aria-hidden="true" /> Reading {name}…</p>{/if}
		{#if preview}
			<div>
				<h3>{name}</h3>
				<p class="ui-hint">{preview.definitions.length + preview.presets.length + preview.otherDefinitions} definitions
					{#if preview.excludedExamples} · {preview.excludedExamples} example {preview.excludedExamples === 1 ? 'character excluded' : 'characters excluded'}{/if}
				</p>
			</div>
			{#each kinds as item (item.kind)}
				{@const rows = preview.definitions.filter(row => row.kind === item.kind)}
				{#if rows.length}
					<section>
						<h4>{item.plural}</h4>
						{#each rows as row (row.id)}
							{#if row.cues.length}
								<Disclosure summary={row.label} meta={row.cues.length + (row.cues.length === 1 ? ' note' : ' notes')}>
									{#each row.cues as cue (cue.id)}
										<div class="cue"><p class="ui-hint">{cue.topics.join(' · ')}</p><p>{cue.text}</p></div>
									{/each}
								</Disclosure>
							{:else}
								<p>{row.label}</p>
							{/if}
						{/each}
					</section>
				{/if}
			{/each}
			{#if preview.presets.length}
				<section><h4>Presets</h4>{#each preview.presets as preset (preset.id)}<p>{preset.label}</p>{/each}</section>
			{/if}
			{#if preview.otherDefinitions}
				<section><h4>Also included</h4>
					{#each preview.otherLabels ?? [] as item}<p>{otherNames[item.kind] ?? item.kind} · {item.label}</p>{/each}
					<p class="ui-hint">These stay in the library. This screen only edits race, bloodline and culture.</p>
				</section>
			{/if}
		{/if}
	</div>
	{#snippet footer()}
		<div class="footer">
			{#if error}<Notice tone="danger">{error}</Notice>{/if}
			<div class="choices">
				<Button variant="ghost" onclick={onClose} disabled={busy}>Cancel</Button>
				{#if preview && source}
					<Button variant="primary" icon={Check} loading={busy} onclick={() => {
						if (source) void onSave({action:'import', ...source});
					}}>Add to story</Button>
				{/if}
			</div>
		</div>
	{/snippet}
</Sheet>

<style>
	.import, .footer, section { display: grid; gap: var(--space-3); min-width: 0; overflow-wrap: anywhere; }
	.import { gap: var(--space-5); }
	h3 { font: 600 var(--fs-18)/1.3 var(--font-display); }
	h4 { font-size: var(--fs-14); font-weight: var(--weight-strong); color: var(--text-accent); }
	section, .cue { font-size: var(--fs-14); }
	.cue + .cue { margin-top: var(--space-3); }
	.choices { display: flex; gap: var(--space-2); flex-wrap: wrap; }
	.footer { flex: 1; }
	.footer .choices { justify-content: flex-end; }
</style>
