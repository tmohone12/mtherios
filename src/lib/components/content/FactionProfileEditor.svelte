<script lang="ts">
	import { onMount } from 'svelte';

	import { FACTION_STANDING_LABELS, FACTION_STANDING_TIERS, type FactionStanding, type FactionStandingTier } from '$lib/contracts/factionStanding';
	import { Button } from '$lib/components/ui';

	type Profile = { factionId: string; version: number; members: { id: string; name: string }[]; goals: string[]; resources: Record<string, number>; standing?: FactionStanding | null };
	type Character = { id: string; name: string };
	let { gameId, factionId, disabled = false, onDirtyChange, onBusyChange, onSaved } = $props<{
		gameId: string; factionId: string; disabled?: boolean;
		onDirtyChange: (dirty: boolean) => void; onBusyChange: (busy: boolean) => void; onSaved: () => Promise<void>;
	}>();
	const kinds = ['military', 'wealth', 'influence', 'information', 'morale'] as const;
	const kindLabels: Record<(typeof kinds)[number], string> = { military: 'Military', wealth: 'Wealth', influence: 'Influence', information: 'Information', morale: 'Morale' };
	let profile = $state<Profile | null>(null);
	let memberDraft = $state<Character[]>([]);
	let characters = $state<Character[]>([]);
	let search = $state('');
	let characterId = $state('');
	let goal = $state('');
	let resource = $state<(typeof kinds)[number]>('military');
	let amount = $state('');
	let busy = $state(false);
	let message = $state('');
	const membersChanged = $derived(Boolean(profile && (memberDraft.length !== profile.members.length || memberDraft.some(member => !profile?.members.some(saved => saved.id === member.id)))));
	const dirty = $derived(Boolean(membersChanged || characterId || goal.trim() || amount.trim()));
	$effect(() => onDirtyChange(dirty));
	$effect(() => onBusyChange(busy));

	async function command(name: string, args: Record<string, unknown> = {}) {
		const response = await fetch('/api/engine/command', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storyId: gameId, command: name, args }) });
		const body = await response.json();
		if (!response.ok || body.status !== 'succeeded') throw new Error(body.error ?? 'Faction request failed.');
		return body.result;
	}
	async function load() {
		busy = true;
		try {
			const loaded = await command('world.faction.profile.get', { factionId }) as Profile;
			profile = loaded;
			memberDraft = [...loaded.members];
			await findCharacters();
		} catch (error) { message = String(error); }
		finally { busy = false; }
	}
	async function findCharacters() {
		try {
			const result = await command('world.records', { type: 'characters', q: search.trim(), limit: 200 });
			characters = (result.records ?? []).map((row: Character) => ({ id: row.id, name: row.name }));
			if (characterId && !characters.some(row => row.id === characterId)) characterId = '';
		} catch (error) { message = String(error); }
	}
	function addMember() {
		const selected = characters.find(row => row.id === characterId);
		if (!selected || memberDraft.some(row => row.id === selected.id)) return;
		memberDraft = [...memberDraft, selected];
		characterId = '';
		message = 'Member added to draft. Save members to apply changes.';
	}
	function removeMember(id: string) {
		memberDraft = memberDraft.filter(row => row.id !== id);
		message = 'Member removed from draft. Save members to apply changes.';
	}
	async function saveMembers() {
		if (!profile || !membersChanged || busy || disabled) return;
		busy = true;
		message = '';
		try {
			const saved = await command('world.faction.profile.saveMembers', { factionId, expectedVersion: profile.version, characterIds: memberDraft.map(row => row.id) }) as Profile;
			profile = saved;
			memberDraft = [...saved.members];
			await onSaved();
			message = 'Members saved.';
		} catch (error) { message = String(error); }
		finally { busy = false; }
	}
	async function add(kind: 'goal' | 'resource') {
		if (!profile || busy || disabled) return;
		busy = true;
		message = '';
		try {
			const detail = kind === 'goal' ? { goal: goal.trim() } : { resource, amount: Number(amount) };
			profile = await command('world.faction.profile.add', { factionId, expectedVersion: profile.version, kind, ...detail });
			if (kind === 'goal') goal = ''; else amount = '';
			await onSaved();
			message = kind === 'goal' ? 'Goal added.' : 'Resource score saved.';
		} catch (error) { message = String(error); }
		finally { busy = false; }
	}
	let standingTier = $state<FactionStandingTier>(0);
	let standingReason = $state('');
	const standingChanged = $derived(Boolean(profile && (standingTier !== (profile.standing?.tier ?? 0) || standingReason.trim())));
	$effect(() => { if (profile) standingTier = profile.standing?.tier ?? 0; });
	async function saveStanding() {
		if (!profile || busy || disabled || !standingReason.trim()) return;
		busy = true;
		message = '';
		try {
			profile = await command('world.faction.standing.save', { factionId, expectedVersion: profile.version, tier: standingTier, reason: standingReason.trim() });
			standingReason = '';
			await onSaved();
			message = 'Standing saved.';
		} catch (error) { message = String(error); }
		finally { busy = false; }
	}
	onMount(() => { void load(); return () => { onDirtyChange(false); onBusyChange(false); }; });
</script>

