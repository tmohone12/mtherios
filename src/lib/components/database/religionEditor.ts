import type { ReligionAffiliation, ReligionView } from '$lib/contracts/religion';

/** Keep a copy of the last selected religion when switching to Unknown in the
 * draft. The saved record must omit it and its practice altogether. */
export function religionRecords(rows: ReligionAffiliation[]): ReligionAffiliation[] {
	return rows.map(({ref, role, visibility, status, observance, from, until}) => ({
		visibility,
		...(role && {role}),
		...(status && {status}),
		...(status !== 'unknown' && ref && {ref}),
		...(status !== 'unknown' && observance?.trim() && {observance:observance.trim()}),
		...(from != null && {from}),
		...(until != null && {until}),
	}));
}

export function emptyAffiliation(ref?: string): ReligionAffiliation {
	return {ref, visibility:'holder_only', role:'private'};
}

export function positionLabel(row: ReligionAffiliation, now: number) {
	const {from, until} = row;
	if (from == null && until == null) return 'All positions';
	const state = now < (from ?? 0) ? 'Future' : now >= (until ?? Infinity) ? 'Past' : 'Current';
	const range = until == null ? 'from ' + from : from == null ? 'before ' + until : from + ' to ' + (until - 1);
	return state + ' · ' + range;
}

export function sameReligionLibrary(first: ReligionView, second: ReligionView) {
	return first.enabled === second.enabled && JSON.stringify(first.definitions) === JSON.stringify(second.definitions)
		&& JSON.stringify(first.characters) === JSON.stringify(second.characters)
		&& JSON.stringify(first.character) === JSON.stringify(second.character);
}
