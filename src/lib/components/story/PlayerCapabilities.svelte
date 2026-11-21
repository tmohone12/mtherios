<script lang="ts">
	import { CircleAlert, Pencil, Plus, Save, Shield, Sparkles, X } from 'lucide-svelte';
	import { SKILL_LEVELS, playerCapabilitiesSchema, readPlayerCapabilities, skillLevelLabel, type SkillLevel } from '$lib/contracts/playerCapabilities';
	import { story } from '$lib/stores/story.svelte';
	import type { Character } from '$lib/types';
	import { Button, Field, IconButton, Pill, Section } from '$lib/components/ui';
	import type { IconComponent, Tone } from '$lib/components/ui';

	/**
	 * The player sheet the Decisions model (Jev) reads when it weighs a check: skills with levels, abilities,
	 * active buffs and limits. Saved through the canonical protagonist write; an emptied list clears it.
	 */
	let { character }: { character: Character } = $props();
	const capabilities = $derived(readPlayerCapabilities(character.metadata?.playerCapabilities));
	type SkillDraft = { name: string; level: SkillLevel; note: string };
	let editing = $state(false);
	let saving = $state(false);
	let skillsDraft = $state<SkillDraft[]>([]);
	let abilitiesDraft = $state('');
	let buffsDraft = $state('');
	let limitsDraft = $state('');
	let error = $state<string | null>(null);

	const empty = $derived(!capabilities.skills.length && !capabilities.abilities.length && !capabilities.buffs.length && !capabilities.limits.length);
	const groups = $derived<Array<{ title: string; notes: string[]; icon: IconComponent; empty: string }>>([
		{ title: 'Abilities', notes: capabilities.abilities, icon: Sparkles, empty: 'No special abilities recorded.' },
		{ title: 'Active buffs', notes: capabilities.buffs, icon: Shield, empty: 'No active buffs.' },
		{ title: 'Limits', notes: capabilities.limits, icon: CircleAlert, empty: 'No limits recorded.' },
	]);

	function levelTone(level: SkillLevel): Tone {
		return level === 'legendary' || level === 'master' ? 'accent' : level === 'expert' ? 'success' : 'neutral';
	}

	function edit() {
		skillsDraft = capabilities.skills.map(skill => ({ name: skill.name, level: skill.level, note: skill.note }));
		abilitiesDraft = capabilities.abilities.join('\n');
		buffsDraft = capabilities.buffs.join('\n');
		limitsDraft = capabilities.limits.join('\n');
		error = null;
		editing = true;
	}

	function addSkill() {
		skillsDraft = [...skillsDraft, { name: '', level: 'trained', note: '' }];
	}

	function removeSkill(index: number) {
		skillsDraft = skillsDraft.filter((_, position) => position !== index);
	}

	async function save() {
		if (saving) return;
		const lines = (text: string) => [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
		const skills = skillsDraft.map(skill => ({ name: skill.name.trim(), level: skill.level, note: skill.note.trim() })).filter(skill => skill.name);
		const parsed = playerCapabilitiesSchema.safeParse({ skills, abilities: lines(abilitiesDraft), buffs: lines(buffsDraft), limits: lines(limitsDraft) });
		if (!parsed.success) {
			error = 'Use up to 16 skills (names of 60 characters or fewer, notes of 200) and up to 12 lines in each list, 300 characters per line.';
			return;
		}
		saving = true;
		error = null;
		try {
			await story.saveProtagonist({ name: character.name, playerCapabilities: parsed.data });
			editing = false;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not save the sheet.';
		} finally {
			saving = false;
		}
	}
</script>

<Section title="Skills and abilities" level={3} description="What the GM's judge weighs when you attempt something uncertain: your skills, what you can do that others cannot, what helps you now and what holds you back.">
	{#snippet actions()}
		{#if !editing}<Button variant="ghost" size="sm" icon={Pencil} aria-label="Edit skills and abilities" onclick={edit}>Edit</Button>{/if}
	{/snippet}
	{#if editing}
		<div class="sheet-form">
			<fieldset class="skills-edit" disabled={saving}>
				<legend class="ui-label">Skills</legend>
				{#each skillsDraft as skill, index (index)}
					<div class="skill-row">
						<input class="ui-input" aria-label={`Skill ${index + 1} name`} placeholder="Swordsmanship" maxlength="60" bind:value={skill.name} />
						<select class="ui-select" aria-label={`Skill ${index + 1} level`} bind:value={skill.level}>
							{#each SKILL_LEVELS as level}<option value={level.id} title={level.hint}>{level.label}</option>{/each}
						</select>
						<input class="ui-input skill-note" aria-label={`Skill ${index + 1} note`} placeholder="Why: undefeated in single combat" maxlength="200" bind:value={skill.note} />
						<IconButton size="sm" label={`Remove ${skill.name || `skill ${index + 1}`}`} icon={X} onclick={() => removeSkill(index)} />
					</div>
				{/each}
				<div><Button size="sm" variant="ghost" icon={Plus} onclick={addSkill} disabled={skillsDraft.length >= 16}>Add skill</Button></div>
				<p class="ui-hint">Levels run Novice, Trained, Expert, Master, Legendary. The narrator names a skill when it asks for a check, and the judge reads the level and your note.</p>
			</fieldset>
			<Field label="Abilities" hint="One per line: what your character can do that others cannot.">
				{#snippet children({ id })}<textarea {id} class="ui-textarea" bind:value={abilitiesDraft} disabled={saving} rows="4" placeholder="Fire does not burn him; dragonfire included"></textarea>{/snippet}
			</Field>
			<Field label="Active buffs" hint="One per line; remove them when they end.">
				{#snippet children({ id })}<textarea {id} class="ui-textarea" bind:value={buffsDraft} disabled={saving} rows="3" placeholder="Rested and armoured in dragon-scale mail"></textarea>{/snippet}
			</Field>
			<Field label="Limits" hint="One per line: what can still beat your character.">
				{#snippet children({ id })}<textarea {id} class="ui-textarea" bind:value={limitsDraft} disabled={saving} rows="3" placeholder="Numbers, exhaustion, poison and ambush can still kill him"></textarea>{/snippet}
			</Field>
			<div class="sheet-actions">
				<Button variant="primary" icon={Save} loading={saving} onclick={save}>Save sheet</Button>
				<Button variant="ghost" disabled={saving} onclick={() => { editing = false; error = null; }}>Cancel</Button>
			</div>
			{#if error}<p role="alert" class="ui-error">{error}</p>{/if}
		</div>
	{:else}
		<div class="sheet-groups">
			{#if empty}<p class="ui-hint">Nothing recorded yet. Without a sheet the judge has only your biography to go on.</p>{/if}
			{#if capabilities.skills.length}
				<ul class="skills">
					{#each capabilities.skills as skill, index (index)}
						<li>
							<span class="skill-name">{skill.name}</span>
							<Pill tone={levelTone(skill.level)}>{skillLevelLabel(skill.level)}</Pill>
							{#if skill.note}<span class="skill-note-text">{skill.note}</span>{/if}
						</li>
					{/each}
				</ul>
			{/if}
			{#each groups.filter(group => group.notes.length || !empty) as group (group.title)}
				<div class="sheet-group">
					<h4 class="sheet-title"><group.icon size={16} aria-hidden="true" />{group.title}<span class="sheet-count">{group.notes.length}</span></h4>
					{#if group.notes.length}
						<ul class="sheet-list">{#each group.notes as note}<li>{note}</li>{/each}</ul>
					{:else}
						<p class="ui-hint">{group.empty}</p>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
</Section>

<style>
	.sheet-form, .sheet-groups { display: grid; gap: var(--space-4); min-width: 0; }
	.skills-edit { display: grid; gap: var(--space-2); min-width: 0; margin: 0; padding: 0; border: 0; }
	.skill-row { display: grid; grid-template-columns: minmax(8rem, 1fr) 8.5rem minmax(8rem, 1.6fr) auto; align-items: center; gap: var(--space-2); }
	.skills { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
	.skills li { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px var(--space-2); padding: 8px 12px; border-radius: var(--r-md); background: var(--tint-1); }
	.skill-name { color: var(--text-primary); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); overflow-wrap: anywhere; }
	.skill-note-text { grid-column: 1 / -1; color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; }
	.sheet-group { display: grid; gap: var(--space-2); min-width: 0; }
	.sheet-title { display: flex; align-items: center; gap: var(--space-2); color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.sheet-title :global(svg) { color: var(--text-muted); }
	.sheet-count { margin-left: auto; color: var(--text-muted); font-size: var(--fs-12); font-weight: var(--weight-regular); }
	.sheet-list { display: grid; gap: var(--space-2); }
	.sheet-list li { padding-left: var(--space-3); box-shadow: inset 2px 0 0 var(--border-primary); color: var(--text-secondary); font-size: var(--fs-14); line-height: 1.55; overflow-wrap: anywhere; }
	.sheet-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
	@media (max-width: 639px) {
		.skill-row { grid-template-columns: 1fr 7.5rem auto; }
		.skill-note { grid-column: 1 / -1; grid-row: 2; }
	}
</style>
