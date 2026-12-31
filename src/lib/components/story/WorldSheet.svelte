<script lang="ts">
	/**
	 * World panel, Player view. Shows only what the player character knows: characters, places, factions and items
	 * whose canonical visibility is public or player_known (isPlayerVisible), public character text
	 * (publicCharacterDescription strips [gm-only], [hidden] and [secret] notes), visited places,
	 * operational factions, items, open narrative threads, and agreements and schemes that are not secret or deleted.
	 * GM material lives in WorldDrawer.svelte (GM view).
	 */
	import { untrack } from 'svelte';
	import { isCurrentAgreement } from '$lib/contracts/agreements';
	import { holdingStrengthScore } from '$lib/contracts/factionHoldings';
	import { ArrowLeft, Clock, Database, Lock, MapPin, Minus, Package, Pencil, Plus, Save, UserMinus, UserPlus, Users } from 'lucide-svelte';
	import { displayText } from '$lib/utils/displayText';
	import { dispositionNote, relationshipBadge } from '$lib/utils/relationshipBadge';
	import { buildMapRoster, characterPlaces } from '$lib/components/map/mapFramework';
	import { publicCharacterDescription } from '$lib/utils/characterText';
	import { app } from '$lib/stores/app.svelte';
	import { runnerDesk } from '$lib/stores/runnerDesk.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import type { Character, CharacterEntryState, Entry, FactionEntryState } from '$lib/types';
	import { DND_ABILITIES, abilityModifier, normalizePlayerSheet, type DndAbility, type PlayerSheet } from '$lib/utils/playerSheet';
	import { readCharacterConditions } from '$lib/contracts/gameplayEffects';
	import { Avatar, Button, Disclosure, EmptyState, IconButton, Meter, Notice, Pill, Section, Segmented, StatRow, Tabs, media, tabElementId, type TabItem } from '$lib/components/ui';
	import PlayerCapabilities from './PlayerCapabilities.svelte';
	import CharacterPortrait from './world/CharacterPortrait.svelte';
	import FactionCard from './world/FactionCard.svelte';
	import ListRow from './world/ListRow.svelte';
	import PortraitMenu from './world/PortraitMenu.svelte';
	import { looksLikeRecordId, progressPercent, resolvePeople } from './world/factionDisplay';
	import { knownPlayerSchemes, playerJournalThreads } from './world/playerJournal';
	import { entityVisibilityIndex, isPlayerVisible } from './world/playerVisibility';
	import { isCharacterPresent } from './sceneCast';

	type Tab = 'scene' | 'character' | 'party' | 'people' | 'places' | 'factions' | 'journal' | 'inventory';

	let { tab = $bindable('scene') }: { tab?: string } = $props();

	const PANEL_ID = 'world-player-panel';
	const TAB_LABELS: Record<Tab, string> = { scene: 'Scene', character: 'Character', party: 'Party', people: 'People', places: 'Places', factions: 'Factions', journal: 'Journal', inventory: 'Inventory' };

	let editingStats = $state(false);
	let diceStatsOpen = $state(false);
	let statsDraft = $state<PlayerSheet>(normalizePlayerSheet(null));
	let savingStats = $state(false);
	let statsSaveError = $state<string | null>(null);
	let managingParty = $state(false);
	let partyBusyId = $state<string | null>(null);
	/** The character whose portrait is being saved or generated (PortraitMenu reports it); party saves wait for it. */
	let portraitBusyId = $state<string | null>(null);
	let partyError = $state<string | null>(null);
	let roleDrafts = $state<Record<string, string>>({});
	/**
	 * A character the reader asked for (the "In this scene" strip sets storyUi.worldFocus) opens on first paint.
	 * selectedNpc below resolves it among player-visible characters only, so a hidden id opens nothing.
	 */
	const openingFocusId = storyUi.worldView === 'player' ? storyUi.worldFocus?.characterId ?? null : null;
	let selectedNpcId = $state<string | null>(openingFocusId);
	let npcReturnTab = $state<Tab>(openingFocusId ? 'scene' : 'people');
	let npcSection = $state<string>('overview');
	let npcError = $state<string | null>(null);
	/** Hero portrait: 128 by 171 beside the name, 96 by 128 on a phone. */
	const heroSize = $derived(media.phone ? 96 : 128);
	const saveBusy = $derived(partyBusyId !== null || portraitBusyId !== null);

	/** Canonical visibility by entity id; 'gm' and 'secret' records never reach this view. */
	const visibilityIndex = $derived(entityVisibilityIndex(story.campaignProjection?.entities));
	/** The protagonist always shows: the player plays them. */
	const playerCharacters = $derived(story.characters.filter(character => character.relationship === 'self' || isPlayerVisible(character, visibilityIndex)));
	const playerItems = $derived(story.items.filter(item => isPlayerVisible(item, visibilityIndex)));
	/** The current location shows even when hidden in canon: the player is standing in it. */
	const currentLocation = $derived(story.locations.find(location => location.current) ?? null);
	const protagonist = $derived(story.protagonist ?? null);
	const protagonistDescription = $derived(protagonist ? displayText(publicCharacterDescription(protagonist)) : '');
	const protagonistMetadata = $derived(protagonist?.metadata && typeof protagonist.metadata === 'object' ? protagonist.metadata as Record<string, unknown> : {});
	const selectedNpc = $derived(playerCharacters.find(character => character.id === selectedNpcId && character.relationship !== 'self') ?? null);
	const selectedNpcEntry = $derived(selectedNpc ? story.lorebookEntries.find(entry => entry.type === 'character' && (entry.id === selectedNpc.id || entry.name.toLowerCase() === selectedNpc.name.toLowerCase())) ?? null : null);
	const selectedNpcState = $derived(selectedNpcEntry?.state?.type === 'character' ? selectedNpcEntry.state as CharacterEntryState : null);
	// Where people are, from the same player-view roster the Map tab's Explore mode draws.
	const playerPlaces = $derived(characterPlaces(buildMapRoster({ characters: story.characters, locations: story.locations, entities: story.campaignProjection?.entities, mode: 'explore' }), story.locations));
	const selectedNpcRelationships = $derived(selectedNpcEntry ? story.entryRelationships.filter(connection => {
		if (connection.sourceEntryId !== selectedNpcEntry.id && connection.targetEntryId !== selectedNpcEntry.id) return false;
		const peerId = connection.sourceEntryId === selectedNpcEntry.id ? connection.targetEntryId : connection.sourceEntryId;
		const peer = story.lorebookEntries.find(entry => entry.id === peerId);
		return !peer || isPlayerVisible(peer, visibilityIndex);
	}) : []);
	const playerSheet = $derived(normalizePlayerSheet(protagonistMetadata.playerSheet));
	const playerConditions = $derived(readCharacterConditions({ conditions: protagonistMetadata.conditions }));
	const characterNames = $derived(new Map(playerCharacters.map(character => [character.id, character.name])));
	const hasSavedPlayerSheet = $derived(Boolean(protagonistMetadata.playerSheet && typeof protagonistMetadata.playerSheet === 'object' && !Array.isArray(protagonistMetadata.playerSheet)));
	const playerAssets = $derived(Array.isArray(protagonistMetadata.assets) ? protagonistMetadata.assets.filter((asset): asset is string => typeof asset === 'string' && asset.trim().length > 0) : []);
	const activeCharacters = $derived(playerCharacters.filter(character => character.status === 'active' && character.relationship !== 'self'));
	const activePeople = $derived(playerCharacters.filter(character => character.status === 'active'));
	const partyMembers = $derived([
		...(protagonist ? [protagonist] : []),
		...activeCharacters.filter(character => characterMetadata(character).partyMember === true),
	]);
	const availablePartyCharacters = $derived(activeCharacters.filter(character => characterMetadata(character).partyMember !== true));
	/** The same presence rule as the reader's "In this scene" strip (sceneCast.ts); with no current place recorded, everyone the player knows. */
	const presentCharacters = $derived(activeCharacters.filter(character => !currentLocation || isCharacterPresent(character, currentLocation)));
	const visibleMeters = $derived((story.currentStory?.meters ?? []).filter(meter => meter.visible));
	/** Place pictures that failed to load, by place id, so the row falls back to its pin. */
	const failedPlacePictures = $state<Record<string, string>>({});
	const visiblePlaces = $derived(story.locations.filter(location => location.current || (location.visited && isPlayerVisible(location, visibilityIndex))));
	const factionReferences = $derived(story.lorebookEntries.filter(entry => entry.type === 'faction' && !entry.deleted && isPlayerVisible(entry, visibilityIndex)));
	/** The player's own faction first, then the strongest; the score orders the list and is never shown. */
	const factionEntries = $derived(factionReferences.filter(entry => factionState(entry).operational === true)
		.map(entry => { const state = factionState(entry); return { entry, own: Boolean(protagonist && state.leaderEntityId === protagonist.id), strength: state.holdings ? holdingStrengthScore(state.holdings) : 0 }; })
		.sort((a, b) => Number(b.own) - Number(a.own) || b.strength - a.strength || a.entry.name.localeCompare(b.entry.name))
		.slice(0, 20).map(item => item.entry));
	const knownSchemes = $derived(knownPlayerSchemes(story.schemes, { storyMetadata: story.campaignProjection?.story.metadata, threads: story.campaignProjection?.threads }));
	const activeAgreements = $derived(story.agreements.filter(agreement => isCurrentAgreement(agreement) && agreement.secrecy !== 'secret'));
	const pastAgreements = $derived(story.agreements.filter(agreement => !isCurrentAgreement(agreement) && agreement.secrecy !== 'secret').sort((a, b) => b.updatedAt - a.updatedAt));
	/** Open narrative threads, read-only. Scheme-linked and Director plot-card threads stay in the GM view. */
	const journalThreads = $derived(playerJournalThreads(story.campaignProjection?.threads));
	const journalCount = $derived(journalThreads.length + activeAgreements.length + knownSchemes.length);
	const time = $derived.by(() => {
		const canonical = story.campaignProjection?.story.currentWorldTime;
		if (typeof canonical === 'string' && canonical.trim()) return canonical.trim();
		const value = story.currentStory?.timeTracker;
		if (!value) return null;
		return `Day ${value.years ? `${value.years}·` : ''}${value.days}, ${String(value.hours).padStart(2, '0')}:${String(value.minutes).padStart(2, '0')}`;
	});
	const tabItems = $derived<TabItem[]>([
		{ id: 'scene', label: TAB_LABELS.scene },
		{ id: 'character', label: TAB_LABELS.character, hidden: !protagonist },
		{ id: 'party', label: TAB_LABELS.party, hidden: !protagonist && activeCharacters.length === 0 },
		{ id: 'people', label: TAB_LABELS.people, hidden: playerCharacters.length === 0 },
		{ id: 'places', label: TAB_LABELS.places, hidden: visiblePlaces.length === 0 },
		{ id: 'factions', label: TAB_LABELS.factions, hidden: factionReferences.length === 0 },
		{ id: 'journal', label: TAB_LABELS.journal, count: journalCount || undefined },
		{ id: 'inventory', label: TAB_LABELS.inventory, hidden: playerItems.length === 0 },
	]);
	const currentTab = $derived((tabItems.some(item => item.id === tab && !item.hidden) ? tab : 'scene') as Tab);
	const abilityItems = $derived(DND_ABILITIES.map(ability => {
		const score = playerSheet.abilities[ability.id];
		return { label: ability.name, value: `${score} (${signed(abilityModifier(score))})` };
	}));
	const statSteppers = $derived([
		{ label: 'Armor class', value: `${statsDraft.armorClass}`, change: (amount: number) => adjustStat('armorClass', amount) },
		{ label: 'Speed', value: `${statsDraft.speed} ft.`, change: (amount: number) => adjustStat('speed', amount) },
		{ label: 'Current HP', value: `${statsDraft.hitPoints.current}`, change: (amount: number) => adjustHitPoints('current', amount) },
		{ label: 'Maximum HP', value: `${statsDraft.hitPoints.max}`, change: (amount: number) => adjustHitPoints('max', amount) },
		{ label: 'Proficiency', value: `+${statsDraft.proficiencyBonus}`, change: (amount: number) => adjustStat('proficiencyBonus', amount) },
	]);

	function signed(value: number): string {
		return `${value >= 0 ? '+' : ''}${value}`;
	}

	function itemQuantity(item: { quantity: number; metadata: Record<string, unknown> | null }): string {
		if (item.metadata?.quantityKnown === false) return '';
		return item.quantity === 0 ? 'None left' : item.quantity > 1 ? `Quantity ${item.quantity}` : '';
	}

	function itemHolder(item: { metadata: Record<string, unknown> | null }): string {
		const ownerId = typeof item.metadata?.ownerId === 'string' ? item.metadata.ownerId : null;
		return ownerId && ownerId !== protagonist?.id ? characterNames.get(ownerId) ?? '' : '';
	}

	function factionState(entry: Entry): FactionEntryState {
		return entry.state as FactionEntryState;
	}

	function latestFactionMove(name: string) {
		return [...story.factionActions]
			.filter(action => action.factionName.toLowerCase() === name.toLowerCase())
			.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
	}

	/** A record the player may not see: hidden on the record itself or in the projection's visibility index. */
	function hiddenFromPlayer(id: string): boolean {
		return !isPlayerVisible({ id }, visibilityIndex);
	}

	/** The leader's name, unless the leader is a character the player does not know. */
	function factionLeader(state: FactionEntryState): string {
		const name = state.leaderName?.trim() ?? '';
		if (!name) return '';
		const id = state.leaderEntityId ?? '';
		const known = story.characters.find(character => (id && character.id === id) || character.name.toLowerCase() === name.toLowerCase());
		if (known) return known.relationship === 'self' || isPlayerVisible(known, visibilityIndex) ? name : '';
		// A leader that is not loaded has no visibility to check, so the name is shown only for a record the
		// projection lists as player-visible.
		return id && visibilityIndex.has(id) && !hiddenFromPlayer(id) ? name : '';
	}

	/** Territory as place names. Hidden places and raw record ids are left out. */
	function factionTerritory(state: FactionEntryState): string[] {
		const names: string[] = [];
		for (const value of state.territory ?? []) {
			const key = value.trim().toLowerCase();
			if (!key) continue;
			const place = story.locations.find(location => location.id === value || location.name.toLowerCase() === key)
				?? story.lorebookEntries.find(entry => !entry.deleted && (entry.id === value || (entry.type === 'location' && entry.name.toLowerCase() === key)));
			if (place ? !isPlayerVisible(place, visibilityIndex) : hiddenFromPlayer(value) || looksLikeRecordId(value)) continue;
			const name = place?.name ?? value.trim();
			if (!names.includes(name)) names.push(name);
		}
		return names;
	}

	/** Known members the player can see; anyone else is dropped, not counted. */
	function factionPeople(state: FactionEntryState) {
		return resolvePeople(state.knownMembers, playerCharacters, id => {
			if (hiddenFromPlayer(id)) return null;
			const entry = story.lorebookEntries.find(row => row.id === id && row.type === 'character' && !row.deleted);
			return entry && isPlayerVisible(entry, visibilityIndex) && !story.characters.some(character => character.name.toLowerCase() === entry.name.toLowerCase() && !playerCharacters.includes(character)) ? entry.name : null;
		});
	}

	function characterMetadata(character: Character): Record<string, unknown> {
		return character.metadata && typeof character.metadata === 'object' ? character.metadata : {};
	}

	function characterPartyRole(character: Character): string {
		const value = characterMetadata(character).partyRole;
		if (typeof value === 'string' && value.trim()) return value.trim();
		if (character.relationship === 'self') return 'Player character';
		const relationship = character.relationship?.trim();
		return relationship && !['unknown', 'neutral'].includes(relationship.toLowerCase()) ? relationship : 'Companion';
	}

	/** A short badge only; prose dispositions go in the row body via dispositionNote. */
	function relationshipLabel(character: Character): string {
		return relationshipBadge(character) ?? 'Known';
	}

	function setPortraitBusy(busy: boolean, characterId: string) {
		if (busy) portraitBusyId = characterId;
		else if (portraitBusyId === characterId) portraitBusyId = null;
	}

	function metadataString(character: Character, key: string): string {
		const value = characterMetadata(character)[key];
		return typeof value === 'string' ? value.trim() : '';
	}

	function metadataList(character: Character, key: string): string[] {
		const value = characterMetadata(character)[key];
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
	}

	function characterFactionTags(character: Character): string[] {
		return [...new Set([...metadataList(character, 'factionTags'), metadataString(character, 'factionName')].filter(Boolean))];
	}

	function characterAppearance(character: Character): string {
		return metadataString(character, 'appearance') || Object.values(character.visualDescriptors ?? {}).filter((value): value is string => typeof value === 'string' && value.trim().length > 0).join(', ');
	}

	function selectTab(next: string) {
		selectedNpcId = null;
		npcError = null;
		tab = next;
	}

	function openCharacterSheet(character: Character, returnTab: Tab = currentTab) {
		if (character.relationship === 'self') {
			selectedNpcId = null;
			tab = 'character';
			return;
		}
		selectedNpcId = character.id;
		npcReturnTab = returnTab;
		npcSection = 'overview';
		npcError = null;
	}

	function closeNpcSheet() {
		selectedNpcId = null;
		npcError = null;
		tab = npcReturnTab;
	}

	function editInGmView(character: Character) {
		storyUi.openWorld('gm', 'cast', { characterId: character.id });
	}

	function openInLore(section: string, record: { id: string; name: string }) {
		storyUi.closeWorld();
		app.openLore({ storyId: story.currentStory?.id, section, recordId: record.id, query: record.name });
	}

	function relatedEntryName(entryId: string): string {
		return story.lorebookEntries.find(entry => entry.id === entryId)?.name ?? 'Unknown entry';
	}

	async function setPartyMembership(character: Character, member: boolean) {
		if (saveBusy) return;
		partyBusyId = character.id;
		partyError = null;
		try {
			await story.updateCharacterParty(character.id, { member, ...(member ? {} : { role: null }) });
		} catch (error) {
			partyError = error instanceof Error ? error.message : 'Could not update the party.';
		}
		partyBusyId = null;
	}

	/** Saves the party role only. Portraits are saved by PortraitMenu, which never sends a role. */
	async function savePartyRole(character: Character) {
		if (saveBusy) return;
		partyBusyId = character.id;
		partyError = null;
		try {
			await story.updateCharacterParty(character.id, { role: roleDrafts[character.id] ?? characterPartyRole(character) });
			const { [character.id]: _saved, ...rest } = roleDrafts;
			roleDrafts = rest;
		} catch (error) {
			partyError = error instanceof Error ? error.message : 'Could not save party details.';
		}
		partyBusyId = null;
	}

	function adjustAbility(ability: DndAbility, amount: number) {
		statsDraft = { ...statsDraft, abilities: { ...statsDraft.abilities, [ability]: Math.max(1, Math.min(30, statsDraft.abilities[ability] + amount)) } };
	}

	function adjustStat(stat: 'armorClass' | 'speed' | 'proficiencyBonus', amount: number) {
		const maximum = stat === 'armorClass' ? 99 : stat === 'speed' ? 300 : 20;
		statsDraft = { ...statsDraft, [stat]: Math.max(0, Math.min(maximum, statsDraft[stat] + amount)) };
	}

	function adjustHitPoints(part: 'current' | 'max', amount: number) {
		const next = { ...statsDraft.hitPoints, [part]: Math.max(part === 'max' ? 1 : 0, Math.min(999, statsDraft.hitPoints[part] + amount)) };
		if (part === 'max') next.current = Math.min(next.current, next.max);
		statsDraft = { ...statsDraft, hitPoints: next };
	}

	function beginStatsEdit() {
		statsDraft = normalizePlayerSheet(protagonistMetadata.playerSheet);
		statsSaveError = null;
		editingStats = true;
	}

	async function saveStats() {
		if (!protagonist || savingStats) return;
		savingStats = true;
		statsSaveError = null;
		try {
			const playerSheet = normalizePlayerSheet(statsDraft);
			playerSheet.hitPoints.current = Math.min(playerSheet.hitPoints.current, playerSheet.hitPoints.max);
			await story.saveProtagonist({ name: protagonist.name, description: protagonist.description, traits: protagonist.traits, playerSheet });
			editingStats = false;
		} catch (error) {
			statsSaveError = error instanceof Error ? error.message : 'Could not save player stats.';
		}
		savingStats = false;
	}

	function cancelStats() {
		statsDraft = normalizePlayerSheet(protagonistMetadata.playerSheet);
		statsSaveError = null;
		editingStats = false;
	}

	function conditionTone(severity: string | null): 'neutral' | 'warning' | 'danger' {
		return severity === 'critical' || severity === 'severe' ? 'danger' : severity === 'moderate' ? 'warning' : 'neutral';
	}

	$effect(() => { if (!editingStats) statsDraft = normalizePlayerSheet(protagonistMetadata.playerSheet); });

	// A focus that arrives while this view is showing opens that character; it is applied once, like the GM view's.
	$effect(() => {
		const target = storyUi.worldFocus;
		if (!target?.characterId || storyUi.worldView !== 'player') return;
		untrack(() => {
			const focused = playerCharacters.find(character => character.id === target.characterId);
			if (focused && selectedNpcId !== focused.id) openCharacterSheet(focused, 'scene');
			if (storyUi.worldFocus === target) storyUi.worldFocus = null;
		});
	});
