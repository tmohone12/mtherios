/**
 * Pure viewport math for the map canvas (atlas and local maps).
 *
 * The canvas is drawn with `transform: translate(panX, panY) scale(zoom)` and `transform-origin: center`, so a
 * canvas-local point `q` (measured from the canvas's untransformed layout centre, in unscaled pixels) lands on
 * screen at `centre + pan + zoom * q`. Every function here works in offsets from that layout centre; callers
 * convert client coordinates with `offsetFromRectCentre`. Nothing here touches the DOM or the story, so the map
 * sends no model requests and adds nothing to any prompt.
 */

export type ViewState = { zoom: number; panX: number; panY: number };
export type Point = { x: number; y: number };
export type Tap = Point & { time: number };

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 12;
/** One zoom-button press or keyboard step. Seven presses go from 1x to 12x. */
export const ZOOM_STEP = 1.5;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 24;

export function clampZoom(zoom: number): number {
	if (!Number.isFinite(zoom)) return 1;
	return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** The next zoom for a button or key press, in or out. Multiplicative so steps feel the same at any depth. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
	return clampZoom(direction > 0 ? zoom * ZOOM_STEP : zoom / ZOOM_STEP);
}

/** Zoom factor for one wheel event. Mouse wheels send ~100px notches; trackpad pinches send small deltas. */
export function wheelZoomFactor(deltaY: number): number {
	const factor = Math.exp(-deltaY * 0.0025);
	return Math.min(2, Math.max(0.5, factor));
}

/** Zoom to `nextZoom` while keeping the map point under `anchor` (offset from the layout centre) where it is. */
export function zoomAtPoint(view: ViewState, nextZoom: number, anchor: Point): ViewState {
	const zoom = clampZoom(nextZoom);
	const ratio = zoom / view.zoom;
	return {
		zoom,
		panX: anchor.x - ratio * (anchor.x - view.panX),
		panY: anchor.y - ratio * (anchor.y - view.panY),
	};
}

const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * The view during a two-finger pinch: zoom follows the finger spread and the map point that was between the
 * fingers when the pinch began stays between them. `start` is the view when the second finger went down.
 */
export function pinchView(start: ViewState, from: [Point, Point], to: [Point, Point]): ViewState {
	const startDistance = distance(from[0], from[1]);
	const zoom = startDistance > 0 ? clampZoom(start.zoom * (distance(to[0], to[1]) / startDistance)) : start.zoom;
	const m0 = midpoint(from[0], from[1]);
	const m1 = midpoint(to[0], to[1]);
	const localX = (m0.x - start.panX) / start.zoom;
	const localY = (m0.y - start.panY) / start.zoom;
	return { zoom, panX: m1.x - zoom * localX, panY: m1.y - zoom * localY };
}

/** The view that puts a unit-square map point (0..1 on each axis) at the middle of the canvas. */
export function centreOnUnitPoint(point: Point, size: { width: number; height: number }, zoom: number): ViewState {
	const z = clampZoom(zoom);
	return { zoom: z, panX: (0.5 - point.x) * size.width * z, panY: (0.5 - point.y) * size.height * z };
}

/** A client point as an offset from the centre of a rect (the viewport, which centres the canvas). */
export function offsetFromRectCentre(client: Point, rect: { left: number; top: number; width: number; height: number }): Point {
	return { x: client.x - (rect.left + rect.width / 2), y: client.y - (rect.top + rect.height / 2) };
}

export function isDoubleTap(previous: Tap | null, current: Tap): boolean {
	if (!previous) return false;
	return current.time - previous.time <= DOUBLE_TAP_MS && distance(previous, current) <= DOUBLE_TAP_SLOP_PX;
}

/**
 * The player's place and the places that contain it, nearest first, by `parentId`. Stops at a loop, a parent
 * that is not a known place, or eight levels, since `parentId` is editable canon.
 */
export function placeChain(places: ReadonlyArray<{ id: string; parentId?: string | null }>, startId: string | null | undefined, maxDepth = 8): string[] {
	if (!startId) return [];
	const byId = new Map(places.map(place => [place.id, place]));
	const chain: string[] = [];
	let id: string | null | undefined = startId;
	while (id && !chain.includes(id) && chain.length < maxDepth) {
		chain.push(id);
		id = byId.get(id)?.parentId;
		if (id && !byId.has(id)) break;
	}
	return chain;
}

/**
 * Where to show the player on a local map: their own token first, else the pin of the nearest place in their
 * chain (their place, then the places containing it). Pass only the pins and tokens the viewer may see.
 * `locationId` is the place whose pin was used, or null for the token.
 */
export function playerMapPoint(
	map: { pins: ReadonlyArray<{ locationId?: string | null; point: Point }>; tokens: ReadonlyArray<{ entityId?: string | null; point: Point }> },
	player: { locationIds: readonly string[]; characterId: string | null },
): { point: Point; locationId: string | null } | null {
	const token = player.characterId ? map.tokens.find(item => item.entityId === player.characterId) : undefined;
	if (token) return { point: { x: token.point.x, y: token.point.y }, locationId: null };
	for (const locationId of player.locationIds) {
		const pin = map.pins.find(item => item.locationId === locationId);
		if (pin) return { point: { x: pin.point.x, y: pin.point.y }, locationId };
	}
	return null;
}

/** The caption after Centre on me lands on a containing place: "You: {room} — shown at {place}". */
export function centreCaption(room: string | null | undefined, shownAt: string | null | undefined): string | null {
	if (!room || !shownAt || room === shownAt) return null;
	return `You: ${room} — shown at ${shownAt}`;
}

/** Whether two views are the same, within rounding. */
export function sameView(a: ViewState | null, b: ViewState): boolean {
	if (!a) return false;
	return Math.abs(a.zoom - b.zoom) < 1e-6 && Math.abs(a.panX - b.panX) < 0.5 && Math.abs(a.panY - b.panY) < 0.5;
}
