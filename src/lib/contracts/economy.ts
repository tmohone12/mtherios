/** Per-request ceilings. Saved custom settings survive turning Economy back off. */
export const ECONOMY = {
	recentTurns: 6,
	legacyDialogueTokens: 4_000,
	memoryTokens: 680,
	sceneTokens: 8_000,
} as const;

interface ContextLimits {
	economyMode?: boolean;
	memoryTokenBudget?: number;
	contextBudget?: number;
	recentDialogueTokens?: number;
	recentDialogueTurns?: number;
}

export function applyEconomyLimits<T extends ContextLimits>(context: T) {
	if (!context.economyMode) return context;
	const tokenMode = context.recentDialogueTurns === undefined && context.recentDialogueTokens !== undefined;
	return {
		...context,
		memoryTokenBudget: Math.min(context.memoryTokenBudget ?? ECONOMY.memoryTokens, ECONOMY.memoryTokens),
		contextBudget: Math.min(context.contextBudget || ECONOMY.sceneTokens, ECONOMY.sceneTokens),
		...(tokenMode
			? { recentDialogueTokens: Math.min(context.recentDialogueTokens!, ECONOMY.legacyDialogueTokens) }
			: { recentDialogueTurns: Math.min(context.recentDialogueTurns ?? ECONOMY.recentTurns, ECONOMY.recentTurns) }),
	};
}
