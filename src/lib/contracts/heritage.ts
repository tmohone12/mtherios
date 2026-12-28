export const HERITAGE_STALE = 'The story changed. Reload Races & cultures before saving.';

/** Lore exposes editable public, undated references only. The server retains
 * private or time-scoped mappings, original sources and all other profile data. */
export type HeritageKind = 'ancestry' | 'bloodline' | 'culture';
export type HeritageCue = { id: string; topics: string[]; text: string; originId?: string };
export type HeritageDefinition = {
	id: string;
	kind: HeritageKind;
	label: string;
	extends?: string;
	cues: HeritageCue[];
	inUse: boolean;
};
export type HeritageCharacter = {
	id: string;
	name: string;
	role?: string;
	isPlayer?: boolean;
	ancestry: string | null;
	bloodline: string | null;
	cultures: Array<{ ref: string; role: 'upbringing' | 'household' | 'adopted' | null }>;
	locked: HeritageKind[];
};
export type HeritageView = {
	enabled: boolean;
	revision: number;
	characters: HeritageCharacter[];
	definitions: HeritageDefinition[];
	presets: Array<{ id: string; label: string; ancestry: string; bloodline: string }>;
};
export type HeritagePreview = {
	definitions: HeritageDefinition[];
	presets: HeritageView['presets'];
	excludedExamples: number;
	otherDefinitions: number;
	otherLabels?: Array<{ kind: string; label: string }>;
};
export type HeritageImportSource = { xml: string } | { sample: true };
export type HeritageChange =
	| { action: 'character'; entityId: string; ancestry: string | null; bloodline: string | null; cultures: HeritageCharacter['cultures'] }
	| { action: 'definition'; id?: string; kind: HeritageKind; label: string; extends?: string; cues: HeritageCue[] }
	| { action: 'remove'; id: string }
	| ({ action: 'import' } & HeritageImportSource);
