import { z } from 'zod';

export const locationKindSchema = z.enum(['region', 'city', 'district', 'site', 'building', 'room', 'wilderness', 'other']);
export const locationLoreSchema = z.object({
	version: z.literal(1),
	category: z.enum(['identity', 'geography', 'governance', 'law', 'access', 'custom', 'economy', 'religion', 'history']),
	scope: z.enum(['self', 'descendants']),
	origin: z.enum(['foundation', 'campaign']),
	salience: z.enum(['core', 'situational']),
	exceptionToFactIds: z.array(z.string().trim().min(1)).max(20).default([]),
}).strict();
export type LocationLore = z.infer<typeof locationLoreSchema>;

/** The same limit as a character portrait upload. */
export const LOCATION_PICTURE_MAX_BYTES = 3_000_000;
/** The types the game's image storage keeps (imageAssets.ts). */
export const LOCATION_PICTURE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type LocationPictureMediaType = typeof LOCATION_PICTURE_MEDIA_TYPES[number];
export type LocationPictureInput =
	| { kind: 'url'; url: string }
	| { kind: 'upload'; mediaType: LocationPictureMediaType; bytesBase64: string }
	| { kind: 'invalid'; message: string };

/**
 * Reads what a location save was given as its picture: an https image address, or an uploaded file as a
 * data: URL. Sizes come from the base64 length, so a multi-megabyte upload is never scanned by a pattern.
 * A new link must be https: the app is served over HTTPS, where a browser blocks an http:// picture as mixed
 * content. A link stored before this rule is still shown (`locationPictureUrl`).
 */
export function readLocationPictureInput(raw: string): LocationPictureInput {
	if (raw.startsWith('data:')) {
		const comma = raw.indexOf(',');
		const header = comma === -1 ? '' : raw.slice(5, comma);
		const mediaType = LOCATION_PICTURE_MEDIA_TYPES.find(type => header === `${type};base64`);
		if (!mediaType) return { kind: 'invalid', message: 'Choose a PNG, JPEG or WebP image.' };
		const bytesBase64 = raw.slice(comma + 1);
		const padding = bytesBase64.endsWith('==') ? 2 : bytesBase64.endsWith('=') ? 1 : 0;
		const byteLength = Math.floor(bytesBase64.length * 3 / 4) - padding;
		if (byteLength < 1) return { kind: 'invalid', message: 'That picture file is empty.' };
		if (byteLength > LOCATION_PICTURE_MAX_BYTES) return { kind: 'invalid', message: 'Picture files must be 3 MB or smaller.' };
		return { kind: 'upload', mediaType, bytesBase64 };
	}
	const url = raw.length <= 2100 ? raw.trim() : raw;
	if (/^http:\/\//i.test(url)) return { kind: 'invalid', message: 'Enter an image address that starts with https://. An http:// picture would be blocked, because this app is opened over a secure connection.' };
	if (!url || url.length > 2000 || !/^https:\/\/[^\s]+$/i.test(url)) return { kind: 'invalid', message: 'Enter an image address that starts with https://.' };
	return { kind: 'url', url };
}

export const locationPictureSchema = z.string().superRefine((value, context) => {
	const picture = readLocationPictureInput(value);
	if (picture.kind === 'invalid') context.addIssue({ code: 'custom', message: picture.message });
});

/**
 * The address of a location's picture, or null when it has none. Pass any location record that carries
 * `state` (a canonical entity row, a projected row, the `location` of `world.location.get`). The value is
 * always an address the browser can load (a game image asset or an http(s) link), never image bytes.
 */
export function locationPictureUrl(location: { state?: unknown } | null | undefined): string | null {
	const state = location?.state;
	const picture = state && typeof state === 'object' && !Array.isArray(state) ? (state as Record<string, unknown>).picture : null;
	return typeof picture === 'string' && (/^https?:\/\//i.test(picture) || picture.startsWith('/api/assets/')) ? picture : null;
}

export const locationWorkspaceArgsSchema = z.object({
	locationId: z.string().min(1),
	atTurn: z.number().int().nonnegative().optional(),
	cursor: z.string().optional(),
}).strict();
export const locationSaveArgsSchema = z.object({
	locationId: z.string().min(1),
	expectedVersion: z.number().int().nonnegative(),
	parentLocationId: z.string().min(1).nullable().optional(),
	locationKind: locationKindSchema.nullable().optional(),
	/** Left out keeps the current picture; null clears it; a string is an https address or an uploaded data: URL. */
	picture: locationPictureSchema.nullable().optional(),
	lore: z.object({
		id: z.string().min(1).optional(),
		title: z.string().trim().min(1).max(240),
		statement: z.string().trim().min(1).max(12000),
		locationLore: locationLoreSchema,
		validFromTurn: z.number().int().nonnegative().optional(),
		validToTurn: z.number().int().nonnegative().nullable().optional(),
	}).strict().optional(),
	reason: z.string().trim().min(1).max(2000).default('Manual location lore edit.'),
}).strict().refine(value => value.parentLocationId !== undefined || value.locationKind !== undefined || value.lore !== undefined || value.picture !== undefined, 'Supply a location or lore change.');

export interface LocationContextPlace {
	id: string;
	name: string;
	kind: z.infer<typeof locationKindSchema> | null;
	description: string | null;
	state: Record<string, unknown>;
	sourceEntryIds: string[];
}

export interface LocationContextFact {
	id: string;
	ownerId: string;
	title: string;
	statement: string;
	lore: LocationLore;
	inherited: boolean;
	sourceEntryIds: string[];
	sourceEventIds: string[];
	sourcePatchIds: string[];
}

export interface LocationLoreContext {
	locationId: string | null;
	atTurn: number;
	/** Root to leaf. A private or malformed edge ends traversal without disclosing the other endpoint. */
	chain: LocationContextPlace[];
	facts: LocationContextFact[];
	relationshipIds: string[];
	supersededFactIds: string[];
	exceptedFactIds: string[];
	warnings: string[];
	incomplete: boolean;
}