</script>

<div class="world-body">
	<div class="world-tabbar">
		<Tabs label="Player sections" items={tabItems} panelId={PANEL_ID} bind:value={() => currentTab, (next) => selectTab(next)} />
	</div>

	<div id={PANEL_ID} class="world-panel" role="tabpanel" aria-labelledby={tabElementId(PANEL_ID, currentTab)}>
		{#if selectedNpc}
			<div class="dossier">
				<div><Button variant="ghost" size="sm" icon={ArrowLeft} onclick={closeNpcSheet}>Back to {TAB_LABELS[npcReturnTab]}</Button></div>
				<div class="profile">
					<CharacterPortrait name={selectedNpc.name} src={selectedNpc.portrait} size={heroSize} subtitle={relationshipLabel(selectedNpc)} onerror={() => npcError = `Could not load ${selectedNpc.name}'s portrait.`} />
					<div class="profile-text">
						<h3 class="profile-name">{selectedNpc.name}</h3>
						<p class="ui-meta">
							<span>{relationshipLabel(selectedNpc)}</span>
							{#if characterMetadata(selectedNpc).partyMember === true}<span>{characterPartyRole(selectedNpc)}</span>{/if}
						</p>
						<PortraitMenu character={selectedNpc} disabled={saveBusy} onbusy={setPortraitBusy} />
					</div>
				</div>

				<div class="dossier-bar">
					<Segmented label="Dossier section" size="sm" options={[{ value: 'overview', label: 'Overview' }, { value: 'relationships', label: 'Relations' }]} bind:value={npcSection} />
					<div class="dossier-links">
						<IconButton label="Open {selectedNpc.name} in people and places" icon={Database} size="sm" onclick={() => openInLore('characters', selectedNpc)} />
						{#if runnerDesk.toolsVisible}
							<Button variant="ghost" size="sm" icon={Lock} onclick={() => editInGmView(selectedNpc)}>Edit in GM view</Button>
						{/if}
					</div>
				</div>

				{#if npcSection === 'overview'}
					<StatRow items={[
						{ label: 'Status', value: selectedNpc.status.charAt(0).toUpperCase() + selectedNpc.status.slice(1) },
						{ label: 'Last known', value: playerPlaces.get(selectedNpc.id)?.name || 'Unknown' },
					]} />
					{#if dispositionNote(selectedNpc)}
						<div class="block"><h4 class="block-title">Disposition</h4><p class="prose">{dispositionNote(selectedNpc)}</p></div>
					{/if}
					{#if publicCharacterDescription(selectedNpc)}
						<div class="block"><h4 class="block-title">About</h4><p class="prose">{displayText(publicCharacterDescription(selectedNpc))}</p></div>
					{/if}
					{#if characterAppearance(selectedNpc)}
						<div class="block"><h4 class="block-title">Appearance</h4><p class="prose">{characterAppearance(selectedNpc)}</p></div>
					{/if}
					{#if metadataString(selectedNpc, 'voice')}
						<div class="block"><h4 class="block-title">Voice</h4><p class="prose">{metadataString(selectedNpc, 'voice')}</p></div>
					{/if}
					{#if selectedNpc.traits.length}
						<div class="block"><h4 class="block-title">Traits</h4><div class="pill-row">{#each selectedNpc.traits as trait}<Pill>{trait}</Pill>{/each}</div></div>
					{/if}
					{#if metadataList(selectedNpc, 'motivations').length}
						<div class="block"><h4 class="block-title">Motivations</h4><ul class="bullets">{#each metadataList(selectedNpc, 'motivations') as item}<li>{item}</li>{/each}</ul></div>
					{/if}
					{#if metadataList(selectedNpc, 'pressures').length}
						<div class="block"><h4 class="block-title">Active pressures</h4><ul class="bullets">{#each metadataList(selectedNpc, 'pressures') as item}<li>{item}</li>{/each}</ul></div>
					{/if}
				{:else}
					<div class="block">
						<h4 class="block-title">Relationship to player</h4>
						<p class="relationship">{metadataString(selectedNpc, 'currentDisposition') || selectedNpc.relationship || 'Undetermined'}</p>
						{#if typeof selectedNpcState?.relationship?.level === 'number'}
							<StatRow items={[{ label: 'Affinity', value: signed(selectedNpcState.relationship.level), hint: 'From −100 to +100' }]} />
						{/if}
					</div>
					<div class="block">
						<h4 class="block-title">Faction ties</h4>
						{#if characterFactionTags(selectedNpc).length}
							<div class="pill-row">{#each characterFactionTags(selectedNpc) as faction}<Pill>{faction}</Pill>{/each}</div>
						{:else}
							<p class="ui-hint">No explicit faction tags yet.</p>
						{/if}
					</div>
					<div class="block">
						<h4 class="block-title">Connected lore <span class="block-count">{selectedNpcRelationships.length}</span></h4>
						{#if selectedNpcRelationships.length}
							<ul class="plain-list">
								{#each selectedNpcRelationships as connection}
									{@const peerId = connection.sourceEntryId === selectedNpcEntry?.id ? connection.targetEntryId : connection.sourceEntryId}
									<li><span class="plain-list-title">{relatedEntryName(peerId)}</span><span class="ui-hint">{connection.label || connection.type.replaceAll('-', ' ')}</span></li>
								{/each}
							</ul>
						{:else}
							<p class="ui-hint">No explicit lore links yet. Faction tags and party membership still give the GM usable context.</p>
						{/if}
					</div>
					<div class="block block-row">
						<div class="min-w-0">
							<h4 class="block-title">Active party</h4>
							<p class="ui-hint">{characterMetadata(selectedNpc).partyMember === true ? characterPartyRole(selectedNpc) : 'Not traveling with the player'}</p>
						</div>
						{#if characterMetadata(selectedNpc).partyMember === true}
							<Button variant="ghost" size="sm" icon={UserMinus} class="is-danger" loading={partyBusyId === selectedNpc.id} disabled={partyBusyId !== null && partyBusyId !== selectedNpc.id} onclick={() => setPartyMembership(selectedNpc, false)}>Remove</Button>
						{:else}
							<Button variant="secondary" size="sm" icon={UserPlus} loading={partyBusyId === selectedNpc.id} disabled={partyBusyId !== null && partyBusyId !== selectedNpc.id} onclick={() => setPartyMembership(selectedNpc, true)}>Add to party</Button>
						{/if}
					</div>
				{/if}
				{#if npcError || partyError}<Notice tone="danger">{npcError || partyError}</Notice>{/if}
			</div>
		{:else if currentTab === 'character' && protagonist}
			<div class="stack">
				<div class="profile">
					<CharacterPortrait name={protagonist.name} src={protagonist.portrait} size={heroSize} subtitle="Player character" onerror={() => partyError = `Could not load ${protagonist.name}'s portrait.`} />
					<div class="profile-text">
						<h3 class="profile-name">{protagonist.name}</h3>
						<p class="ui-meta"><span>Player character</span></p>
						<PortraitMenu character={protagonist} disabled={saveBusy} onbusy={setPortraitBusy} />
					</div>
				</div>
				{#if protagonist.traits.length}<div class="pill-row">{#each protagonist.traits.slice(0, 12) as trait}<Pill>{trait}</Pill>{/each}</div>{/if}
				{#if protagonist.traits.length > 12}<Disclosure quiet summary="More traits" meta={`${protagonist.traits.length - 12}`}><div class="pill-row">{#each protagonist.traits.slice(12) as trait}<Pill>{trait}</Pill>{/each}</div></Disclosure>{/if}
				{#if partyError}<Notice tone="danger">{partyError}</Notice>{/if}
				{#if protagonistDescription}<p class="prose">{protagonistDescription}</p>{/if}
			</div>

			{#key protagonist.id}<PlayerCapabilities character={protagonist} />{/key}

			{#if playerConditions.length}
				<Section title="Conditions" level={3} count={playerConditions.length}>
					<div class="pill-row">
						{#each playerConditions as condition}
							<Pill tone={conditionTone(condition.severity)} title={condition.detail ?? undefined}>{condition.name}{condition.severity ? ` · ${condition.severity}` : ''}</Pill>
						{/each}
					</div>
					{#if playerConditions.some(condition => condition.detail)}
						<ul class="plain-list conditions">
							{#each playerConditions.filter(condition => condition.detail) as condition}<li><span class="plain-list-title">{condition.name}</span><span class="ui-hint">{condition.detail}</span></li>{/each}
						</ul>
					{/if}
				</Section>
			{/if}

			{#if story.currentStory?.playerReputation || playerAssets.length}
				<Section title="Your standing" level={3}>
					<div class="stack">
						{#if story.currentStory?.playerReputation}<p class="prose">{story.currentStory.playerReputation}</p>{/if}
						{#if playerAssets.length}
							<div class="block"><h4 class="block-title">Assets</h4><div class="pill-row">{#each playerAssets as asset}<Pill>{asset}</Pill>{/each}</div></div>
						{/if}
					</div>
				</Section>
			{/if}

			<Disclosure summary="Dice stats" meta={hasSavedPlayerSheet ? 'Fallback only' : 'Not set'} bind:open={diceStatsOpen}>
				<div class="stack">
					<p class="ui-hint">Checks are judged from your skills and abilities above. These D&D numbers are used only when no Decisions model answers, as a d20 modifier; leave them unset if you don't roll dice.</p>
					{#if !editingStats}<div><Button variant="ghost" size="sm" icon={Pencil} aria-label="Edit dice stats" onclick={beginStatsEdit}>Edit dice stats</Button></div>{/if}
					{#if editingStats}
						<p class="ui-hint">Use − and +, then save once.</p>
						<div class="stepper-grid">
							{#each DND_ABILITIES as ability}
								{@const score = statsDraft.abilities[ability.id]}
								<div class="stepper">
									<span class="ui-label">{ability.name}</span>
									<div class="stepper-controls">
										<IconButton label="Decrease {ability.name}" icon={Minus} variant="solid" size="sm" onclick={() => adjustAbility(ability.id, -1)} />
										<span class="stepper-value">{score} <span class="stepper-mod">({signed(abilityModifier(score))})</span></span>
										<IconButton label="Increase {ability.name}" icon={Plus} variant="solid" size="sm" onclick={() => adjustAbility(ability.id, 1)} />
									</div>
								</div>
							{/each}
							{#each statSteppers as stat}
								<div class="stepper">
									<span class="ui-label">{stat.label}</span>
									<div class="stepper-controls">
										<IconButton label="Decrease {stat.label}" icon={Minus} variant="solid" size="sm" onclick={() => stat.change(-1)} />
										<span class="stepper-value">{stat.value}</span>
										<IconButton label="Increase {stat.label}" icon={Plus} variant="solid" size="sm" onclick={() => stat.change(1)} />
									</div>
								</div>
							{/each}
						</div>
						<div class="form-actions">
							<Button variant="primary" icon={Save} loading={savingStats} onclick={saveStats}>Save stats</Button>
							<Button variant="ghost" disabled={savingStats} onclick={cancelStats}>Cancel</Button>
						</div>
						{#if statsSaveError}<p class="ui-error" role="alert">{statsSaveError}</p>{/if}
					{:else if hasSavedPlayerSheet}
						<StatRow layout="tiles" items={abilityItems} />
						<StatRow items={[
							{ label: 'Armor class', value: playerSheet.armorClass },
							{ label: 'Hit points', value: `${playerSheet.hitPoints.current} / ${playerSheet.hitPoints.max}` },
							{ label: 'Speed', value: `${playerSheet.speed} ft.` },
							{ label: 'Proficiency', value: `+${playerSheet.proficiencyBonus}` },
						]} />
					{/if}
				</div>
			</Disclosure>
		{:else if currentTab === 'party'}
			<Section title="Traveling company" level={3} count={partyMembers.length} description="The GM keeps these companions in working memory.">
				{#snippet actions()}
					<Button variant={managingParty ? 'secondary' : 'ghost'} size="sm" icon={Users} aria-expanded={managingParty} onclick={() => managingParty = !managingParty}>{managingParty ? 'Done' : 'Manage party'}</Button>
				{/snippet}
				{#if !partyMembers.length}
					<EmptyState compact icon={Users} title="No one is traveling with you yet." />
				{:else if managingParty}
					<p class="ui-hint">Upload a portrait or paste an image URL. Roles help the GM understand what each companion contributes.</p>
					<div class="row-list">
						{#each partyMembers as member (member.id)}
							<div class="manage-row">
								<Avatar name={member.name} src={member.portrait} size={56} shape="portrait" />
								<div class="manage-main">
									<p class="manage-name">{member.name}{#if member.relationship === 'self'}<Pill tone="accent">You</Pill>{/if}</p>
									<div class="manage-role">
										<input class="ui-input" value={roleDrafts[member.id] ?? characterPartyRole(member)} oninput={(event) => roleDrafts = { ...roleDrafts, [member.id]: event.currentTarget.value }} aria-label="{member.name} party role" placeholder="Party role" />
										<Button variant="secondary" size="sm" aria-label="Save {member.name}'s role" loading={partyBusyId === member.id} disabled={saveBusy && partyBusyId !== member.id} onclick={() => savePartyRole(member)}>Save</Button>
									</div>
									<PortraitMenu character={member} disabled={saveBusy} onbusy={setPortraitBusy} />
								</div>
								{#if member.relationship !== 'self'}
									<div class="manage-actions">
										<IconButton label="Remove {member.name} from the party" icon={UserMinus} size="sm" disabled={saveBusy} onclick={() => setPartyMembership(member, false)} />
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{:else}
					<div class="row-list">
						{#each partyMembers as member (member.id)}
							<ListRow title={member.name} label="Open {member.name}" meta={characterPartyRole(member)} onclick={() => openCharacterSheet(member, 'party')}>
								{#snippet leading()}<Avatar name={member.name} src={member.portrait} size={56} shape="portrait" />{/snippet}
							</ListRow>
						{/each}
					</div>
				{/if}
			</Section>
			{#if managingParty}
				<Section title="Add a known character" level={3} count={availablePartyCharacters.length}>
					{#if availablePartyCharacters.length}
						<div class="row-list">
							{#each availablePartyCharacters as character (character.id)}
								<ListRow title={character.name} meta={relationshipLabel(character)}>
									{#snippet leading()}<Avatar name={character.name} src={character.portrait} size={56} shape="portrait" />{/snippet}
									{#snippet trailing()}
										<Button variant="secondary" size="sm" icon={UserPlus} loading={partyBusyId === character.id} disabled={saveBusy && partyBusyId !== character.id} onclick={() => setPartyMembership(character, true)}>Add</Button>
									{/snippet}
								</ListRow>
							{/each}
						</div>
					{:else}
						<EmptyState compact title="Every active character is already traveling with the party." />
					{/if}
				</Section>
			{/if}
			{#if partyError}<Notice tone="danger">{partyError}</Notice>{/if}
		{:else if currentTab === 'people'}
			<div class="stack">
				<div class="row-list">
					{#each activePeople as character (character.id)}
						<ListRow title={character.name} label="Open {character.name}" onclick={() => openCharacterSheet(character, 'people')}>
							{#snippet leading()}<Avatar name={character.name} src={character.portrait} size={56} shape="portrait" />{/snippet}
							{#snippet trailing()}<Pill tone={character.relationship === 'self' || characterMetadata(character).partyMember === true ? 'accent' : 'neutral'}>{relationshipLabel(character)}</Pill>{/snippet}
							{#if dispositionNote(character)}<p class="line-clamp-2">{dispositionNote(character)}</p>{/if}
							{#if publicCharacterDescription(character)}<p class="line-clamp-2">{displayText(publicCharacterDescription(character))}</p>{/if}
						</ListRow>
					{:else}
						<EmptyState compact title="No active characters yet." />
					{/each}
				</div>
				<div class="panel-footer">
					{#if runnerDesk.toolsVisible}
						<Button variant="ghost" size="sm" icon={Lock} onclick={() => storyUi.openWorld('gm', 'cast')}>Add or edit characters in GM view</Button>
					{/if}
				</div>
			</div>
		{:else if currentTab === 'places'}
			<div class="row-list">
				{#each visiblePlaces as location (location.id)}
					<ListRow title={location.name} meta={location.current ? 'Current location' : 'Visited'} current={location.current}>
						{#snippet leading()}
							<!-- A place's picture is shown only where canon lets the player see the place; a hidden current scene keeps the pin. -->
							{#if location.picture && failedPlacePictures[location.id] !== location.picture && isPlayerVisible(location, visibilityIndex)}
								<img class="place-thumb" src={location.picture} alt="" width="48" height="36" loading="lazy" decoding="async" onerror={() => { failedPlacePictures[location.id] = location.picture ?? ''; }} />
							{:else}
								<MapPin size={16} aria-hidden="true" />
							{/if}
						{/snippet}
							{#snippet trailing()}<IconButton label="Open {location.name} in people and places" icon={Database} size="sm" onclick={() => openInLore('locations', location)} />{/snippet}
						{#if location.description}<p class="line-clamp-3">{location.description}</p>{/if}
					</ListRow>
				{/each}
			</div>
		{:else if currentTab === 'factions'}
			{#if factionEntries.length === 0}
				<EmptyState title="No active factions yet" description="{factionReferences.length} faction notes are in people and places. They will not act on their own until someone gives them a goal." />
			{:else}
				<div class="faction-list">
					{#each factionEntries as entry (entry.id)}
						{@const state = factionState(entry)}
						{@const move = latestFactionMove(entry.name)}
						{@const project = state.projects?.[0]}
						<!-- Player-safe fields only: no holding notes, named assets, unresolved members or goal progress. -->
						<FactionCard
							name={entry.name}
							status={state.status}
							disposition={state.disposition}
							description={entry.description}
							leader={factionLeader(state)}
							territory={factionTerritory(state)}
							holdings={state.holdings}
							resources={state.resources}
							standing={state.playerStanding}
							goal={state.goals?.[0] ? { text: state.goals[0].description } : null}
							project={project ? { text: project.project, progress: progressPercent(project.progress, 'fraction') } : null}
							pressure={state.pressure}
							people={factionPeople(state)}
							move={move ? { action: move.action, motivation: move.motivation } : null}
						>
							{#snippet actions()}<IconButton label="Open {entry.name} in people and places" icon={Database} size="sm" onclick={() => openInLore('factions', entry)} />{/snippet}
						</FactionCard>
					{/each}
				</div>
			{/if}
		{:else if currentTab === 'journal'}
			{#if journalCount === 0 && pastAgreements.length === 0}
				<EmptyState compact title="No open threads, agreements or known schemes yet." />
			{/if}
			{#if journalThreads.length}
				<Section title="Open threads" level={3} count={journalThreads.length}>
					<ul class="journal-list">
						{#each journalThreads as thread, index (String(thread.id ?? index))}
							<li><p class="prose">{thread.description}</p><p class="ui-meta"><span>{thread.status}</span>{#if thread.significance}<span>{thread.significance}</span>{/if}</p></li>
						{/each}
					</ul>
				</Section>
			{/if}
			{#if activeAgreements.length}
				<Section title="Agreements" level={3} count={activeAgreements.length}>
					<ul class="journal-list">
						{#each activeAgreements as agreement (agreement.id)}
							<li><p class="prose">{agreement.terms}</p><p class="ui-meta"><span>{agreement.parties.join(' and ')}</span><span>{agreement.category}</span><span>{agreement.status}</span></p></li>
						{/each}
					</ul>
				</Section>
			{/if}
			{#if pastAgreements.length}
				<Disclosure summary="Past agreements" meta={String(pastAgreements.length)}>
					<ul class="journal-list">
						{#each pastAgreements as agreement (agreement.id)}
							<li><p class="prose">{agreement.terms}</p><p class="ui-meta"><span>{agreement.parties.join(' and ')}</span><span>{agreement.category}</span><span>{agreement.status}</span></p></li>
						{/each}
					</ul>
				</Disclosure>
			{/if}
			{#if knownSchemes.length}
				<Section title="Known schemes" level={3} count={knownSchemes.length}>
					<ul class="journal-list">
						{#each knownSchemes as scheme (scheme.id)}
							<li><p class="prose">{scheme.goal}</p><p class="ui-meta"><span>{scheme.ownerName}</span><span>{scheme.status}</span></p></li>
						{/each}
					</ul>
				</Section>
			{/if}
			<div class="panel-footer">
				{#if runnerDesk.toolsVisible}
					<Button variant="ghost" size="sm" icon={Lock} onclick={() => storyUi.openWorld('gm', 'plot')}>Manage in GM view</Button>
				{/if}
			</div>
		{:else if currentTab === 'inventory'}
			<div class="row-list">
				{#each playerItems as item (item.id)}
					<ListRow title={item.name} meta={[itemHolder(item) ? `Held by ${itemHolder(item)}` : '', itemQuantity(item)].filter(Boolean).join(' · ') || undefined}>
						{#snippet leading()}<Package size={16} aria-hidden="true" />{/snippet}
						{#snippet trailing()}{#if item.equipped}<Pill tone="accent">Equipped</Pill>{/if}{/snippet}
						{#if item.description}<p class="line-clamp-3">{item.description}</p>{/if}
					</ListRow>
				{/each}
			</div>
		{:else}
			<div class="stack scene-stack">
				{#if currentLocation || time}
					<div class="scene">
						{#if currentLocation}<h3 class="scene-title">{currentLocation.name}</h3>{/if}
						{#if time}<p class="scene-time"><Clock size={14} aria-hidden="true" />{time}</p>{/if}
						{#if currentLocation?.description}<p class="prose">{currentLocation.description}</p>{/if}
					</div>
				{:else}
					<EmptyState compact icon={MapPin} title="No current scene recorded yet." />
				{/if}
				{#if presentCharacters.length}
					<div class="block">
						<h4 class="block-title">Present</h4>
						<div class="present-list">
							{#each presentCharacters as character (character.id)}
								<button type="button" class="present-person" aria-label="Open {character.name}" onclick={() => openCharacterSheet(character, 'scene')}>
									<Avatar name={character.name} src={character.portrait} size={40} />
									<span>{character.name}</span>
								</button>
							{/each}
						</div>
					</div>
				{/if}
				{#if visibleMeters.length}
					<div class="meters">{#each visibleMeters as meter, index (index)}<Meter label={meter.name} value={meter.value} max={meter.max} />{/each}</div>
				{/if}
				<p class="ui-meta"><span>In scene {presentCharacters.length}</span><span>Items {playerItems.length}</span></p>
			</div>
		{/if}
	</div>
</div>

<style>
	/* minmax(0, 1fr): an implicit auto column grows to the tab row's full width on a phone. */
	.world-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-5); min-width: 0; }
	/* Sticky under the sheet header: pulled into the body's top padding and across its side padding. */
	.world-tabbar { position: sticky; top: 0; z-index: 2; margin: calc(var(--space-4) * -1) calc(var(--space-5) * -1) 0; padding: var(--space-1) var(--space-5) 0; background: var(--bg-elevated); }
	/* Block flow: direct children, Sections included, sit --section-gap apart (Section adds no margin itself). */
	.world-panel { min-width: 0; }
	.world-panel > :global(*) + :global(*) { margin-top: var(--section-gap); }
	.scene-stack { gap: var(--space-5); }
	.stack, .dossier, .block { display: grid; gap: var(--space-3); min-width: 0; }
	.dossier { gap: var(--space-5); }
	.block { gap: var(--space-2); }
	.block-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
	.block-title { display: flex; align-items: baseline; gap: var(--space-2); color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.block-count { color: var(--text-muted); font-weight: var(--weight-regular); font-size: var(--fs-12); }
	.prose { color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.6; white-space: pre-line; overflow-wrap: anywhere; }
	.pill-row { display: flex; flex-wrap: wrap; gap: 6px; }
	.row-list { display: grid; gap: var(--space-1); min-width: 0; }
	.place-thumb { display: block; width: 48px; height: 36px; border-radius: var(--r-sm); background: var(--bg-tertiary); object-fit: cover; }
	.faction-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; }
	.panel-footer { display: flex; justify-content: flex-start; }
	.form-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }

	.profile { display: flex; align-items: flex-start; gap: var(--space-4); min-width: 0; }
	.profile-text { display: grid; flex: 1 1 auto; align-content: start; gap: var(--space-1); min-width: 0; padding-top: 2px; }
	.profile-text > :global(.portrait-menu) { margin-top: var(--space-2); }
	.profile-name, .scene-title { color: var(--text-primary); font: var(--weight-medium) 1.25rem / var(--lh-tight) var(--font-display); letter-spacing: -0.01em; overflow-wrap: anywhere; }
	.relationship { color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); text-transform: capitalize; }
	.dossier-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.dossier-links { display: flex; align-items: center; gap: var(--space-1); }

	.bullets { display: grid; gap: var(--space-1); padding-left: 1.1em; color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.55; list-style: disc; }
	.plain-list { display: grid; gap: var(--space-2); }
	.plain-list li { display: grid; gap: 2px; }
	.plain-list-title { color: var(--text-primary); font-size: var(--fs-14); }
	.conditions { margin-top: var(--space-3); }

	.stepper-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(9.5rem, 1fr)); gap: var(--space-4); }
	.stepper { display: grid; gap: var(--space-1); }
	.stepper-controls { display: flex; align-items: center; gap: var(--space-2); }
	.stepper-value { flex: 1 1 auto; color: var(--text-primary); font-size: var(--fs-16); font-weight: var(--weight-medium); font-variant-numeric: tabular-nums; text-align: center; white-space: nowrap; }
	.stepper-mod { color: var(--text-muted); font-size: var(--fs-12); font-weight: var(--weight-regular); }

	.manage-row { display: flex; align-items: flex-start; gap: var(--space-3); padding: var(--space-2) 0; }
	.manage-main { display: grid; flex: 1 1 auto; gap: var(--space-2); min-width: 0; }
	.manage-name { display: flex; align-items: center; gap: var(--space-2); color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); }
	.manage-role { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
	.manage-role .ui-input { flex: 1 1 auto; min-width: 0; }
	.manage-actions { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-1); }

	.journal-list { display: grid; gap: var(--space-4); }
	.journal-list li { display: grid; gap: 2px; }

	.scene { display: grid; gap: var(--space-2); }
	.scene-time { display: inline-flex; align-items: center; gap: 6px; color: var(--text-muted); font-size: var(--fs-13); }
	.present-list { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	.present-person { display: inline-flex; align-items: center; gap: var(--space-2); min-height: 48px; padding: 4px 14px 4px 4px; border-radius: var(--r-full); background: var(--tint-1); color: var(--text-primary); font-size: var(--fs-13); transition: background-color var(--dur-1) var(--ease-out); }
	.present-person:hover { background: var(--tint-2); }
	.meters { display: grid; gap: var(--space-3); }

	@media (max-width: 639px) {
		.world-tabbar { margin-inline: calc(var(--space-4) * -1); padding-inline: var(--space-4); }
		.profile { gap: var(--space-3); }
	}
</style>