<section class="faction-profile" aria-label="Faction details">
	<header class="fp-head">
		<h3 class="fp-title">Faction members, goals and resources</h3>
		<p class="ui-hint">These details feed faction decisions and background moves. Create characters in Canonical records, then select them here.</p>
	</header>
	<p class="fp-status" role="status">{busy ? 'Loading or saving…' : message}</p>
	{#if profile}
		<fieldset class="fp-body" disabled={busy || disabled}>
			<div class="fp-group">
				<h4>Members <span class="fp-count">{memberDraft.length}</span></h4>
				{#if memberDraft.length}
					<ul class="members">
						{#each memberDraft as member (member.id)}
							<li><span>{member.name}</span><Button variant="ghost" size="sm" onclick={() => removeMember(member.id)} aria-label={`Remove ${member.name}`}>Remove</Button></li>
						{/each}
					</ul>
				{:else}<p class="fp-empty">No members selected.</p>{/if}
				<div class="row">
					<label class="fp-field grow"><span class="ui-label">Find character</span><input class="ui-input" bind:value={search} placeholder="Search this story's characters" /></label>
					<Button onclick={findCharacters}>Find</Button>
				</div>
				<div class="row">
					<label class="fp-field grow"><span class="ui-label">Character</span><select class="ui-select" bind:value={characterId}><option value="">Choose a character</option>{#each characters as character}<option value={character.id}>{character.name}</option>{/each}</select></label>
					<Button onclick={addMember} disabled={!characterId || memberDraft.some(member => member.id === characterId)}>Add member</Button>
					<Button onclick={saveMembers} disabled={!membersChanged}>Save members</Button>
				</div>
			</div>
			<div class="fp-group">
				<h4>Goals</h4>
				{#if profile.goals.length}<ul class="fp-list">{#each profile.goals.slice(0, 30) as currentGoal}<li>{currentGoal}</li>{/each}</ul>{:else}<p class="fp-empty">No goals yet.</p>{/if}
				<div class="row">
					<label class="fp-field grow"><span class="ui-label">New goal</span><input class="ui-input" bind:value={goal} maxlength="500" placeholder="What is this faction trying to achieve?" /></label>
					<Button onclick={() => add('goal')} disabled={!goal.trim()}>Add goal</Button>
				</div>
			</div>
			<div class="fp-group">
				<h4>Standing toward the player</h4>
				<p>{profile.standing ? `Currently ${FACTION_STANDING_LABELS[profile.standing.tier]}${profile.standing.reason ? ` — ${profile.standing.reason}` : ''}${profile.standing.updatedTurn ? ` (turn ${profile.standing.updatedTurn})` : ''}.` : 'No standing recorded yet; the classifier records one-step changes from play, or set one here.'}</p>
				<div class="row">
					<label class="fp-field"><span class="ui-label">Standing</span><select class="ui-select" bind:value={standingTier}>{#each FACTION_STANDING_TIERS as tier}<option value={tier}>{FACTION_STANDING_LABELS[tier]}</option>{/each}</select></label>
					<label class="fp-field grow"><span class="ui-label">Reason</span><input class="ui-input" bind:value={standingReason} maxlength="400" placeholder="Why the faction treats the player this way" /></label>
					<Button onclick={saveStanding} disabled={!standingChanged || !standingReason.trim()}>Save standing</Button>
				</div>
				{#if profile.standing?.history.length}<ul class="fp-list">{#each profile.standing.history.slice(-5).reverse() as change}<li>{FACTION_STANDING_LABELS[change.tier]} — {change.reason} (turn {change.turn}, {change.by})</li>{/each}</ul>{/if}
			</div>
			<div class="fp-group">
				<h4>Resource scores</h4>
				<p>Use 0–100 for the faction's military, wealth, influence, information or morale. Unset scores keep the simulation's defaults.</p>
				<div class="row">
					<label class="fp-field"><span class="ui-label">Resource</span><select class="ui-select" bind:value={resource}>{#each kinds as kind}<option value={kind}>{kindLabels[kind]} {profile.resources[kind] === undefined ? '— unset' : `— ${profile.resources[kind]}`}</option>{/each}</select></label>
					<label class="fp-field score"><span class="ui-label">Score</span><input class="ui-input" type="number" min="0" max="100" step="1" value={amount} oninput={event => amount = event.currentTarget.value} /></label>
					<Button onclick={() => add('resource')} disabled={amount.trim() === '' || !Number.isFinite(Number(amount)) || Number(amount) < 0 || Number(amount) > 100}>Save score</Button>
				</div>
			</div>
		</fieldset>
	{/if}
</section>

<style>
	.faction-profile { display: grid; gap: var(--space-4); min-width: 0; }
	.fp-head { display: grid; gap: 4px; }
	.fp-title { margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.fp-status { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.fp-status:empty { display: none; }
	.fp-body { display: grid; gap: var(--space-6); min-width: 0; margin: 0; padding: 0; border: 0; }
	.fp-group { display: grid; gap: var(--space-3); min-width: 0; }
	h4 { display: flex; align-items: center; gap: var(--space-2); margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.fp-count { color: var(--text-muted); font-weight: var(--weight-regular); font-variant-numeric: tabular-nums; }
	p { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.fp-empty { color: var(--text-muted); }
	.fp-list { display: grid; gap: 4px; margin: 0; padding-left: 18px; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); list-style: disc; }
	.members { display: grid; gap: 2px; max-height: 15rem; margin: 0; padding: 0; overflow: auto; list-style: none; }
	.members li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: 36px; padding: 0 4px 0 10px; border-radius: var(--r-md); background: var(--tint-1); color: var(--text-primary); font-size: var(--fs-13); }
	.row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
	.fp-field { display: grid; gap: 6px; min-width: 0; }
	.grow { flex: 1 1 14rem; }
	.score { flex: 0 1 7rem; }
</style>
