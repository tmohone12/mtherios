import { z } from 'zod';

/**
 * The player character's sheet as the Decisions model (Jev) weighs it: skills with a level, special abilities,
 * active buffs and limits. Checks are judged from this record, not from D&D ability scores; a level also gives
 * the d20 fallback its modifier when no Decisions model answers. Omitted lists keep their saved values; [] clears.
 */

const notes = z.array(z.string().trim().min(1).max(300)).max(12);

export const SKILL_LEVELS = [
	{ id: 'novice', label: 'Novice', modifier: 0, hint: 'Some practice; fails under real pressure.' },
	{ id: 'trained', label: 'Trained', modifier: 2, hint: 'Reliable at ordinary tasks.' },
	{ id: 'expert', label: 'Expert', modifier: 5, hint: 'Better than nearly anyone met on the road.' },
	{ id: 'master', label: 'Master', modifier: 8, hint: 'Among the best in a kingdom.' },
	{ id: 'legendary', label: 'Legendary', modifier: 11, hint: 'Songs are sung about it.' },
] as const;
export type SkillLevel = (typeof SKILL_LEVELS)[number]['id'];
export const skillLevelSchema = z.enum(SKILL_LEVELS.map((level) => level.id) as [SkillLevel, ...SkillLevel[]]);

export const playerSkillSchema = z.object({
	name: z.string().trim().min(1).max(60),
	level: skillLevelSchema,
	note: z.string().trim().max(200).optional().default(''),
}).strict();
export type PlayerSkill = z.infer<typeof playerSkillSchema>;

export const playerCapabilitiesSchema = z.object({
	skills: z.array(playerSkillSchema).max(16).default([]),
	abilities: notes.default([]),
	buffs: notes.default([]),
	limits: notes.default([]),
}).strict();

export const playerCapabilitiesUpdateSchema = z.object({
	skills: z.array(playerSkillSchema).max(16).optional(),
	abilities: notes.optional(),
	buffs: notes.optional(),
	limits: notes.optional(),
}).strict().refine(value => Object.values(value).some(list => list !== undefined), 'Supply skills, abilities, buffs or limits; an empty list clears that field.');

export type PlayerCapabilities = z.infer<typeof playerCapabilitiesSchema>;
/** What a save accepts: lists left out default to empty. */
export type PlayerCapabilitiesInput = z.input<typeof playerCapabilitiesSchema>;

export function readPlayerCapabilities(value: unknown): PlayerCapabilities {
	const result = playerCapabilitiesSchema.safeParse(value ?? {});
	return result.success ? result.data : { skills: [], abilities: [], buffs: [], limits: [] };
}

export function skillLevelLabel(level: SkillLevel): string {
	return SKILL_LEVELS.find((entry) => entry.id === level)?.label ?? level;
}

/** "Swordsmanship (Legendary): undefeated in single combat" */
export function formatSkill(skill: PlayerSkill): string {
	return `${skill.name} (${skillLevelLabel(skill.level)})${skill.note ? `: ${skill.note}` : ''}`;
}

/** Labelled lines for the narrator and for Jev's actor record; empty sections are left out. */
export function playerCapabilityLines(capabilities: PlayerCapabilities): string[] {
	const lines: string[] = [];
	if (capabilities.skills.length) lines.push(`[Skills]:\n${capabilities.skills.map((skill) => `- ${formatSkill(skill)}`).join('\n')}`);
	if (capabilities.abilities.length) lines.push(`[Abilities]:\n${capabilities.abilities.map((note) => `- ${note}`).join('\n')}`);
	if (capabilities.buffs.length) lines.push(`[Active buffs]:\n${capabilities.buffs.map((note) => `- ${note}`).join('\n')}`);
	if (capabilities.limits.length) lines.push(`[Limits]:\n${capabilities.limits.map((note) => `- ${note}`).join('\n')}`);
	return lines;
}

/**
 * The skill a check names, matched by name ("Swordsmanship" matches "Swordsmanship", "sword" matches
 * "Swordsmanship"); null when none matches. Used for the d20 fallback modifier.
 */
export function skillForCheck(capabilities: PlayerCapabilities, ability: string): PlayerSkill | null {
	const wanted = ability.trim().toLowerCase();
	if (!wanted) return null;
	return capabilities.skills.find((skill) => skill.name.toLowerCase() === wanted)
		?? capabilities.skills.find((skill) => skill.name.toLowerCase().includes(wanted) || wanted.includes(skill.name.toLowerCase()))
		?? null;
}

export function skillModifier(skill: PlayerSkill): number {
	return SKILL_LEVELS.find((entry) => entry.id === skill.level)?.modifier ?? 0;
}
