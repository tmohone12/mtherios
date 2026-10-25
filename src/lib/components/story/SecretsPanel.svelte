<script lang="ts">
	import { untrack } from 'svelte';
	import { Eye, KeyRound, MapPin, MessageCircleQuestion, Hash, RefreshCw, Save, X } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { listBackendSecrets, revealBackendSecret, saveBackendSecretLeak } from '$lib/services/backendMemory';
	import { describeSecretLeakCondition, type SecretLeakCondition, type SecretListItem } from '$lib/contracts/secretLeaks';
	import { Button, ConfirmButton, EmptyState, IconButton, Notice, Pill, SearchInput, Section, Switch } from '$lib/components/ui';

	interface Props {
		open: boolean;
	}

	let { open }: Props = $props();

	type Draft = { factId: string; how: string; conditions: SecretLeakCondition[] };

	const serverStoryId = $derived(story.currentStory?.serverStoryId?.trim() || null);
	let sectionOpen = $state(true);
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
	<Section title="Secrets" level={3} icon={KeyRound} collapsible bind:open={sectionOpen}>
		{#snippet actions()}
			<span class="ui-meta"><span>{armedCount} armed</span><span>{total} hidden</span>{#if revealedCount}<span>{revealedCount} revealed</span>{/if}</span>
		{/snippet}
		<div class="secrets">
			<p class="ui-hint">A secret is a hidden fact. Give it leak conditions and the narrator brings it out when one holds; the fact then becomes player knowledge with a source-linked event.</p>
			<div class="secrets-toolbar">
				<SearchInput label="Filter secrets" placeholder="Filter secrets" bind:value={filter} class="secrets-search" />
				<Switch label="Show revealed" bind:checked={showRevealed} />
				<IconButton label="Reload secrets" icon={RefreshCw} size="sm" disabled={loading} onclick={() => serverStoryId && load(serverStoryId)} />
			</div>
			{#if notice}<Notice tone={notice.tone === 'error' ? 'danger' : 'info'}>{notice.text}</Notice>{/if}
			{#if loading && !secrets.length}
				<p class="ui-hint" role="status">Loading secrets…</p>
			{:else if loadError}
				<Notice tone="danger">{loadError}</Notice>
			{:else if !visible.length}
				<EmptyState compact title={secrets.length ? 'No secrets match.' : 'No secret facts in this story yet.'} />
			{:else}
				<ul class="secrets-list">
					{#each visible.slice(0, 80) as secret (secret.id)}
						<li class:is-revealed={Boolean(secret.revealed)}>
							<div class="secret-row">
								<div class="secret-text">
									<p class="secret-title">{secret.title}{#if secret.subjectName}<span class="secret-subject"> · {secret.subjectName}</span>{/if}</p>
									<p class="secret-statement">{secret.statement}</p>
									{#if secret.revealed}
										<p class="ui-hint">Revealed on turn {secret.revealed.turn} ({secret.revealed.by === 'author' ? 'by the author' : secret.revealed.conditionKind ?? 'condition'}).</p>
									{:else if secret.leak}
										<p class="ui-hint"><Pill tone="warning">Armed</Pill> Leaks when {secret.leak.conditions.map(condition => describeSecretLeakCondition(condition, names)).join(', or ')}.{#if secret.leak.how} How: {secret.leak.how}{/if}</p>
										{#if Object.keys(secret.asks).length}<p class="ui-hint">Asked so far: {Object.entries(secret.asks).map(([id, count]) => `${names.entity(id) ?? id} ×${count}`).join(', ')}</p>{/if}
									{:else}
										<p class="ui-hint">No leak conditions; stays hidden until you reveal it.</p>
									{/if}
								</div>
								{#if !secret.revealed}
									<div class="secret-actions">
										<Button variant="ghost" size="sm" disabled={saving === secret.id} onclick={() => startEdit(secret)}>{secret.leak ? 'Edit' : 'Arm'}</Button>
										<ConfirmButton label="Reveal" confirmLabel="Reveal now" icon={Eye} tone="default" disabled={saving === secret.id} onconfirm={() => reveal(secret)} />
									</div>
								{/if}
							</div>
							{#if draft?.factId === secret.id}
								<div class="secret-editor">
									{#each draft.conditions as condition, index}
										<div class="condition">
											<span class="condition-word">When</span>
											{#if condition.kind === 'location'}
												<span>the player reaches</span>
												<select class="ui-select condition-select" aria-label="Place" bind:value={condition.locationId}>{#each locations as location}<option value={location.id}>{location.name}</option>{/each}</select>
											{:else if condition.kind === 'asked'}
												<span>the player asks</span>
												<select class="ui-select condition-select" aria-label="Character asked" bind:value={condition.entityId}>{#each characters as character}<option value={character.id}>{character.name}</option>{/each}</select>
												<input class="ui-input condition-number" type="number" min="1" max="20" bind:value={condition.times} aria-label="times" /> <span>time(s)</span>
											{:else}
												<span>turn</span>
												<input class="ui-input condition-number" type="number" min="1" bind:value={condition.turn} aria-label="turn" /> <span>is reached</span>
											{/if}
											<IconButton label="Remove condition" icon={X} size="sm" onclick={() => removeCondition(index)} />
										</div>
									{/each}
									<div class="condition">
										<span class="condition-word">Add</span>
										<button type="button" class="chip" disabled={!locations.length || draft.conditions.length >= 6} onclick={() => addCondition('location')}><MapPin size={14} aria-hidden="true" />Place</button>
										<button type="button" class="chip" disabled={!characters.length || draft.conditions.length >= 6} onclick={() => addCondition('asked')}><MessageCircleQuestion size={14} aria-hidden="true" />Question</button>
										<button type="button" class="chip" disabled={draft.conditions.length >= 6} onclick={() => addCondition('turn')}><Hash size={14} aria-hidden="true" />Turn</button>
									</div>
									<label class="secret-how"><span class="ui-label">How it comes out (optional)</span><input class="ui-input" bind:value={draft.how} maxlength="300" placeholder="a confession, a letter, a slip of the tongue…" /></label>
									<div class="secret-editor-actions">
										<Button variant="primary" size="sm" icon={Save} loading={saving === secret.id} onclick={() => saveDraft(false)}>Save</Button>
										{#if secret.leak}<Button variant="ghost" size="sm" disabled={saving === secret.id} onclick={() => saveDraft(true)}>Clear conditions</Button>{/if}
										<Button variant="ghost" size="sm" onclick={() => draft = null}>Cancel</Button>
									</div>
								</div>
							{/if}
						</li>
					{/each}
				</ul>
				{#if visible.length > 80}<p class="ui-hint">Showing 80 of {visible.length}; narrow the filter to see more.</p>{/if}
			{/if}
		</div>
	</Section>
{/if}

<style>
	.secrets { display: grid; gap: var(--space-3); min-width: 0; }
	.secrets-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
	.secrets-toolbar :global(.secrets-search) { flex: 1 1 12rem; }
	.secrets-list { display: grid; gap: var(--space-4); }
	.secrets-list li.is-revealed { opacity: 0.7; }
	.secret-row { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
	.secret-text { display: grid; flex: 1 1 auto; gap: 2px; min-width: 0; }
	.secret-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); overflow-wrap: anywhere; }
	.secret-subject { color: var(--text-muted); font-weight: var(--weight-regular); }
	.secret-statement { color: var(--text-secondary); font-size: var(--fs-14); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.secret-actions { display: flex; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-1); }
	.secret-editor { display: grid; gap: var(--space-3); margin-top: var(--space-3); padding: var(--space-3); border-radius: var(--r-lg); background: var(--tint-1); }
	.condition { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); color: var(--text-secondary); font-size: var(--fs-13); }
	.condition-word { color: var(--text-muted); }
	.condition-select { width: auto; min-width: 10rem; flex: 1 1 10rem; }
	.condition-number { width: 5rem; }
	.secret-how { display: grid; gap: 6px; }
	.secret-editor-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	@media (max-width: 639px) { .secret-row { flex-direction: column; } .secret-actions { justify-content: flex-start; } }
</style>
