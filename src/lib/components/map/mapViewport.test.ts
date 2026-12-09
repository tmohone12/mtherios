import { describe, expect, it } from 'vitest';
import {
	MAX_ZOOM,
	MIN_ZOOM,
	centreCaption,
	centreOnUnitPoint,
	clampZoom,
	isDoubleTap,
	offsetFromRectCentre,
	pinchView,
	sameView,
	placeChain,
	playerMapPoint,
	stepZoom,
	wheelZoomFactor,
	zoomAtPoint,
	type ViewState,
} from './mapViewport';

/** Where a canvas-local point (offset from the layout centre, unscaled) lands on screen for a view. */
const project = (view: ViewState, local: { x: number; y: number }) => ({ x: view.panX + view.zoom * local.x, y: view.panY + view.zoom * local.y });
/** Which canvas-local point sits under a screen offset (from the layout centre). */
const unproject = (view: ViewState, screen: { x: number; y: number }) => ({ x: (screen.x - view.panX) / view.zoom, y: (screen.y - view.panY) / view.zoom });

describe('map viewport zoom limits', () => {
	it('allows deep zoom (12x) and a little zoom-out, clamping outside that', () => {
		expect(MAX_ZOOM).toBe(12);
		expect(MIN_ZOOM).toBe(0.5);
		expect(clampZoom(40)).toBe(12);
		expect(clampZoom(0.1)).toBe(0.5);
		expect(clampZoom(Number.NaN)).toBe(1);
	});

	it('steps the buttons multiplicatively so deep zoom takes a few taps, not dozens', () => {
		let zoom = 1;
		let taps = 0;
		while (zoom < MAX_ZOOM && taps < 50) { zoom = stepZoom(zoom, 1); taps += 1; }
		expect(taps).toBeLessThanOrEqual(10);
		expect(stepZoom(stepZoom(2, 1), -1)).toBeCloseTo(2, 5);
	});

	it('turns wheel and trackpad deltas into a bounded zoom factor', () => {
		expect(wheelZoomFactor(-100)).toBeGreaterThan(1);
		expect(wheelZoomFactor(100)).toBeLessThan(1);
		expect(wheelZoomFactor(-100000)).toBeLessThanOrEqual(2);
		expect(wheelZoomFactor(100000)).toBeGreaterThanOrEqual(0.5);
		// Pixel-mode trackpad pinches send small deltas; they still zoom, just gently.
		expect(wheelZoomFactor(-4)).toBeGreaterThan(1);
	});
});

describe('zoom about a point', () => {
	it('keeps the map point under the cursor fixed while zooming in and out', () => {
		const view: ViewState = { zoom: 1.5, panX: 30, panY: -20 };
		const cursor = { x: 120, y: -45 };
		const under = unproject(view, cursor);
		for (const next of [3, 0.8, 12]) {
			const zoomed = zoomAtPoint(view, next, cursor);
			expect(zoomed.zoom).toBe(next);
			const landed = project(zoomed, under);
			expect(landed.x).toBeCloseTo(cursor.x, 6);
			expect(landed.y).toBeCloseTo(cursor.y, 6);
		}
	});

	it('clamps the zoom and keeps the anchor fixed at the clamp', () => {
		const view: ViewState = { zoom: 10, panX: 0, panY: 0 };
		const zoomed = zoomAtPoint(view, 50, { x: 40, y: 40 });
		expect(zoomed.zoom).toBe(MAX_ZOOM);
		const landed = project(zoomed, unproject(view, { x: 40, y: 40 }));
		expect(landed.x).toBeCloseTo(40, 6);
	});
});

describe('two-finger pinch', () => {
	it('scales by the finger spread and keeps the map point between the fingers under them', () => {
		const start: ViewState = { zoom: 2, panX: 10, panY: 5 };
		const a0 = { x: -50, y: 0 };
		const b0 = { x: 50, y: 0 };
		const mid0 = { x: 0, y: 0 };
		const under = unproject(start, mid0);
		// Fingers spread to double the distance and drift right together.
		const a1 = { x: -80, y: 30 };
		const b1 = { x: 120, y: 30 };
		const view = pinchView(start, [a0, b0], [a1, b1]);
		expect(view.zoom).toBeCloseTo(4, 6);
		const landed = project(view, under);
		expect(landed.x).toBeCloseTo(20, 6);
		expect(landed.y).toBeCloseTo(30, 6);
	});

	it('pans without zooming when both fingers move together, and ignores a zero-distance start', () => {
		const start: ViewState = { zoom: 1, panX: 0, panY: 0 };
		const moved = pinchView(start, [{ x: 0, y: 0 }, { x: 10, y: 0 }], [{ x: 25, y: 5 }, { x: 35, y: 5 }]);
		expect(moved.zoom).toBeCloseTo(1, 6);
		expect(moved.panX).toBeCloseTo(25, 6);
		expect(moved.panY).toBeCloseTo(5, 6);
		const degenerate = pinchView(start, [{ x: 3, y: 3 }, { x: 3, y: 3 }], [{ x: 9, y: 9 }, { x: 40, y: 9 }]);
		expect(Number.isFinite(degenerate.zoom)).toBe(true);
		expect(degenerate.zoom).toBe(1);
	});

	it('clamps a pinch at the deep-zoom limit', () => {
		const view = pinchView({ zoom: 8, panX: 0, panY: 0 }, [{ x: -10, y: 0 }, { x: 10, y: 0 }], [{ x: -100, y: 0 }, { x: 100, y: 0 }]);
		expect(view.zoom).toBe(MAX_ZOOM);
	});
});

