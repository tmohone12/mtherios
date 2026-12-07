import type { LocationMapBody } from '$lib/contracts/locationMap';
import { atlasPositionFor, type AtlasPreset } from './atlasPresets';

/** Persisted map object defaults (LocationMapBody requires 6-digit hex strings). */
export const MAP_DEFAULTS = {
	pinColor: '#c6a66c',
	tokenColor: '#85b18f',
	regionFill: '#c6a66c',
	regionStroke: '#85642a',
} as const;

export type MapObject =
	| LocationMapBody['regions'][number]
	| LocationMapBody['pins'][number]
	| LocationMapBody['tokens'][number];

export type MapMode = 'explore' | 'edit';
export type MapTool = 'select' | 'pin' | 'token' | 'region';

export function visibleLayerIds(map: LocationMapBody): Set<string> {
	return new Set(map.layers.filter((layer) => layer.visible).map((layer) => layer.id));
}

export function isObjectVisible(
	object: Pick<MapObject, 'layerId' | 'visibility'>,
	layers: Set<string>,
	mode: MapMode,
): boolean {
	if (!layers.has(object.layerId)) return false;
	if (mode === 'explore' && object.visibility !== 'public') return false;
	return true;
}

export function regionCentroid(points: Array<{ x: number; y: number }>): { x: number; y: number } {
	if (!points.length) return { x: 0.5, y: 0.5 };
	let sx = 0;
	let sy = 0;
	for (const pt of points) {
		sx += pt.x;
		sy += pt.y;
	}
	return { x: sx / points.length, y: sy / points.length };
}

/** Place atlas matches at verified preset coordinates; use a schematic layout only without a preset. */
export function seedLocationPins(
	locations: Array<{ id: string; name: string; metadata?: Record<string, unknown> | null }>,
	currentLocationId: string,
	layerId: string,
	startOrder: number,
	preset?: AtlasPreset,
): LocationMapBody['pins'] {
	const others = locations.filter(loc => loc.id !== currentLocationId)
		.map(loc => ({ loc, point: preset ? atlasPositionFor(preset, loc) : null }))
		.filter(entry => !preset || entry.point).slice(0, 24);
	return others.map(({ loc, point }, index) => {
		const angle = index * 2.399963229728653; // golden angle in radians
		const radius = 0.14 + 0.28 * Math.sqrt((index + 1) / Math.max(1, others.length));
		const x = Math.max(0.08, Math.min(0.92, 0.5 + Math.cos(angle) * radius));
		const y = Math.max(0.08, Math.min(0.92, 0.5 + Math.sin(angle) * radius));
		return {
			id: crypto.randomUUID(),
			kind: 'pin' as const,
			label: loc.name.slice(0, 160),
			layerId,
			order: startOrder + index,
			visibility: 'public' as const,
			point: { x: Number((point?.x ?? x).toFixed(4)), y: Number((point?.y ?? y).toFixed(4)) },
			color: MAP_DEFAULTS.pinColor,
			locationId: loc.id,
		};
	});
}

export function clampUnit(value: number): number {
	return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5));
}
