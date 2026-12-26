import type { Entry } from '$lib/types';

/**
 * Produce Obsidian-style [[Entry Name]] markdown for export. Used by the
 * Phase 4 wiki export so the resulting vault opens cleanly.
 */
export function toObsidianLinks(text: string, entries: Entry[], excludeId?: string): string {
	if (!text || entries.length === 0) return text;
	const needles: { needle: string; targetName: string }[] = [];
	for (const e of entries) {
		if (e.id === excludeId) continue;
		const name = e.name?.trim();
		if (!name) continue;
		needles.push({ needle: name, targetName: name });
		if (e.aliases) {
			for (const alias of e.aliases) {
				const a = alias?.trim();
				if (a) needles.push({ needle: a, targetName: name });
			}
		}
	}
	if (needles.length === 0) return text;
	needles.sort((a, b) => b.needle.length - a.needle.length);

	const linkRe = /\[[^\]]*\]\([^)]*\)/g;
	const segments: { text: string; isLink: boolean }[] = [];
	let lastIdx = 0;
	let m: RegExpExecArray | null;
	while ((m = linkRe.exec(text)) !== null) {
		if (m.index > lastIdx) segments.push({ text: text.slice(lastIdx, m.index), isLink: false });
		segments.push({ text: m[0], isLink: true });
		lastIdx = m.index + m[0].length;
	}
	if (lastIdx < text.length) segments.push({ text: text.slice(lastIdx), isLink: false });

	for (let i = 0; i < segments.length; i++) {
		if (segments[i].isLink) continue;
		let seg = segments[i].text;
		for (const { needle, targetName } of needles) {
			const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const re = new RegExp(`(?<![\\w])(${escaped})(?![\\w])`, 'gi');
			seg = seg.replace(re, (matched) =>
				matched.toLowerCase() === targetName.toLowerCase()
					? `[[${targetName}]]`
					: `[[${targetName}|${matched}]]`,
			);
		}
		segments[i].text = seg;
	}
	return segments.map((s) => s.text).join('');
}