describe('centre on a unit point', () => {
	it('puts a map point at the middle of the viewport at the chosen zoom', () => {
		const view = centreOnUnitPoint({ x: 0.25, y: 0.75 }, { width: 400, height: 300 }, 3);
		expect(view.zoom).toBe(3);
		// The point sits 0.25 of the width left of centre, and 0.25 of the height below it.
		const landed = project(view, { x: (0.25 - 0.5) * 400, y: (0.75 - 0.5) * 300 });
		expect(landed.x).toBeCloseTo(0, 6);
		expect(landed.y).toBeCloseTo(0, 6);
	});
});

describe('double tap', () => {
	it('needs two quick, nearby taps', () => {
		const first = { x: 100, y: 100, time: 1000 };
		expect(isDoubleTap(null, first)).toBe(false);
		expect(isDoubleTap(first, { x: 104, y: 98, time: 1250 })).toBe(true);
		expect(isDoubleTap(first, { x: 104, y: 98, time: 1500 })).toBe(false);
		expect(isDoubleTap(first, { x: 160, y: 100, time: 1200 })).toBe(false);
	});
});

describe('where the player is on a local map', () => {
	const pin = (id: string, locationId: string | null, x: number) => ({ id, locationId, point: { x, y: 0.5 } });
	const token = (id: string, entityId: string | null, x: number) => ({ id, entityId, point: { x, y: 0.25 } });

	it('prefers the player token, then the pin of the nearest place in the chain', () => {
		const map = { pins: [pin('p1', 'loc_city', 0.1), pin('p2', 'loc_inn', 0.2)], tokens: [token('t1', 'npc', 0.3), token('t2', 'pc', 0.4)] };
		expect(playerMapPoint(map, { locationIds: ['loc_inn'], characterId: 'pc' })).toEqual({ point: { x: 0.4, y: 0.25 }, locationId: null });
		expect(playerMapPoint(map, { locationIds: ['loc_inn', 'loc_city'], characterId: null })).toEqual({ point: { x: 0.2, y: 0.5 }, locationId: 'loc_inn' });
		// A cellar with no pin of its own is shown at the inn, then the city.
		expect(playerMapPoint(map, { locationIds: ['loc_cellar', 'loc_inn', 'loc_city'], characterId: null })).toEqual({ point: { x: 0.2, y: 0.5 }, locationId: 'loc_inn' });
		expect(playerMapPoint(map, { locationIds: ['loc_z'], characterId: null })).toBeNull();
	});
});

describe('place chain', () => {
	it('walks up parentId from a place, stopping at loops, missing parents and eight levels', () => {
		const places = [
			{ id: 'cellar', parentId: 'inn' }, { id: 'inn', parentId: 'city' }, { id: 'city', parentId: null },
			{ id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' }, { id: 'lost', parentId: 'gone' },
			...Array.from({ length: 12 }, (_, index) => ({ id: `d${index}`, parentId: index < 11 ? `d${index + 1}` : null })),
		];
		expect(placeChain(places, 'cellar')).toEqual(['cellar', 'inn', 'city']);
		expect(placeChain(places, 'a')).toEqual(['a', 'b']);
		expect(placeChain(places, 'lost')).toEqual(['lost']);
		expect(placeChain(places, 'd0')).toHaveLength(8);
		expect(placeChain(places, null)).toEqual([]);
	});
});

describe('client points', () => {
	it('measures from the centre of the viewport rect', () => {
		expect(offsetFromRectCentre({ x: 150, y: 40 }, { left: 100, top: 20, width: 200, height: 100 })).toEqual({ x: -50, y: -30 });
	});
});

describe('centre caption', () => {
	it('names the room and the place it is shown at, only when they differ', () => {
		expect(centreCaption('The Drowned Bell', 'Oldport')).toBe('You: The Drowned Bell — shown at Oldport');
		expect(centreCaption('Oldport', 'Oldport')).toBeNull();
		expect(centreCaption('The Drowned Bell', null)).toBeNull();
		expect(centreCaption(null, 'Oldport')).toBeNull();
	});

	it('stays up exactly while the view is the one Centre on me set', () => {
		const view = { zoom: 3, panX: 12.5, panY: -40 };
		expect(sameView(view, { ...view })).toBe(true);
		expect(sameView(view, { ...view, panX: 13 })).toBe(false);
		expect(sameView(view, { ...view, zoom: 3.0000001 })).toBe(true);
		expect(sameView(null, view)).toBe(false);
	});
});
