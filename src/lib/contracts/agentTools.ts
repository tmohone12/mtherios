import { z } from 'zod';

export const agentRoleSchema = z.enum(['gm', 'assistant', 'research']);
export type AgentRole = z.infer<typeof agentRoleSchema>;
export const gmContextModeSchema = z.enum(['pinned', 'partial', 'searchable']);
export const agentToolSchema = z.enum(['read', 'search', 'list', 'write', 'update', 'saveType', 'folder', 'bash', 'map', 'askUserQuestion', 'askPlayerToRoll', 'gmRollDice', 'askJev', 'research', 'recall', 'generateImage', 'generateFileImage', 'revert', 'clearLayout', 'storyContent']);
export type AgentTool = z.infer<typeof agentToolSchema>;

export const agentSettingLabels = {
	// gmPiRuntime is retired (every new GM turn uses Pi); the key stays readable for saved documents.
	// gmAdaptiveResearch is retired (no separate adaptive research planner); the key stays readable for saved documents and ignored.
	// assistantSubagents is retired with batch authoring; the key stays readable and clearable for saved documents and ignored.
	gmPiRuntime: 'Recoverable GM runtime for new turns (retired; always on)', assistantPiRuntime: 'Recoverable Assistant runtime for new messages',
	gmLed: 'GM-led turns: the GameMaster looks things up, rolls and records changes itself',
	gmInvestigation: 'GM investigation before narration', gmResearch: 'GM Research', gmAdaptiveResearch: 'Adaptive GM research for CLI and script turns (retired)', gmNames: 'GM Names', gmPlayerRolls: 'Player roll requests', gmQuestions: 'GM questions',
	gmImages: 'GM chat images', assistantQuestions: 'Assistant questions', assistantSubagents: 'Assistant batch helpers (retired)', assistantImages: 'Assistant chat images', automaticCovers: 'Automatic project covers',
} as const;
export type AgentSettingKey = keyof typeof agentSettingLabels;
export const shippedAgentSettings: Record<AgentSettingKey, boolean> = {
	gmPiRuntime: true, assistantPiRuntime: true,
	// GM-led turns (turn/gmLed.ts): one model runs the turn with lookup tools, dice and its own update block.
	// A project or game override of false returns that story to the helper-model pipeline.
	gmLed: true,
	// Off by default: investigation rounds re-send the whole turn prompt per tool call (2026-11-02, token cost).
	gmInvestigation: false, gmResearch: true, gmAdaptiveResearch: false, gmNames: true, gmPlayerRolls: true, gmQuestions: false,
	gmImages: false, assistantQuestions: true, assistantSubagents: true, assistantImages: false, automaticCovers: false,
};
export const agentOverridesSchema = z.object({
	gmPiRuntime: z.boolean().optional(), assistantPiRuntime: z.boolean().optional(),
	gmLed: z.boolean().optional(), gmInvestigation: z.boolean().optional(), gmResearch: z.boolean().optional(), gmAdaptiveResearch: z.boolean().optional(), gmNames: z.boolean().optional(), gmPlayerRolls: z.boolean().optional(), gmQuestions: z.boolean().optional(),
	gmImages: z.boolean().optional(), assistantQuestions: z.boolean().optional(), assistantSubagents: z.boolean().optional(), assistantImages: z.boolean().optional(), automaticCovers: z.boolean().optional(),
}).strict();
export const agentSettingsPatchSchema = z.object({
	gmPiRuntime: z.boolean().nullable().optional(), assistantPiRuntime: z.boolean().nullable().optional(),
	gmLed: z.boolean().nullable().optional(), gmInvestigation: z.boolean().nullable().optional(), gmResearch: z.boolean().nullable().optional(), gmAdaptiveResearch: z.boolean().nullable().optional(), gmNames: z.boolean().nullable().optional(), gmPlayerRolls: z.boolean().nullable().optional(), gmQuestions: z.boolean().nullable().optional(),
	gmImages: z.boolean().nullable().optional(), assistantQuestions: z.boolean().nullable().optional(), assistantSubagents: z.boolean().nullable().optional(), assistantImages: z.boolean().nullable().optional(), automaticCovers: z.boolean().nullable().optional(),
}).strict();
export const agentSettingsDocumentSchema = z.object({ schemaVersion: z.literal(1), revision: z.number().int().nonnegative(), overrides: agentOverridesSchema }).strict();
export const agentSettingsReadSchema = z.object({ projectId: z.string().min(1), gameId: z.string().min(1).optional() }).strict();
export const agentSettingsSaveSchema = agentSettingsReadSchema.extend({ expectedRevision: z.number().int().nonnegative(), changes: agentSettingsPatchSchema }).strict();
export const projectJobActionSchema = z.object({ projectId: z.string().min(1), jobId: z.string().min(1), expectedUpdatedAt: z.string().min(1).optional() }).strict();
export type AgentSettingsDocument = z.infer<typeof agentSettingsDocumentSchema>;

export function resolveAgentSettings(project: AgentSettingsDocument, game?: AgentSettingsDocument, disabled: AgentSettingKey[] = []) {
	const effective = { ...shippedAgentSettings, ...project.overrides, ...game?.overrides };
	// Covers are always a project-wide spending choice, independent of either chat switch.
	effective.automaticCovers = project.overrides.automaticCovers ?? shippedAgentSettings.automaticCovers;
	const sources = {} as Record<AgentSettingKey, 'engine' | 'game' | 'project' | 'default' | 'legacy'>;
	for (const key of Object.keys(shippedAgentSettings) as AgentSettingKey[]) {
		sources[key] = key !== 'automaticCovers' && game?.overrides[key] !== undefined ? 'game' : project.overrides[key] !== undefined ? 'project' : 'default';
		if (disabled.includes(key)) { effective[key] = false; sources[key] = 'engine'; }
	}
	return { effective, sources };
}
