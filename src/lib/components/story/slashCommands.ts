/**
 * The composer's slash commands: one registry for parsing, autocomplete and help text.
 *
 * `/roll` runs in the browser and never calls a model. `/continue` and `/improvise` start an ordinary turn in
 * Story-direction mode (no action check, scene floor or actor decision, so no Decisions calls) whose text is a
 * fixed sentence plus anything the player adds. That text is only the turn's final user message: the cached
 * prompt prefix is untouched, and because it starts with the command, later turns drop it from history.
 *
 * Other slash text the narrator already understands (`/pov …`) passes through untouched.
 */
import { parseDice, type DiceNotation } from '$lib/utils/dice';

export type SlashCommandName = 'roll' | 'continue' | 'improvise';

export type SlashCommand = {
	name: SlashCommandName;
	/** How to type it, shown in autocomplete. */
	usage: string;
	/** One line for the autocomplete list. */
	summary: string;
	/** `local` runs in the browser with no model call; `turn` sends a turn. */
	runs: 'local' | 'turn';
};

export const SLASH_COMMANDS: readonly SlashCommand[] = [
	{ name: 'roll', usage: '/roll 2d6+1 [what for]', summary: 'Roll dice here. No reply from the GM.', runs: 'local' },
	{ name: 'continue', usage: '/continue [focus]', summary: 'The GM carries the scene on without a move from you.', runs: 'turn' },
	{ name: 'improvise', usage: '/improvise [idea]', summary: 'The GM introduces a fresh beat or complication.', runs: 'turn' },
];

/** Fixed wording, so the same command always sends the same bytes. */
const TURN_TEXT: Record<'continue' | 'improvise', { base: string; extra: string }> = {
	continue: {
		base: '/continue — Carry the scene on from where it stopped without forcing a twist. My character takes no new action; stop where I would next act.',
		extra: 'Direction:',
	},
	improvise: {
		base: '/improvise — Introduce one fresh, grounded beat — an arrival, detail, or complication — that fits this scene and its people, then stop where I would next act.',
		extra: 'Idea:',
	},
};

export type ParsedSlashCommand =
	| { ok: true; name: 'roll'; notation: string; label?: string }
	| { ok: true; name: 'continue' | 'improvise'; actionType: 'story'; turnText: string }
	| { ok: false; name: SlashCommandName | null; error: string };

const COMMAND_PATTERN = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i;

function editDistance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i += 1) {
		let previous = row[0];
		row[0] = i;
		for (let j = 1; j <= b.length; j += 1) {
			const current = row[j];
			row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
			previous = current;
		}
	}
	return row[b.length];
}

function rollNotation(args: string): DiceNotation | null {
	try {
		return parseDice(args);
	} catch {
		return null;
	}
}

/**
 * What the composer should do with this input. Null means "not one of ours: send it as written" (ordinary
 * moves, `/pov`, and any other slash text that is not a near-miss of a registered command).
 */
export function parseSlashCommand(input: string): ParsedSlashCommand | null {
	const match = input.trim().match(COMMAND_PATTERN);
	if (!match) return null;
	const typed = match[1].toLowerCase();
	const args = (match[2] ?? '').replace(/\s+/g, ' ').trim();
	const command = SLASH_COMMANDS.find(item => item.name === typed);
	if (!command) {
		const near = SLASH_COMMANDS.find(item => editDistance(typed, item.name) <= 2);
		return near ? { ok: false, name: null, error: `There is no /${typed} command. Did you mean /${near.name}?` } : null;
	}
	if (command.name === 'roll') {
		if (!args) return { ok: false, name: 'roll', error: 'Add the dice to roll, such as /roll 2d6+1.' };
		// Dice first, then an optional advantage word, then an optional label ("/roll 2d6+1 persuade").
		const words = args.split(' ');
		const diceWords = /^(?:advantage|adv|disadvantage|dis)$/i.test(words[1] ?? '') ? 2 : 1;
		const notation = words.slice(0, diceWords).join(' ');
		const label = words.slice(diceWords).join(' ');
		if (!rollNotation(notation)) return { ok: false, name: 'roll', error: `“${words[0]}” is not dice notation. Try /roll 2d6+1 or /roll d20.` };
		return label ? { ok: true, name: 'roll', notation, label } : { ok: true, name: 'roll', notation };
	}
	const text = TURN_TEXT[command.name];
	return { ok: true, name: command.name, actionType: 'story', turnText: args ? `${text.base} ${text.extra} ${args}` : text.base };
}

/** Commands to offer while the player is typing the first word after a slash. */
export function slashSuggestions(input: string): SlashCommand[] {
	const match = input.match(/^\/([a-z-]*)$/i);
	if (!match) return [];
	const typed = match[1].toLowerCase();
	return SLASH_COMMANDS.filter(command => command.name.startsWith(typed));
}

/** The text a /continue or /improvise turn sends, or null for anything else. */
export function slashTurnText(input: string): string | null {
	const parsed = parseSlashCommand(input);
	return parsed?.ok && parsed.name !== 'roll' ? parsed.turnText : null;
}
