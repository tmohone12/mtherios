<script lang="ts">
	import { onMount } from 'svelte';
	import { Coins, Crown, Pencil, Plus, Ship, Swords, X } from 'lucide-svelte';

	import { FACTION_STANDING_LABELS, FACTION_STANDING_TIERS, type FactionStanding, type FactionStandingTier } from '$lib/contracts/factionStanding';
	import {
		DEFAULT_GOLD_UNIT,
		INFLUENCE_TIERS,
		formatQuantity,
		hasCountedHoldings,
		influenceTierLabel,
		parseQuantity,
		type FactionHoldings,
	} from '$lib/contracts/factionHoldings';
	import { Button, Disclosure, IconButton, Meter, Notice, Pill, Segmented } from '$lib/components/ui';
	import type { IconComponent, Tone } from '$lib/components/ui';
	import { pressureLabel } from '$lib/components/story/world/factionDisplay';

	/**
	 * The faction sheet in Lore: overview, counted strength (soldiers, ships, gold, influence, named assets),
	 * goals, leader and members, and standing toward the player. Every save goes through a revision-checked
	 * engine command (contracts/factionHoldings, factions/authoring).
	 */
	type Character = { id: string; name: string };
	type Profile = {
		factionId: string; version: number; name: string; description: string; status: string;
		leader?: Character | null; members: Character[]; territories: string[]; allies: string[]; enemies: string[];
		goals: string[]; holdings: FactionHoldings; standing?: FactionStanding | null;
		activity?: {
			pressure: number; currentTurn: number;
			recentEvents: Array<{ title: string; eventType: string }>;
			plan: { status: 'player' | 'intended' | 'waiting' | 'none'; text: string; turn: number | null };
		};
	};
	type QuantityKey = 'soldiers' | 'ships' | 'gold';
	type AssetDraft = { id?: string; name: string; amount: string; note: string };
	type HoldingsDraft = {
		soldiers: { amount: string; note: string };
		ships: { amount: string; note: string };
		gold: { amount: string; note: string; unit: string };
		influence: { tier: string; note: string };
		assets: AssetDraft[];
	};

	let { gameId, factionId, disabled = false, onDirtyChange, onBusyChange, onSaved } = $props<{
		gameId: string; factionId: string; disabled?: boolean;
		onDirtyChange: (dirty: boolean) => void; onBusyChange: (busy: boolean) => void; onSaved: () => Promise<void>;
	}>();

	const quantityTiles: Array<{ key: QuantityKey; label: string; icon: IconComponent; placeholder: string }> = [
		{ key: 'soldiers', label: 'Soldiers', icon: Swords, placeholder: '20,000' },
		{ key: 'ships', label: 'Ships', icon: Ship, placeholder: '140' },
		{ key: 'gold', label: 'Gold', icon: Coins, placeholder: '2.5 million' },
	];
	const influenceOptions = [{ value: '', label: 'Not set' }, ...INFLUENCE_TIERS.map((tier) => ({ value: String(tier.tier), label: tier.label, hint: tier.hint }))];
	const legacyLabels: Record<string, string> = { military: 'Military', wealth: 'Wealth', influence: 'Influence', information: 'Information', morale: 'Morale' };

	let profile = $state<Profile | null>(null);
	let busy = $state(false);
	let message = $state('');
	let error = $state('');

	// Strength editing.
	let editingStrength = $state(false);
	let draft = $state<HoldingsDraft | null>(null);
	let draftBaseline = $state('');

	// Goals, people, standing.
	let goal = $state('');
	let managingPeople = $state(false);
	let memberDraft = $state<Character[]>([]);
	let characters = $state<Character[]>([]);
	let search = $state('');
	let characterId = $state('');
	let leaderCharacterId = $state('');
	let standingTier = $state<FactionStandingTier>(0);
	let standingReason = $state('');

	const strengthDirty = $derived(Boolean(editingStrength && draft && JSON.stringify(draft) !== draftBaseline));
	const membersChanged = $derived(Boolean(profile && (memberDraft.length !== profile.members.length || memberDraft.some((member) => !profile?.members.some((saved) => saved.id === member.id)))));
	const standingChanged = $derived(Boolean(profile && (standingTier !== (profile.standing?.tier ?? 0) || standingReason.trim())));
	const dirty = $derived(Boolean(strengthDirty || membersChanged || characterId || goal.trim() || standingReason.trim() || (leaderCharacterId && leaderCharacterId !== (profile?.leader?.id ?? ''))));
	$effect(() => onDirtyChange(dirty));
	$effect(() => onBusyChange(busy));
	$effect(() => { if (profile) standingTier = profile.standing?.tier ?? 0; });

	const holdings = $derived(profile?.holdings ?? null);
	const counted = $derived(Boolean(holdings && hasCountedHoldings(holdings)));
	const legacyScores = $derived(holdings && !counted ? Object.entries(holdings.legacyScores) : []);
	const draftErrors = $derived.by(() => {
		if (!draft) return [] as string[];
		const problems: string[] = [];
		for (const tile of quantityTiles) if (Number.isNaN(parseQuantity(draft[tile.key].amount))) problems.push(`${tile.label}: use a number such as ${tile.placeholder}.`);
		draft.assets.forEach((asset, index) => {
			if (!asset.name.trim()) problems.push(`Asset ${index + 1} needs a name.`);
			if (Number.isNaN(parseQuantity(asset.amount))) problems.push(`${asset.name.trim() || `Asset ${index + 1}`}: the count must be a number.`);
		});
		return problems;
	});

	async function command(name: string, args: Record<string, unknown> = {}) {
		const response = await fetch('/api/engine/command', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storyId: gameId, command: name, args }) });
		const body = await response.json();
		if (!response.ok || body.status !== 'succeeded') throw new Error(body.error ?? 'Faction request failed.');
		return body.result;
	}

	async function run(action: () => Promise<void>, done: string) {
		if (busy || disabled) return;
		busy = true;
		message = '';
		error = '';
		try {
			await action();
			message = done;
		} catch (failure) {
			error = failure instanceof Error ? failure.message : String(failure);
		} finally {
			busy = false;
		}
	}

	async function load() {
		busy = true;
		try {
			profile = await command('world.faction.profile.get', { factionId }) as Profile;
			memberDraft = [...profile.members];
		} catch (failure) {
			error = failure instanceof Error ? failure.message : String(failure);
		} finally {
			busy = false;
		}
	}

	function amountText(value: number | null | undefined): string {
		return value === null || value === undefined ? '' : String(value);
	}

	function startStrengthEdit() {
		if (!profile) return;
		const current = profile.holdings;
		draft = {
			soldiers: { amount: amountText(current.soldiers?.amount), note: current.soldiers?.note ?? '' },
			ships: { amount: amountText(current.ships?.amount), note: current.ships?.note ?? '' },
			gold: { amount: amountText(current.gold?.amount), note: current.gold?.note ?? '', unit: current.gold && current.gold.unit !== DEFAULT_GOLD_UNIT ? current.gold.unit : '' },
			influence: { tier: current.influence?.tier === null || current.influence?.tier === undefined ? '' : String(current.influence.tier), note: current.influence?.note ?? '' },
			assets: current.assets.map((asset) => ({ id: asset.id, name: asset.name, amount: amountText(asset.amount), note: asset.note })),
		};
		draftBaseline = JSON.stringify(draft);
		editingStrength = true;
	}

	function cancelStrengthEdit() {
		editingStrength = false;
		draft = null;
	}

	/** A blank quantity with no note clears that holding; anything typed saves it. */
	function quantityArg(value: { amount: string; note: string }) {
		const amount = parseQuantity(value.amount);
		return amount === null && !value.note.trim() ? null : { amount, note: value.note.trim() };
	}

	async function saveStrength() {
		const current = draft;
		if (!profile || !current || draftErrors.length) return;
		await run(async () => {
			const gold = quantityArg(current.gold);
			const tier = current.influence.tier === '' ? null : Number(current.influence.tier);
			profile = await command('world.faction.holdings.save', {
				factionId,
				expectedVersion: profile!.version,
				soldiers: quantityArg(current.soldiers),
				ships: quantityArg(current.ships),
				gold: gold ? { ...gold, unit: current.gold.unit.trim() || DEFAULT_GOLD_UNIT } : null,
				influence: tier === null && !current.influence.note.trim() ? null : { tier, note: current.influence.note.trim() },
				assets: current.assets.map((asset) => ({ ...(asset.id ? { id: asset.id } : {}), name: asset.name.trim(), amount: parseQuantity(asset.amount), note: asset.note.trim() })),
			}) as Profile;
			editingStrength = false;
			draft = null;
			await onSaved();
		}, 'Strength saved.');
	}

	function addAsset() {
		if (draft) draft.assets = [...draft.assets, { name: '', amount: '', note: '' }];
	}

	function removeAsset(index: number) {
		if (draft) draft.assets = draft.assets.filter((_, position) => position !== index);
	}

	async function addGoal() {
		if (!profile || !goal.trim()) return;
		await run(async () => {
			profile = await command('world.faction.profile.add', { factionId, expectedVersion: profile!.version, kind: 'goal', goal: goal.trim() }) as Profile;
			goal = '';
			await onSaved();
		}, 'Goal added.');
	}

	async function openPeople() {
		managingPeople = !managingPeople;
		if (managingPeople && !characters.length) await findCharacters();
	}

	async function findCharacters() {
		try {
			const result = await command('world.records', { type: 'characters', q: search.trim(), limit: 200 });
			characters = (result.records ?? []).map((row: Character) => ({ id: row.id, name: row.name }));
			if (characterId && !characters.some((row) => row.id === characterId)) characterId = '';
		} catch (failure) {
			error = failure instanceof Error ? failure.message : String(failure);
		}
	}

	function addMember() {
		const selected = characters.find((row) => row.id === characterId);
		if (!selected || memberDraft.some((row) => row.id === selected.id)) return;
		memberDraft = [...memberDraft, selected];
		characterId = '';
	}

	function removeMember(id: string) {
		memberDraft = memberDraft.filter((row) => row.id !== id);
	}

	async function saveMembers() {
		if (!profile || !membersChanged) return;
		await run(async () => {
			profile = await command('world.faction.profile.saveMembers', { factionId, expectedVersion: profile!.version, characterIds: memberDraft.map((row) => row.id) }) as Profile;
			memberDraft = [...profile.members];
			await onSaved();
		}, 'Members saved.');
	}

	async function saveLeader(newLeaderId: string | null) {
		if (!profile) return;
		await run(async () => {
			profile = await command('world.faction.profile.saveLeader', { factionId, expectedVersion: profile!.version, characterId: newLeaderId }) as Profile;
			memberDraft = [...profile.members];
			leaderCharacterId = '';
			await onSaved();
		}, newLeaderId ? 'Leader assigned.' : 'Leader cleared.');
	}

	async function saveStanding() {
		if (!profile || !standingReason.trim()) return;
		await run(async () => {
			profile = await command('world.faction.standing.save', { factionId, expectedVersion: profile!.version, tier: standingTier, reason: standingReason.trim() }) as Profile;
			standingReason = '';
			await onSaved();
		}, 'Standing saved.');
	}

	function standingTone(tier: number | undefined): Tone {
		if (tier === undefined) return 'neutral';
		return tier > 0 ? 'success' : tier < 0 ? 'danger' : 'neutral';
	}

	const planLabels = { player: 'Yours to command', intended: 'Current plan', waiting: 'Waiting', none: 'No plan yet' } as const;

	function tileValue(key: QuantityKey): string {
		const holding = holdings?.[key];
		return holding?.amount === null || holding?.amount === undefined ? '—' : formatQuantity(holding.amount);
	}

	onMount(() => { void load(); return () => { onDirtyChange(false); onBusyChange(false); }; });
