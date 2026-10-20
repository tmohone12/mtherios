<script lang="ts">
	import { untrack } from 'svelte';
	import { KeyRound, ChevronDown, ChevronRight, Loader2, Eye } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { listBackendSecrets, revealBackendSecret, saveBackendSecretLeak } from '$lib/services/backendMemory';
	import { describeSecretLeakCondition, type SecretLeakCondition, type SecretListItem } from '$lib/contracts/secretLeaks';

	interface Props {
		open: boolean;
	}

	let { open }: Props = $props();

	type Draft = { factId: string; how: string; conditions: SecretLeakCondition[] };

	const serverStoryId = $derived(story.currentStory?.serverStoryId?.trim() || null);
	let collapsed = $state(false);
	let loadedFor = $state<string | null>(null);
	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let secrets = $state<SecretListItem[]>([]);
	let characters = $state<Array<{ id: string; name: string }>>([]);
	let locations = $state<Array<{ id: string; name: string }>>([]);
	let total = $state(0);
	let filter = $state('');
	let showRevealed = $state(false);
	let draft = $state<Draft | null>(null);
	let saving = $state<string | null>(null);
	let notice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);

	const names = $derived({
		entity: (id: string) => characters.find(row => row.id === id)?.name ?? locations.find(row => row.id === id)?.name ?? null,
		location: (id: string) => locations.find(row => row.id === id)?.name ?? null,
	});
	const visible = $derived.by(() => {
		const query = filter.trim().toLowerCase();
		return secrets.filter(secret => (showRevealed || !secret.revealed)
			&& (!query || `${secret.title} ${secret.statement} ${secret.subjectName ?? ''}`.toLowerCase().includes(query)));
	});
	const armedCount = $derived(secrets.filter(secret => secret.leak && !secret.revealed).length);
	const revealedCount = $derived(secrets.filter(secret => secret.revealed).length);

	function message(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}

	async function load(storyId: string) {
		loading = true;
		loadError = null;
		try {
			const result = await listBackendSecrets(storyId);
			if (serverStoryId !== storyId) return;
			secrets = result.secrets;
			characters = result.characters;
			locations = result.locations;
			total = result.total;
			loadedFor = storyId;
		} catch (error) {
			if (serverStoryId === storyId) loadError = message(error);
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		const storyId = serverStoryId;
		if (!open || !storyId || untrack(() => loadedFor) === storyId) return;
		void load(storyId);
	});

	function startEdit(secret: SecretListItem) {
		draft = { factId: secret.id, how: secret.leak?.how ?? '', conditions: secret.leak ? secret.leak.conditions.map(condition => ({ ...condition })) : [] };
		notice = null;
	}

	function addCondition(kind: SecretLeakCondition['kind']) {
		if (!draft || draft.conditions.length >= 6) return;
		const condition: SecretLeakCondition = kind === 'location'
			? { kind, locationId: locations[0]?.id ?? '' }
			: kind === 'asked'
				? { kind, entityId: secrets.find(secret => secret.id === draft?.factId)?.subjectEntityId ?? characters[0]?.id ?? '', times: 1 }
				: { kind, turn: 1 };
		draft = { ...draft, conditions: [...draft.conditions, condition] };
	}

	function removeCondition(index: number) {
		if (!draft) return;
		draft = { ...draft, conditions: draft.conditions.filter((_, i) => i !== index) };
	}

	async function saveDraft(clear = false) {
		if (!draft || !serverStoryId) return;
		const secret = secrets.find(row => row.id === draft?.factId);
		if (!secret) return;
		const incomplete = draft.conditions.some(condition => (condition.kind === 'location' && !condition.locationId) || (condition.kind === 'asked' && !condition.entityId));
		if (!clear && (incomplete || draft.conditions.length === 0)) {
			notice = { tone: 'error', text: 'Add at least one complete condition, or clear the conditions.' };
			return;
		}
		saving = secret.id;
		notice = null;
		try {
			const saved = await saveBackendSecretLeak(serverStoryId, {
				factId: secret.id, expectedVersion: secret.serverVersion,
				leak: clear ? null : { conditions: draft.conditions, ...(draft.how.trim() ? { how: draft.how.trim() } : {}) },
			});
			secrets = secrets.map(row => row.id === saved.id ? saved : row);
			draft = null;
			notice = { tone: 'info', text: clear ? 'Conditions cleared.' : 'Leak conditions saved.' };
		} catch (error) {
			notice = { tone: 'error', text: message(error) };
		} finally {
			saving = null;
		}
	}

	async function reveal(secret: SecretListItem) {
		if (!serverStoryId) return;
		saving = secret.id;
		notice = null;
		try {
			const saved = await revealBackendSecret(serverStoryId, { factId: secret.id, expectedVersion: secret.serverVersion });
			secrets = secrets.map(row => row.id === saved.id ? saved : row);
			notice = { tone: 'info', text: `Revealed: ${saved.title}.` };
		} catch (error) {
			notice = { tone: 'error', text: message(error) };
		} finally {
			saving = null;
		}
	}
