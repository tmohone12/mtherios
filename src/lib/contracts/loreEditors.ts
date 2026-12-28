/** The raw scene author commands stay separate from the browser's focused edits. */
export const loreEditors = ['heritage', 'religion', 'relationships', 'personal'] as const;
export type LoreEditor = typeof loreEditors[number];

export function isLoreEditor(value: string | null | undefined): value is LoreEditor {
	return loreEditors.some(section => section === value);
}

export function isLoreEditorCommand(command: string) {
	return command === 'lore.entries.get' || command === 'lore.entries.create'
		|| loreEditors.some(section => command.startsWith('lore.' + section + '.'));
}