</script>

<section class="faction-sheet" aria-label="Faction details" aria-busy={busy}>
	{#if error}<Notice tone="danger" onDismiss={() => { error = ''; }}>{error}</Notice>{/if}
	<p class="sheet-status" role="status">{busy && !profile ? 'Loading faction…' : message}</p>

	{#if profile}
		<header class="sheet-overview">
			{#if profile.status !== 'active'}<div><Pill tone="warning">Inactive</Pill></div>{/if}
			{#if profile.description}
				<p class="overview-text">{profile.description}</p>
			{:else}
				<p class="overview-empty">No overview yet. Choose Edit entry to describe this faction.</p>
			{/if}
			<dl class="glance">
				<div><dt>Leader</dt><dd>{profile.leader?.name ?? 'None named'}</dd></div>
				<div><dt>Toward the player</dt><dd>{#if profile.standing}<Pill tone={standingTone(profile.standing.tier)}>{FACTION_STANDING_LABELS[profile.standing.tier]}</Pill>{:else}Not recorded{/if}</dd></div>
				{#if profile.territories.length}<div class="glance-wide"><dt>Holds</dt><dd>{profile.territories.join(', ')}</dd></div>{/if}
				{#if profile.allies.length}<div class="glance-wide"><dt>Allies</dt><dd>{profile.allies.join(', ')}</dd></div>{/if}
				{#if profile.enemies.length}<div class="glance-wide"><dt>Enemies</dt><dd>{profile.enemies.join(', ')}</dd></div>{/if}
			</dl>
		</header>

		<section class="sheet-card" aria-labelledby="strength-heading">
			<div class="card-head">
				<h3 id="strength-heading">Strength</h3>
				{#if !editingStrength}<Button size="sm" variant="ghost" icon={Pencil} onclick={startStrengthEdit} disabled={busy || disabled}>Edit strength</Button>{/if}
			</div>

			{#if editingStrength && draft}
				<fieldset class="strength-form" disabled={busy || disabled}>
					<legend class="sr-only">Edit strength</legend>
					<div class="tiles">
						{#each quantityTiles as tile (tile.key)}
							<div class="tile tile-edit">
								<label class="tile-label" for={`holding-${tile.key}`}><tile.icon size={16} aria-hidden="true" />{tile.label}</label>
								<input id={`holding-${tile.key}`} class="ui-input tile-input" inputmode="decimal" autocomplete="off" placeholder={tile.placeholder} bind:value={draft[tile.key].amount} aria-describedby="quantity-hint" />
								{#if tile.key === 'gold'}
									<input class="ui-input tile-note" aria-label="Coin the gold is counted in" placeholder="Counted in, e.g. gold dragons" maxlength="40" bind:value={draft.gold.unit} />
								{/if}
								<input class="ui-input tile-note" aria-label={`${tile.label} note`} placeholder={tile.key === 'soldiers' ? 'Who they are: 8,000 Unsullied…' : 'Note'} maxlength="300" bind:value={draft[tile.key].note} />
							</div>
						{/each}
						<div class="tile tile-edit tile-wide">
							<span class="tile-label"><Crown size={16} aria-hidden="true" />Influence</span>
							<Segmented label="Influence reach" size="sm" options={influenceOptions} bind:value={draft.influence.tier} />
							<input class="ui-input tile-note" aria-label="Influence note" placeholder="Where its word carries, and why" maxlength="300" bind:value={draft.influence.note} />
						</div>
					</div>
					<p id="quantity-hint" class="ui-hint">Counts accept 20000, 20,000, 20k or 2.5 million. Leave a box empty to clear it.</p>

					<div class="assets-edit">
						<h4>Named assets</h4>
						<p class="ui-hint">Things that matter on their own: dragons, an ancestral sword, a fortress, a fleet with a name.</p>
						{#each draft.assets as asset, index (asset.id ?? `new-${index}`)}
							<div class="asset-row">
								<input class="ui-input asset-name" aria-label={`Asset ${index + 1} name`} placeholder="Drogon" maxlength="160" bind:value={asset.name} />
								<input class="ui-input asset-count" aria-label={`Asset ${index + 1} count`} placeholder="Count" inputmode="decimal" bind:value={asset.amount} />
								<input class="ui-input asset-note" aria-label={`Asset ${index + 1} note`} placeholder="Note" maxlength="300" bind:value={asset.note} />
								<IconButton size="sm" label={`Remove ${asset.name || `asset ${index + 1}`}`} icon={X} onclick={() => removeAsset(index)} />
							</div>
						{/each}
						<div><Button size="sm" variant="ghost" icon={Plus} onclick={addAsset}>Add asset</Button></div>
					</div>

					{#if draftErrors.length}<Notice tone="warning" variant="inline">{draftErrors.join(' ')}</Notice>{/if}
					{#if legacyScores.length}<p class="ui-hint">Saving replaces the old 0–100 scores; they stay in the record history.</p>{/if}
					<div class="card-actions">
						<Button variant="primary" size="sm" onclick={saveStrength} disabled={!strengthDirty || draftErrors.length > 0}>Save strength</Button>
						<Button variant="ghost" size="sm" onclick={cancelStrengthEdit}>Cancel</Button>
					</div>
				</fieldset>
			{:else if holdings}
				<div class="tiles">
					{#each quantityTiles as tile (tile.key)}
						{@const holding = holdings[tile.key]}
						<div class="tile" class:tile-unset={!holding}>
							<span class="tile-label"><tile.icon size={16} aria-hidden="true" />{tile.key === 'gold' && holdings.gold && holdings.gold.unit !== DEFAULT_GOLD_UNIT ? `Gold · ${holdings.gold.unit}` : tile.label}</span>
							<span class="tile-value">{holding ? tileValue(tile.key) : '—'}</span>
							{#if holding?.note}<span class="tile-note-text">{holding.note}</span>{:else if !holding}<span class="tile-note-text">Not recorded</span>{/if}
						</div>
					{/each}
					<div class="tile" class:tile-unset={!holdings.influence}>
						<span class="tile-label"><Crown size={16} aria-hidden="true" />Influence</span>
						<span class="tile-value">{holdings.influence ? influenceTierLabel(holdings.influence.tier) : '—'}</span>
						{#if holdings.influence?.note}<span class="tile-note-text">{holdings.influence.note}</span>{:else if !holdings.influence}<span class="tile-note-text">Not recorded</span>{/if}
					</div>
				</div>
				{#if holdings.assets.length}
					<div class="assets">
						<h4>Named assets</h4>
						<ul>
							{#each holdings.assets as asset (asset.id)}
								<li>
									<span class="asset-title">{asset.name}{#if asset.amount !== null && asset.amount !== 1}<span class="asset-count-text"> × {formatQuantity(asset.amount)}</span>{/if}</span>
									{#if asset.note}<span class="asset-note-text">{asset.note}</span>{/if}
								</li>
							{/each}
						</ul>
					</div>
				{/if}
				{#if legacyScores.length}
					<p class="legacy">
						Older 0–100 scores: {legacyScores.map(([kind, value]) => `${legacyLabels[kind] ?? kind} ${value}`).join(' · ')}. Edit strength to replace them with counts.
					</p>
				{:else if !counted && !holdings.assets.length}
					<p class="ui-hint">Nothing counted yet. The GM reads these numbers when this faction raises armies, sails or pays.</p>
				{/if}
			{/if}
		</section>

		{#if profile.activity}
			{@const activity = profile.activity}
			<section class="sheet-section" aria-labelledby="activity-heading">
				<h3 id="activity-heading">Activity</h3>
				<div class="activity-grid">
					<div class="activity-block">
						<div class="activity-line"><span class="activity-label">{pressureLabel(activity.pressure)}</span><span class="count">{activity.pressure} / 100</span></div>
						<Meter value={activity.pressure} max={100} label="Pressure on this faction" tone="accent" compact />
						<p class="muted">Recent events touching it raise this; it cools as turns pass.</p>
					</div>
					<div class="activity-block">
						<div class="activity-line"><span class="activity-label">{planLabels[activity.plan.status]}</span>{#if activity.plan.turn !== null}<span class="count">turn {activity.plan.turn}</span>{/if}</div>
						<p class={activity.plan.status === 'intended' ? 'plan-text' : 'muted'}>{activity.plan.text}</p>
					</div>
				</div>
				{#if activity.recentEvents.length}
					<div class="assets">
						<h4>Recent events touching it</h4>
						<ul class="goal-list">{#each activity.recentEvents as event}<li>{event.title}<span class="event-kind"> · {event.eventType.replaceAll('_', ' ')}</span></li>{/each}</ul>
					</div>
				{/if}
			</section>
		{/if}

		<section class="sheet-section" aria-labelledby="goals-heading">
			<h3 id="goals-heading">Goals</h3>
			{#if profile.goals.length}
				<ul class="goal-list">{#each profile.goals.slice(0, 30) as currentGoal}<li>{currentGoal}</li>{/each}</ul>
			{:else}<p class="muted">No goals yet.</p>{/if}
			<form class="inline-form" onsubmit={(event) => { event.preventDefault(); void addGoal(); }}>
				<input class="ui-input grow" aria-label="New goal" bind:value={goal} maxlength="500" placeholder="What is this faction trying to achieve?" disabled={busy || disabled} />
				<Button type="submit" size="sm" disabled={!goal.trim() || busy || disabled}>Add goal</Button>
			</form>
		</section>

		<section class="sheet-section" aria-labelledby="people-heading">
			<div class="card-head">
				<h3 id="people-heading">People <span class="count">{profile.members.length}</span></h3>
				<Button size="sm" variant="ghost" aria-expanded={managingPeople} onclick={openPeople} disabled={busy || disabled}>{managingPeople ? 'Done' : 'Manage'}</Button>
			</div>
			{#if !profile.leader}
				<Notice tone="warning" variant="inline">No leader named. This faction's own decisions and schemes wait until one is assigned.</Notice>
			{/if}
			{#if managingPeople}
				<fieldset class="people-form" disabled={busy || disabled}>
					<legend class="sr-only">Manage leader and members</legend>
					<div class="inline-form">
						<label class="grow"><span class="ui-label">Leader</span>
							<select class="ui-select" bind:value={leaderCharacterId}>
								<option value="">{profile.leader ? `${profile.leader.name} (current)` : 'Choose a character'}</option>
								{#each characters.filter((character) => character.id !== profile?.leader?.id) as character (character.id)}<option value={character.id}>{character.name}</option>{/each}
							</select>
						</label>
						<Button size="sm" onclick={() => saveLeader(leaderCharacterId)} disabled={!leaderCharacterId}>Set leader</Button>
						{#if profile.leader}<Button size="sm" variant="ghost" onclick={() => saveLeader(null)}>Clear leader</Button>{/if}
					</div>
					<div class="chips">
						{#each memberDraft as member (member.id)}
							<span class="chip">{member.name}<button type="button" class="chip-remove" aria-label={`Remove ${member.name}`} onclick={() => removeMember(member.id)}><X size={12} aria-hidden="true" /></button></span>
						{/each}
						{#if !memberDraft.length}<p class="muted">No members.</p>{/if}
					</div>
					<div class="inline-form">
						<input class="ui-input grow" aria-label="Search characters" bind:value={search} placeholder="Search this story's characters" onkeydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void findCharacters(); } }} />
						<Button size="sm" variant="ghost" onclick={findCharacters}>Search</Button>
					</div>
					<div class="inline-form">
						<select class="ui-select grow" aria-label="Character to add" bind:value={characterId}>
							<option value="">Choose a character to add</option>
							{#each characters.filter((character) => !memberDraft.some((member) => member.id === character.id)) as character (character.id)}<option value={character.id}>{character.name}</option>{/each}
						</select>
						<Button size="sm" onclick={addMember} disabled={!characterId}>Add</Button>
						<Button size="sm" variant="primary" onclick={saveMembers} disabled={!membersChanged}>Save members</Button>
					</div>
				</fieldset>
			{:else}
				<div class="chips">
					{#if profile.leader}<span class="chip chip-leader"><Crown size={12} aria-hidden="true" />{profile.leader.name}</span>{/if}
					{#each profile.members.filter((member) => member.id !== profile?.leader?.id) as member (member.id)}<span class="chip">{member.name}</span>{/each}
					{#if !profile.members.length && !profile.leader}<p class="muted">No members recorded.</p>{/if}
				</div>
			{/if}
		</section>

		<section class="sheet-section" aria-labelledby="standing-heading">
			<h3 id="standing-heading">Standing toward the player</h3>
			<p class="muted">{profile.standing ? `${FACTION_STANDING_LABELS[profile.standing.tier]}${profile.standing.reason ? `: ${profile.standing.reason}` : ''}${profile.standing.updatedTurn ? ` (turn ${profile.standing.updatedTurn})` : ''}` : 'Not recorded yet. Play records one-step changes, or set it here.'}</p>
			<div class="inline-form">
				<select class="ui-select" aria-label="Standing" bind:value={standingTier} disabled={busy || disabled}>{#each FACTION_STANDING_TIERS as tier}<option value={tier}>{FACTION_STANDING_LABELS[tier]}</option>{/each}</select>
				<input class="ui-input grow" aria-label="Reason for the standing" bind:value={standingReason} maxlength="400" placeholder="Why the faction treats the player this way" disabled={busy || disabled} />
				<Button size="sm" onclick={saveStanding} disabled={!standingChanged || !standingReason.trim() || busy || disabled}>Save standing</Button>
			</div>
			{#if profile.standing?.history.length}
				<Disclosure summary="Standing history" meta={`${profile.standing.history.length} changes`}>
					<ul class="goal-list">{#each profile.standing.history.slice(-8).reverse() as change}<li>{FACTION_STANDING_LABELS[change.tier]}: {change.reason} (turn {change.turn}, {change.by})</li>{/each}</ul>
				</Disclosure>
			{/if}
		</section>
	{/if}
</section>

<style>
	.faction-sheet { display: grid; gap: var(--space-8); min-width: 0; }
	.sheet-status { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.sheet-status:empty { display: none; }

	.sheet-overview { display: grid; gap: var(--space-4); min-width: 0; }
	.overview-text { max-width: 44rem; margin: 0; color: var(--text-reader); font: var(--weight-regular) 1.0625rem / 1.75 var(--font-story); white-space: pre-wrap; overflow-wrap: anywhere; }
	.overview-empty { margin: 0; color: var(--text-muted); font-size: var(--fs-14); }
	.glance { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: var(--space-4) var(--space-6); margin: 0; }
	.glance-wide { grid-column: 1 / -1; }
	dt { margin: 0 0 4px; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	dd { margin: 0; color: var(--text-primary); font-size: var(--fs-14); line-height: var(--lh-ui); overflow-wrap: anywhere; }

	.sheet-card { display: grid; gap: var(--space-4); min-width: 0; padding: var(--space-5); border-radius: var(--r-lg); background: var(--bg-tertiary); }
	.sheet-section { display: grid; gap: var(--space-3); min-width: 0; }
	.card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: 32px; }
	h3 { display: flex; align-items: baseline; gap: var(--space-2); margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	h4 { margin: 0; color: var(--text-secondary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.count { color: var(--text-muted); font-weight: var(--weight-regular); font-variant-numeric: tabular-nums; }
	.muted { margin: 0; color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); }

	.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(10.5rem, 1fr)); gap: var(--space-3); }
	.tile { display: grid; align-content: start; gap: 6px; min-width: 0; padding: var(--space-4); border-radius: var(--r-md); background: var(--bg-secondary); }
	.tile-wide { grid-column: 1 / -1; }
	.tile-label { display: inline-flex; align-items: center; gap: 6px; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.tile-label :global(svg) { color: var(--text-accent); }
	.tile-value { color: var(--text-primary); font: var(--weight-medium) var(--fs-22) / var(--lh-tight) var(--font-display); font-variant-numeric: tabular-nums; letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.tile-unset .tile-value { color: var(--text-faint); }
	.tile-note-text { color: var(--text-secondary); font-size: var(--fs-12); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.tile-unset .tile-note-text { color: var(--text-faint); }
	.tile-input { font: var(--weight-medium) var(--fs-16) / var(--lh-tight) var(--font-ui); font-variant-numeric: tabular-nums; }
	.tile-note { font-size: var(--fs-13); }

	.strength-form, .people-form { display: grid; gap: var(--space-4); min-width: 0; margin: 0; padding: 0; border: 0; }
	.assets, .assets-edit { display: grid; gap: var(--space-2); min-width: 0; }
	.assets ul { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
	.assets li { display: grid; gap: 2px; padding: 8px 12px; border-radius: var(--r-md); background: var(--bg-secondary); }
	.asset-title { color: var(--text-primary); font-size: var(--fs-14); font-weight: var(--weight-medium); }
	.asset-count-text { color: var(--text-secondary); font-weight: var(--weight-regular); font-variant-numeric: tabular-nums; }
	.asset-note-text { color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.asset-row { display: grid; grid-template-columns: minmax(8rem, 1.2fr) minmax(5rem, 0.5fr) minmax(8rem, 2fr) auto; align-items: center; gap: var(--space-2); }
	.legacy { margin: 0; color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.card-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }

	.activity-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: var(--space-3); }
	.activity-block { display: grid; align-content: start; gap: 6px; min-width: 0; padding: var(--space-4); border-radius: var(--r-md); background: var(--tint-1); }
	.activity-line { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
	.activity-label { color: var(--text-primary); font: var(--weight-medium) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.plan-text { margin: 0; color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.6; overflow-wrap: anywhere; }
	.event-kind { color: var(--text-muted); font-size: var(--fs-12); }

	.goal-list { display: grid; gap: 6px; margin: 0; padding-left: 18px; color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.6; list-style: disc; }
	.goal-list li::marker { color: var(--text-muted); }
	.inline-form { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-2); }
	.inline-form label { display: grid; gap: 6px; min-width: 0; }
	.grow { flex: 1 1 14rem; min-width: 0; }

	.chips { display: flex; flex-wrap: wrap; gap: 6px; }
	.chip { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 10px; border-radius: var(--r-sm); background: var(--tint-1); color: var(--text-primary); font-size: var(--fs-13); }
	.chip-leader { background: var(--accent-soft); color: var(--text-accent); font-weight: var(--weight-medium); }
	.chip-remove { display: inline-grid; place-items: center; width: 20px; height: 20px; margin-right: -6px; border-radius: var(--r-sm); color: var(--text-muted); }
	.chip-remove:hover { background: var(--tint-2); color: var(--text-primary); }

	@media (max-width: 639px) {
		.sheet-card { padding: var(--space-4); }
		.tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
		.asset-row { grid-template-columns: 1fr 5rem auto; }
		.asset-note { grid-column: 1 / -1; grid-row: 2; }
	}
</style>