</script>

{#if serverStoryId}
	<section class="secrets" aria-label="Secrets">
		<button type="button" class="header" onclick={() => collapsed = !collapsed} aria-expanded={!collapsed}>
			{#if collapsed}<ChevronRight size={14} />{:else}<ChevronDown size={14} />{/if}
			<KeyRound size={14} />
			<span>Secrets</span>
			<span class="muted">{armedCount} armed · {total} hidden{revealedCount ? ` · ${revealedCount} revealed` : ''}</span>
		</button>
		{#if !collapsed}
			<p class="hint">A secret is a hidden fact. Give it leak conditions and the narrator brings it out when one holds; the fact then becomes player knowledge with a source-linked event.</p>
			<div class="toolbar">
				<input type="search" placeholder="Filter secrets" bind:value={filter} />
				<label><input type="checkbox" bind:checked={showRevealed} /> show revealed</label>
				<button type="button" onclick={() => serverStoryId && load(serverStoryId)} disabled={loading}>Reload</button>
			</div>
			{#if notice}<p class={notice.tone === 'error' ? 'error' : 'info'} role="status">{notice.text}</p>{/if}
			{#if loading && !secrets.length}
				<p class="muted"><Loader2 size={14} class="spin" /> Loading secrets…</p>
			{:else if loadError}
				<p class="error">{loadError}</p>
			{:else if !visible.length}
				<p class="muted">{secrets.length ? 'No secrets match.' : 'No secret facts in this story yet.'}</p>
			{:else}
				<ul class="list">
					{#each visible.slice(0, 80) as secret (secret.id)}
						<li class:revealed={Boolean(secret.revealed)}>
							<div class="row">
								<div class="text">
									<strong>{secret.title}</strong>
									{#if secret.subjectName}<span class="muted"> · {secret.subjectName}</span>{/if}
									<p class="statement">{secret.statement}</p>
									{#if secret.revealed}
										<p class="muted">Revealed on turn {secret.revealed.turn} ({secret.revealed.by === 'author' ? 'by the author' : secret.revealed.conditionKind ?? 'condition'}).</p>
									{:else if secret.leak}
										<p class="muted">Leaks when {secret.leak.conditions.map(condition => describeSecretLeakCondition(condition, names)).join(', or ')}.{#if secret.leak.how} How: {secret.leak.how}{/if}</p>
										{#if Object.keys(secret.asks).length}<p class="muted">Asked so far: {Object.entries(secret.asks).map(([id, count]) => `${names.entity(id) ?? id} ×${count}`).join(', ')}</p>{/if}
									{:else}
										<p class="muted">No leak conditions; stays hidden until you reveal it.</p>
									{/if}
								</div>
								{#if !secret.revealed}
									<div class="actions">
										<button type="button" onclick={() => startEdit(secret)} disabled={saving === secret.id}>{secret.leak ? 'Edit' : 'Arm'}</button>
										<button type="button" onclick={() => reveal(secret)} disabled={saving === secret.id} title="Reveal now"><Eye size={13} /> Reveal</button>
									</div>
								{/if}
							</div>
							{#if draft?.factId === secret.id}
								<div class="editor">
									{#each draft.conditions as condition, index}
										<div class="condition">
											<span class="muted">when</span>
											{#if condition.kind === 'location'}
												<span>the player reaches</span>
												<select bind:value={condition.locationId}>{#each locations as location}<option value={location.id}>{location.name}</option>{/each}</select>
											{:else if condition.kind === 'asked'}
												<span>the player asks</span>
												<select bind:value={condition.entityId}>{#each characters as character}<option value={character.id}>{character.name}</option>{/each}</select>
												<input type="number" min="1" max="20" bind:value={condition.times} aria-label="times" /> <span>time(s)</span>
											{:else}
												<span>turn</span>
												<input type="number" min="1" bind:value={condition.turn} aria-label="turn" /> <span>is reached</span>
											{/if}
											<button type="button" onclick={() => removeCondition(index)} aria-label="Remove condition">×</button>
										</div>
									{/each}
									<div class="condition">
										<span class="muted">add:</span>
										<button type="button" onclick={() => addCondition('location')} disabled={!locations.length}>place</button>
										<button type="button" onclick={() => addCondition('asked')} disabled={!characters.length}>question</button>
										<button type="button" onclick={() => addCondition('turn')}>turn</button>
									</div>
									<label class="how">How it comes out (optional)<input bind:value={draft.how} maxlength="300" placeholder="a confession, a letter, a slip of the tongue…" /></label>
									<div class="condition">
										<button type="button" onclick={() => saveDraft(false)} disabled={saving === secret.id}>Save</button>
										{#if secret.leak}<button type="button" onclick={() => saveDraft(true)} disabled={saving === secret.id}>Clear conditions</button>{/if}
										<button type="button" onclick={() => draft = null}>Cancel</button>
									</div>
								</div>
							{/if}
						</li>
					{/each}
				</ul>
				{#if visible.length > 80}<p class="muted">Showing 80 of {visible.length}; narrow the filter to see more.</p>{/if}
			{/if}
		{/if}
	</section>
{/if}

<style>
	.secrets { border: 1px solid var(--border-primary); border-radius: .5rem; padding: .5rem .7rem; margin: .75rem 0; }
	.header { display: flex; align-items: center; gap: .4rem; width: 100%; background: none; border: 0; color: inherit; cursor: pointer; padding: .2rem 0; font-weight: 600; }
	.hint, .muted, .statement { color: var(--text-secondary); font-size: .8rem; margin: .25rem 0; }
	.statement { color: inherit; }
	.toolbar { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin: .4rem 0; }
	.toolbar input[type="search"] { flex: 1 1 10rem; }
	.list { list-style: none; padding: 0; margin: 0; display: grid; gap: .5rem; max-height: 28rem; overflow: auto; }
	.list li { border-top: 1px solid var(--border-primary); padding-top: .4rem; }
	.list li.revealed { opacity: .7; }
	.row { display: flex; gap: .5rem; justify-content: space-between; align-items: flex-start; }
	.text { min-width: 0; flex: 1; }
	.actions { display: flex; gap: .3rem; flex-shrink: 0; }
	.editor { margin: .4rem 0 .2rem; padding: .4rem; border: 1px dashed var(--border-primary); border-radius: .4rem; display: grid; gap: .35rem; }
	.condition { display: flex; flex-wrap: wrap; gap: .35rem; align-items: center; font-size: .8rem; }
	.condition input[type="number"] { width: 4rem; }
	.how { display: grid; gap: .2rem; font-size: .8rem; }
	input, select, button { padding: .3rem .5rem; border: 1px solid var(--border-primary); border-radius: .35rem; background: var(--bg-secondary); color: inherit; font-size: .8rem; }
	button { cursor: pointer; display: inline-flex; align-items: center; gap: .25rem; } button:disabled { opacity: .5; cursor: default; }
	.error { color: var(--color-danger, #d9534f); font-size: .8rem; }
	.info { font-size: .8rem; }
	:global(.secrets .spin) { animation: spin 1s linear infinite; }
	@keyframes spin { to { transform: rotate(360deg); } }
</style>
