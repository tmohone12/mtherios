<script lang="ts">
	import { untrack } from 'svelte';
	import { Check, Eye, EyeOff, Hourglass, Pencil, X } from 'lucide-svelte';
	import { story } from '$lib/stores/story.svelte';
	import { listBackendWorldChronicle, reviewBackendWorldChronicle, runBackendWorldChronicle } from '$lib/services/backendMemory';
	import type { WorldChronicleCreativity, WorldChronicleEvent, WorldChronicleEventfulness, WorldChronicleReviewAction, WorldChronicleSpan } from '$lib/contracts/worldChronicle';
	import { describeChronicleOutcome, dismissedChronicleCount, groupChronicleEvents } from './worldChronicleView';
	import { Button, EmptyState, Notice, Pill, Section } from '$lib/components/ui';

	interface Props {
		open: boolean;
	}

	let { open }: Props = $props();

	const serverStoryId = $derived(story.currentStory?.serverStoryId?.trim() || null);
	let sectionOpen = $state(true);
	let span = $state<WorldChronicleSpan>('week');
	let eventfulness = $state<WorldChronicleEventfulness>('normal');
	let creativity = $state<WorldChronicleCreativity>('balanced');
	let settingsFor = $state<string | null>(null);
	let loadedFor = $state<string | null>(null);
	let events = $state<WorldChronicleEvent[]>([]);
	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let advancing = $state(false);
	let notice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);
	let showDismissed = $state(false);
	let editing = $state<{ id: string; title: string; body: string } | null>(null);
	let reviewing = $state<string | null>(null);
	let reviewError = $state<string | null>(null);

	const groups = $derived(groupChronicleEvents(events, showDismissed));
	const dismissedCount = $derived(dismissedChronicleCount(events));
	const pendingCount = $derived(events.filter(event => event.status === 'proposed').length);

	function message(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}

	async function load(storyId: string) {
		loading = true;
		loadError = null;
		try {
			const result = await listBackendWorldChronicle(storyId);
			if (serverStoryId !== storyId) return;
			events = result.events;
			loadedFor = storyId;
			// The drawer starts from the dials the story last used.
			if (settingsFor !== storyId) {
				eventfulness = result.settings.eventfulness;
				creativity = result.settings.creativity;
				settingsFor = storyId;
			}
		} catch (error) {
			if (serverStoryId === storyId) loadError = message(error);
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		const storyId = serverStoryId;
		if (!open || !storyId) return;
		untrack(() => {
			if (loadedFor !== storyId) { events = []; editing = null; notice = null; }
			void load(storyId);
		});
	});

	async function advance() {
		const storyId = serverStoryId;
		if (!storyId || advancing) return;
		advancing = true;
		notice = null;
		try {
			const outcome = await runBackendWorldChronicle(storyId, { span, eventfulness, creativity });
			if (serverStoryId !== storyId) return;
			notice = describeChronicleOutcome(outcome);
			await story.refreshCampaignProjection();
			await load(storyId);
		} catch (error) {
			if (serverStoryId === storyId) notice = { tone: 'error', text: message(error) };
		} finally {
			advancing = false;
		}
	}

	async function review(event: WorldChronicleEvent, action: WorldChronicleReviewAction, edits?: { title: string; body: string }) {
		const storyId = serverStoryId;
		if (!storyId || reviewing) return;
		reviewing = event.id;
		reviewError = null;
		try {
			await reviewBackendWorldChronicle(storyId, { eventId: event.id, action, ...(edits ? { title: edits.title.trim(), body: edits.body.trim() } : {}) });
			if (editing?.id === event.id) editing = null;
			await story.refreshCampaignProjection();
			await load(storyId);
		} catch (error) {
			reviewError = message(error);
		} finally {
			reviewing = null;
		}
	}

	function stakesTone(stakes: string | null): 'success' | 'warning' | 'danger' {
		return stakes === 'high' ? 'danger' : stakes === 'medium' ? 'warning' : 'success';
	}
</script>

<Section title="World Chronicle" level={3} icon={Hourglass} collapsible bind:open={sectionOpen}>
	{#snippet actions()}
		{#if pendingCount > 0}<Pill tone="warning">{pendingCount} to review</Pill>{/if}
	{/snippet}
	<div class="chronicle">
		<p class="ui-hint">Let time pass off-screen. Happenings that matter wait here for your review; low-stakes ones are accepted automatically. Accepted happenings reach the GM as recent world events.</p>
		{#if !serverStoryId}
			<p class="ui-hint">Available for stories saved on the server.</p>
		{/if}
		<div class="dials">
			<label class="dial"><span class="ui-label">Time to pass</span>
				<select class="ui-select" aria-label="Time to pass" bind:value={span} disabled={!serverStoryId || advancing}>
					<option value="day">Day</option>
					<option value="week">Week</option>
					<option value="season">Season</option>
				</select>
			</label>
			<label class="dial"><span class="ui-label">Eventfulness</span>
				<select class="ui-select" aria-label="Eventfulness" bind:value={eventfulness} disabled={!serverStoryId || advancing}>
					<option value="quiet">Quiet</option>
					<option value="normal">Normal</option>
					<option value="turbulent">Turbulent</option>
				</select>
			</label>
			<label class="dial"><span class="ui-label">Creativity</span>
				<select class="ui-select" aria-label="Creativity" bind:value={creativity} disabled={!serverStoryId || advancing}>
					<option value="grounded">Grounded</option>
					<option value="balanced">Balanced</option>
					<option value="wild">Wild</option>
				</select>
			</label>
		</div>
		<div>
			<Button variant="secondary" icon={Hourglass} loading={advancing} onclick={advance} disabled={!serverStoryId || advancing}>{advancing ? 'The world moves on…' : 'Advance the world'}</Button>
		</div>
		{#if notice}
			<Notice tone={notice.tone === 'error' ? 'danger' : 'info'}>{notice.text}</Notice>
		{/if}
		{#if loadError}
			<Notice tone="danger">Could not load the chronicle: {loadError}</Notice>
		{/if}
		{#if reviewError}
			<Notice tone="danger">{reviewError}</Notice>
		{/if}

		{#if loading && events.length === 0}
			<p class="ui-hint" role="status">Loading the chronicle…</p>
		{:else if serverStoryId && groups.length === 0}
			<EmptyState compact title="No happenings yet. Choose a span and advance the world." />
		{/if}

		{#each groups as group (group.key)}
			<div class="day">
				<p class="day-label">{group.label}</p>
				<ul class="happenings">
					{#each group.entries as entry (entry.event.id)}
						{@const event = entry.event}
						<li class="happening" class:is-dismissed={event.status === 'cancelled'}>
							<div class="happening-tags">
								{#if entry.stakes}<Pill tone={stakesTone(entry.stakes)} title={entry.stakesRaised ? 'Raised for review: it involves a death or a war.' : undefined}>{entry.stakes}</Pill>{/if}
								{#if entry.kind}<Pill>{entry.kind}</Pill>{/if}
								<span class="ui-meta happening-visibility"><span>{entry.visibility}</span></span>
							</div>
							{#if editing?.id === event.id}
								<input class="ui-input" aria-label="Happening title" bind:value={editing.title} />
								<textarea class="ui-textarea" aria-label="Happening account" rows="4" bind:value={editing.body}></textarea>
							{:else}
								<p class="happening-title">{event.title}</p>
								<p class="happening-body">{event.body}</p>
							{/if}
							{#if entry.where || entry.factions.length}
								<p class="ui-meta">{#if entry.where}<span>{entry.where}</span>{/if}{#if entry.factions.length}<span>{entry.factions.join(', ')}</span>{/if}</p>
							{/if}
							{#if entry.reach}<p class="ui-hint">How word travels: {entry.reach}</p>{/if}
							{#if entry.seed}<p class="ui-hint">Grew from {entry.seed}</p>{/if}

							<div class="happening-actions">
								{#if event.status === 'proposed'}
									{#if editing?.id === event.id}
										<Button variant="primary" size="sm" icon={Check} loading={reviewing === event.id} disabled={reviewing !== null || !editing.title.trim() || !editing.body.trim()}
											onclick={() => editing && review(event, 'edit', { title: editing.title, body: editing.body })}>Save</Button>
										<Button variant="ghost" size="sm" icon={X} onclick={() => editing = null}>Cancel</Button>
									{:else}
										<Button variant="secondary" size="sm" icon={Check} loading={reviewing === event.id} disabled={reviewing !== null} onclick={() => review(event, 'accept')}>Accept</Button>
										<Button variant="ghost" size="sm" icon={Pencil} disabled={reviewing !== null}
											onclick={() => editing = { id: event.id, title: event.title, body: event.body }}>Edit</Button>
										<Button variant="ghost" size="sm" icon={X} class="is-danger" disabled={reviewing !== null} onclick={() => review(event, 'dismiss')}>Dismiss</Button>
									{/if}
								{:else if event.status === 'committed'}
									<Pill tone="success">In play{event.metadata.autoAccepted === true ? ' · auto-accepted' : ''}</Pill>
								{:else if event.status === 'cancelled'}
									<Pill>Dismissed</Pill>
								{:else}
									<Pill>{event.status}</Pill>
								{/if}
							</div>
						</li>
					{/each}
				</ul>
			</div>
		{/each}

		{#if dismissedCount > 0}
			<div>
				<Button variant="ghost" size="sm" icon={showDismissed ? EyeOff : Eye} onclick={() => showDismissed = !showDismissed}>{showDismissed ? 'Hide dismissed' : `Show dismissed (${dismissedCount})`}</Button>
			</div>
		{/if}
	</div>
</Section>

<style>
	.chronicle { display: grid; gap: var(--space-3); min-width: 0; }
	.dials { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-3); }
	.dial { display: grid; gap: 6px; min-width: 0; }
	.day { display: grid; gap: var(--space-2); margin-top: var(--space-2); }
	.day-label { color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.happenings { display: grid; gap: var(--space-4); }
	.happening { display: grid; gap: var(--space-1); min-width: 0; }
	.happening.is-dismissed { opacity: 0.6; }
	.happening-tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
	.happening-visibility { margin-left: auto; }
	.happening-title { color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	.happening-body { color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.happening-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); margin-top: var(--space-1); }
	@media (max-width: 639px) { .dials { grid-template-columns: minmax(0, 1fr); } }
</style>
