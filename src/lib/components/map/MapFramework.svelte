<script lang="ts">
	/**
	 * Interactive Map Framework (Beta).
	 * Combines a local atlas preset (matched to story locations and characters) with editable Local Maps
	 * (`world.location.map.*`) featuring pan/zoom, layers, regions, pins, tokens, and history.
	 * Both views show who is where from one roster (buildMapRoster, the shared placement rule): Explore is the
	 * player's view and lists only the people and places the player may know about; GM Edit lists everything.
	 */
	import { onDestroy, untrack } from 'svelte';
	import {
		Compass, Eye, EyeOff, Globe, History, Layers, Lock, Map as MapIcon, MapPin,
		LocateFixed, Maximize2, Navigation, Pentagon, Plus, RotateCcw, Save, Sparkles,
		Trash2, Users, ZoomIn, ZoomOut, ArrowLeft,
	} from 'lucide-svelte';
	import { emptyLocationMap, type LocationMapBody } from '$lib/contracts/locationMap';
	import { postEngineCommand } from '$lib/services/backendMemory';
	import { story } from '$lib/stores/story.svelte';
	import { app } from '$lib/stores/app.svelte';
	import { Button, EmptyState, IconButton, Notice, Pill, SearchInput, Segmented } from '$lib/components/ui';
	import { storyAtlasId, loadAtlasPreset, matchStoryToAtlas, searchAtlasPlaces, type AtlasPreset } from './atlasPresets';
	import {
		MAP_DEFAULTS,
		buildMapRoster,
		clampUnit,
		isObjectVisible,
		mapPlacesFor,
		peopleAt,
		regionCentroid,
		seedLocationPins,
		visibleLayerIds,
		type MapMode,
		type MapObject,
		type MapTool,
	} from './mapFramework';
	import MapPeople from './MapPeople.svelte';
	import {
		centreCaption, centreOnUnitPoint, isDoubleTap, sameView, offsetFromRectCentre, pinchView, placeChain, playerMapPoint, stepZoom, wheelZoomFactor, zoomAtPoint,
		MAX_ZOOM, type Point, type Tap, type ViewState,
	} from './mapViewport';

	type Row = Record<string, unknown>;
	type MapResult = {
		locationId: string;
		projectId: string;
		revision: number;
		map: LocationMapBody;
		backgrounds: Array<{ id: string }>;
	};
	type HistoryEntry = { revision: number; reason: string; createdAt: string };
	type ViewKind = 'atlas' | 'local';

	let {
		gameId = null,
		onDirtyChange = (_dirty: boolean) => {},
		view: initialView = 'atlas',
		mode: initialMode = 'explore',
	}: {
		gameId?: string | null;
		onDirtyChange?: (dirty: boolean) => void;
		/** The view and mode the Map opens in; the user switches them from the bar. */
		view?: ViewKind;
		mode?: MapMode;
	} = $props();

	// Top-level view: World Atlas vs Canonical Local Map
	let viewKind = $state<ViewKind>(untrack(() => initialView));
	const presetId = $derived(storyAtlasId(story.campaignProjection?.story.metadata));
	let atlasPreset = $state<AtlasPreset | null>(null);
	let placeLimit = $state(32);
	let atlasError = $state('');
	let atlasLoadAttempt = $state(0);
	let atlasSvg = $state<SVGSVGElement | null>(null);
	let selectedAtlasPinId = $state<string>('');
	let atlasStoryOnly = $state(false);
	let atlasFilter = $state('');
	let atlasType = $state('');

	// Local map state
	let chosenLocationId = $state<string>('');
	let locationFilter = $state('');
	let mode = $state<MapMode>(untrack(() => initialMode));
	let tool = $state<MapTool>('select');
	let loaded = $state<MapResult | null>(null);
	let map = $state<LocationMapBody>(emptyLocationMap());
	let dirty = $state(false);
	let busy = $state(false);
	let loading = $state(false);
	let error = $state('');
	let statusNote = $state('');
	let selectedId = $state('');
	let draftPoints = $state<Array<{ x: number; y: number }>>([]);
	let history = $state<HistoryEntry[]>([]);
	let historyOpen = $state(false);

	// Shared interactive viewport state (pan & zoom)
	let zoom = $state(1);
	let panX = $state(0);
	let panY = $state(0);
	let panning = $state(false);
	let dragOrigin = $state<{ x: number; y: number; panX: number; panY: number } | null>(null);
	let dragged = false;
	let svgEl = $state<SVGSVGElement | null>(null);
	// Touch and pen gestures: every pointer currently down on the viewport, the pinch in progress, the last tap.
	const activePointers = new Map<number, Point>();
	let pinchStart: { view: ViewState; points: [Point, Point]; ids: [number, number] } | null = null;
	// The one finger (or mouse) a one-pointer pan follows; other pointers still down are ignored until a pinch.
	let panPointerId: number | null = null;
	let lastTap: Tap | null = null;
	// Set by Centre on me when it has to open the player's place first; applied once that map has loaded.
	let centreOnMeAfterLoad = false;

	// Derived canonical lists from the story store. Explore is the player's view and lists only the current
	// place and places the player may know about; GM Edit lists every place.
	const mapPlaces = $derived(mapPlacesFor(story.locations, story.campaignProjection?.entities, mode));
	const locations = $derived(mapPlaces.places);
	const currentLocation = $derived(locations.find((loc) => loc.current) ?? locations[0] ?? null);
	const filteredLocations = $derived.by(() => {
		const q = locationFilter.trim().toLocaleLowerCase();
		if (!q) return locations;
		return locations.filter((loc) => loc.name.toLocaleLowerCase().includes(q) || (loc.description ?? '').toLocaleLowerCase().includes(q));
	});
	// The place whose local map is open: the one the user chose, or the story's current location until they do.
	const activeLocationId = $derived(locations.some((loc) => loc.id === chosenLocationId) ? chosenLocationId : currentLocation?.id ?? '');
	const activeLocation = $derived(locations.find((loc) => loc.id === activeLocationId) ?? null);
	const locationById = $derived(new Map(locations.map((loc) => [loc.id, loc])));
	const characterById = $derived(new Map(story.characters.map((ch) => [ch.id, ch])));

	// Who is where. Explore is the player's view (known people and places only); GM Edit shows everyone.
	const roster = $derived(buildMapRoster({ characters: story.characters, locations, entities: story.campaignProjection?.entities, mode }));
	const activePeople = $derived(peopleAt(roster, activeLocationId));
	const playerLocation = $derived(roster.playerLocationId ? locationById.get(roster.playerLocationId) ?? null : null);
	const playerIsHere = $derived(Boolean(activeLocationId) && activeLocationId === roster.playerLocationId);
	const playerCharacterId = $derived(story.characters.find((ch) => ch.relationship === 'self' && !ch.deleted)?.id ?? null);
	const nobodyHere = $derived(mode === 'explore' ? 'Nobody you know of is here.' : 'Nobody is recorded here.');

	// The manifest and artwork aren't fetched until this Map tab is mounted.
	$effect(() => {
		void atlasLoadAttempt;
		const controller = new AbortController();
		atlasError = '';
		atlasPreset = null;
		selectedAtlasPinId = '';
		atlasFilter = '';
		atlasType = '';
		void loadAtlasPreset(presetId, fetch, controller.signal).then(preset => {
			if (!controller.signal.aborted) atlasPreset = preset;
		}).catch(cause => {
			if (!controller.signal.aborted) atlasError = cause instanceof Error ? cause.message : 'Could not load the atlas.';
		});
		return () => controller.abort();
	});

	const atlasMatches = $derived(atlasPreset ? matchStoryToAtlas(atlasPreset, locations, roster.byLocation, story.campaignProjection?.entities) : []);
	const atlasTypes = $derived([...new Set(atlasMatches.map(entry => entry.place.type))].sort());
	const atlasResults = $derived(searchAtlasPlaces(atlasMatches, atlasFilter, { type: atlasType, storyOnly: atlasStoryOnly }));
	const atlasVisiblePins = $derived(atlasResults.flatMap(entry => entry.place.point ? [{ entry, point: entry.place.point }] : []));
	const selectedAtlasEntry = $derived(atlasResults.find(entry => entry.place.id === selectedAtlasPinId));
	// The player's place, then the places that contain it: an unpinned room is shown at its nearest pinned parent.
	const playerChain = $derived(placeChain(locations, roster.playerLocationId));
	const atlasCurrentPin = $derived(playerChain.map(id => atlasMatches.find(entry => entry.place.point && entry.matchedLocations.some(location => location.id === id))).find(Boolean)
		?? atlasMatches.find(entry => entry.isCurrent && entry.place.point));
	const atlasMatchedCount = $derived(atlasMatches.filter(entry => entry.matchedLocations.length > 0).length);

	// Derived Local Map state
	const activeLayers = $derived(visibleLayerIds(map));
	const allObjects = $derived([...map.regions, ...map.pins, ...map.tokens].sort((a, b) => a.order - b.order));
	const visibleObjects = $derived(allObjects.filter((obj) => isObjectVisible(obj, activeLayers, mode, mapPlaces.hiddenIds)));
	const visibleRegions = $derived(map.regions.filter((obj) => isObjectVisible(obj, activeLayers, mode, mapPlaces.hiddenIds)));
	const visiblePins = $derived(map.pins.filter((obj) => isObjectVisible(obj, activeLayers, mode, mapPlaces.hiddenIds)));
	const visibleTokens = $derived(map.tokens.filter((obj) => isObjectVisible(obj, activeLayers, mode)));
	/** The player's point on the open local map, from only the pins and tokens this view shows. */
	const playerOnMap = $derived(playerMapPoint({ pins: visiblePins, tokens: visibleTokens }, { locationIds: playerChain, characterId: playerCharacterId }));
	const playerPinLocationId = $derived(playerOnMap?.locationId ?? null);
	/** "Centre on me", naming the parent when the player's own room has no pin. */
	/** The containing place the player is shown at when their own room has no pin; null when it has one. */
	const centreShownAt = $derived(viewKind === 'atlas'
		? (atlasCurrentPin && !atlasCurrentPin.matchedLocations.some(location => location.id === roster.playerLocationId) ? atlasCurrentPin.place.name : null)
		: (playerPinLocationId && playerPinLocationId !== roster.playerLocationId ? locationById.get(playerPinLocationId)?.name ?? null : null));
	const centreLabel = $derived(centreShownAt ? `Centre on me (shown at ${centreShownAt})` : 'Centre on me');
	// The view Centre on me last set. Its caption stays while the map stays there (a thumb over the button
	// cannot hide a toast), and goes as soon as the player pans or zooms away.
	let centredView = $state<ViewState | null>(null);
	const centredCaption = $derived(sameView(centredView, { zoom, panX, panY }) ? centreCaption(playerLocation?.name, centreShownAt) : null);
	const centreUnavailable = $derived(viewKind === 'atlas' && !atlasCurrentPin);
	const selected = $derived<MapObject | null>((mode === 'explore' ? visibleObjects : allObjects).find((obj) => obj.id === selectedId) ?? null);
	const isEmptyMap = $derived(map.regions.length === 0 && map.pins.length === 0 && map.tokens.length === 0);

	const viewOptions = [
		{ value: 'atlas', label: 'World Atlas', icon: Globe },
		{ value: 'local', label: 'Local Maps', icon: MapPin },
	];

	const modeOptions = [
		{ value: 'explore', label: 'Explore', icon: Compass },
		{ value: 'edit', label: 'GM Edit', icon: Lock },
	];

	const toolOptions: Array<{ value: MapTool; label: string }> = [
		{ value: 'select', label: 'Select / Move' },
		{ value: 'pin', label: 'Place pin' },
		{ value: 'token', label: 'Place token' },
		{ value: 'region', label: 'Draw region' },
	];

	$effect(() => {
		onDirtyChange(viewKind === 'local' && (dirty || draftPoints.length > 0));
	});
	onDestroy(() => onDirtyChange(false));

	let loadNonce = 0;
	$effect(() => {
		const locId = activeLocationId;
		const gid = gameId;
		if (viewKind === 'local' && locId && gid) {
			void loadLocationMap(locId, gid);
		}
	});

	function switchMode(next: string) {
		if (next === mode) return;
		// Explore cannot show a place the player may not know about, so leaving GM Edit there would drop its edits.
		if (next === 'explore' && (dirty || draftPoints.length > 0) && !mapPlacesFor(story.locations, story.campaignProjection?.entities, 'explore').places.some((loc) => loc.id === activeLocationId)) {
			error = 'Save or discard your map edits before leaving GM Edit: Explore does not show this place.';
			return;
		}
		mode = next as MapMode;
	}

	function switchView(next: string) {
		if (next === viewKind) return;
		if (viewKind === 'local' && (dirty || draftPoints.length > 0)) {
			error = 'Save or discard your local map edits before switching views.';
			return;
		}
		viewKind = next as ViewKind;
		error = '';
		statusNote = '';
		resetViewport();
	}


	function openLocalMapFor(locId: string) {
		chosenLocationId = locId;
		viewKind = 'local';
		resetViewport();
	}

	function assetUrl(id: string): string {
		if (!loaded || !gameId) return '';
		return `/api/assets/${encodeURIComponent(id)}?projectId=${encodeURIComponent(loaded.projectId)}&gameId=${encodeURIComponent(gameId)}`;
	}

	async function runCommand(command: string, args: Row): Promise<Row> {
		if (!gameId) throw new Error('Save this story to the server before using maps.');
		return (await postEngineCommand(gameId, command, args)) as Row;
	}

	async function loadLocationMap(locId: string, gid: string) {
		const nonce = ++loadNonce;
		loading = true;
		error = '';
		statusNote = '';
		try {
			const result = (await postEngineCommand(gid, 'world.location.map.get', { locationId: locId })) as MapResult;
			if (nonce !== loadNonce) return;
			loaded = result;
			map = structuredClone(result.map);
			dirty = false;
			selectedId = '';
			draftPoints = [];
			history = [];
			historyOpen = false;
			resetViewport();
			if (centreOnMeAfterLoad) {
				centreOnMeAfterLoad = false;
				requestAnimationFrame(() => centreOnMe());
			}
		} catch (caught) {
			if (nonce !== loadNonce) return;
			error = caught instanceof Error ? caught.message : String(caught);
		} finally {
			if (nonce === loadNonce) loading = false;
		}
	}

	function selectLocation(locId: string) {
		if (locId === activeLocationId) return;
		if (dirty || draftPoints.length > 0) {
			error = 'Save or discard your map edits before switching locations.';
			return;
		}
		chosenLocationId = locId;
	}

	function markDirty() {
		dirty = true;
		statusNote = '';
	}

	function resetViewport() {
		zoom = 1;
		panX = 0;
		panY = 0;
	}

	function currentView(): ViewState {
		return { zoom, panX, panY };
	}

	function applyView(view: ViewState) {
		zoom = view.zoom;
		panX = view.panX;
		panY = view.panY;
	}

	/**
	 * A client point as an offset from the canvas's layout centre. The viewport centres the canvas, so that is the
	 * viewport's own centre, which (unlike the canvas rect) does not move mid-transition while zooming.
	 */
	function anchorFor(viewport: Element | null, client: Point): Point {
		if (!viewport) return { x: 0, y: 0 };
		return offsetFromRectCentre(client, viewport.getBoundingClientRect());
	}

	/** Zoom buttons and keys: one step about the middle of the view. */
	function adjustZoom(direction: 1 | -1) {
		applyView(zoomAtPoint(currentView(), stepZoom(zoom, direction), { x: 0, y: 0 }));
	}

	/** Bring the player's position to the middle of the map, opening their place's local map first if needed. */
	function centreOnMe() {
		const targetZoom = Math.max(zoom, 3);
		if (viewKind === 'atlas') {
			const point = atlasCurrentPin?.place.point;
			if (!point || !atlasSvg) return;
			selectedAtlasPinId = atlasCurrentPin?.place.id ?? selectedAtlasPinId;
			centredView = centreOnUnitPoint(point, unscaledSize(atlasSvg), targetZoom);
			applyView(centredView);
			return;
		}
		// Shown on the open map already (their token, their room's pin, or a containing place's pin).
		if (playerOnMap && svgEl) {
			centredView = centreOnUnitPoint(playerOnMap.point, unscaledSize(svgEl), targetZoom);
			applyView(centredView);
			return;
		}
		if (!playerLocation) return;
		// A place containing the player is open but has no pin for them: show the whole place.
		if (activeLocationId && playerChain.includes(activeLocationId)) {
			resetViewport();
			return;
		}
		if (!playerIsHere) {
			if (dirty || draftPoints.length > 0) {
				error = 'Save or discard your map edits before jumping to where you are.';
				return;
			}
			centreOnMeAfterLoad = true;
			selectLocation(playerLocation.id);
			return;
		}
		// The player is here but has no pin or token on this map: show the whole place.
		resetViewport();
	}

	/**
	 * An element's size before pan and zoom. Measured from its rect, because an outer <svg>'s clientWidth and
	 * clientHeight are 0 in Firefox.
	 */
	function unscaledSize(element: Element): { width: number; height: number } {
		const rect = element.getBoundingClientRect();
		return { width: rect.width / zoom, height: rect.height / zoom };
	}

	function clientToUnit(clientX: number, clientY: number): { x: number; y: number } {
		if (!svgEl) return { x: 0.5, y: 0.5 };
		const rect = svgEl.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
		return {
			x: clampUnit((clientX - rect.left) / rect.width),
			y: clampUnit((clientY - rect.top) / rect.height),
		};
	}

	/** Panning (and pinching) is free in the atlas and Explore; in GM Edit a drag places things unless Shift is held. */
	function gesturesAllowed(event: PointerEvent): boolean {
		return viewKind === 'atlas' || mode === 'explore' || event.shiftKey || event.pointerType === 'touch';
	}

	function startPan(point: Point, pointerId: number | null) {
		panPointerId = pointerId;
		panning = true;
		dragOrigin = { x: point.x, y: point.y, panX, panY };
	}

	function startPinch(viewport: Element) {
		const [first, second] = [...activePointers.entries()];
		if (!first || !second) return;
		const points: [Point, Point] = [anchorFor(viewport, first[1]), anchorFor(viewport, second[1])];
		pinchStart = { view: currentView(), points, ids: [first[0], second[0]] };
		// Still "panning" for the cursor and to switch off the transform transition while fingers move.
		panning = true;
		dragOrigin = null;
		dragged = true;
	}

	function onPointerDown(event: PointerEvent) {
		if (event.pointerType === 'mouse' && event.button !== 0) return;
		const viewport = event.currentTarget as Element;
		if (activePointers.size === 0) dragged = false;
		const onControl = event.target instanceof Element && event.target.closest('button, [role=button]');
		// A second finger anywhere on the map (even on a pin) turns the gesture into a pinch.
		if (onControl && activePointers.size === 0) return;
		if (!gesturesAllowed(event) && activePointers.size === 0) return;
		activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		try { viewport.setPointerCapture(event.pointerId); } catch {}
		if (activePointers.size === 2) startPinch(viewport);
		else if (activePointers.size === 1) startPan({ x: event.clientX, y: event.clientY }, event.pointerId);
	}

	function onPointerMove(event: PointerEvent) {
		if (!activePointers.has(event.pointerId)) return;
		activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		if (pinchStart) {
			const viewport = event.currentTarget as Element;
			const a = activePointers.get(pinchStart.ids[0]);
			const b = activePointers.get(pinchStart.ids[1]);
			if (!a || !b) return;
			applyView(pinchView(pinchStart.view, pinchStart.points, [anchorFor(viewport, a), anchorFor(viewport, b)]));
			return;
		}
		if (!panning || !dragOrigin || event.pointerId !== panPointerId) return;
		const dx = event.clientX - dragOrigin.x;
		const dy = event.clientY - dragOrigin.y;
		if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragged = true;
		panX = dragOrigin.panX + dx;
		panY = dragOrigin.panY + dy;
	}

	function onPointerUp(event: PointerEvent) {
		if (!activePointers.has(event.pointerId)) return;
		const viewport = event.currentTarget as Element;
		const point = activePointers.get(event.pointerId)!;
		activePointers.delete(event.pointerId);
		try { viewport.releasePointerCapture(event.pointerId); } catch {}
		if (pinchStart) {
			pinchStart = null;
			lastTap = null;
			// Two or more fingers still down (a three-finger touch): pinch again from them. One: pan from where
			// it is, without a jump. None: done.
			if (activePointers.size >= 2) startPinch(viewport);
			else {
				const [remaining] = [...activePointers.entries()];
				if (remaining) startPan(remaining[1], remaining[0]);
				else { panning = false; dragOrigin = null; panPointerId = null; }
			}
			return;
		}
		// Another finger lifted while the panning one stays down: keep panning.
		if (activePointers.size > 0 && event.pointerId !== panPointerId) return;
		panning = false;
		dragOrigin = null;
		panPointerId = null;
		if (event.type === 'pointercancel' || dragged || event.pointerType !== 'touch') return;
		// In GM Edit a tap places a pin, token or region point, so two taps must not also zoom.
		if (viewKind === 'local' && mode === 'edit') return;
		// Double tap zooms in about the finger; a double tap at full zoom resets the view.
		const tap = { x: point.x, y: point.y, time: event.timeStamp };
		if (isDoubleTap(lastTap, tap)) {
			lastTap = null;
			if (zoom >= MAX_ZOOM) resetViewport();
			else applyView(zoomAtPoint(currentView(), zoom * 2, anchorFor(viewport, point)));
			return;
		}
		lastTap = tap;
	}

	function onDoubleClick(event: MouseEvent) {
		if (viewKind === 'local' && mode === 'edit') return;
		if (event.target instanceof Element && event.target.closest('button, [role=button]')) return;
		const viewport = event.currentTarget as Element;
		applyView(zoomAtPoint(currentView(), zoom * 2, anchorFor(viewport, { x: event.clientX, y: event.clientY })));
	}

	function onWheel(event: WheelEvent) {
		event.preventDefault();
		// Line-mode wheels (Firefox) report lines, not pixels.
		const deltaY = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaY;
		// Trackpad pinch arrives as a ctrl+wheel with small deltas; make it as responsive as a real pinch.
		const factor = wheelZoomFactor(event.ctrlKey ? deltaY * 4 : deltaY);
		const viewport = event.currentTarget as Element;
		applyView(zoomAtPoint(currentView(), zoom * factor, anchorFor(viewport, { x: event.clientX, y: event.clientY })));
	}

	/** iOS Safari sends its own gesture events for a pinch; stop them zooming the whole page instead of the map. */
	function blockPageGesture(node: HTMLElement) {
		const stop = (event: Event) => event.preventDefault();
		node.addEventListener('gesturestart', stop);
		node.addEventListener('gesturechange', stop);
		return { destroy() { node.removeEventListener('gesturestart', stop); node.removeEventListener('gesturechange', stop); } };
	}

	function onViewportKeydown(event: KeyboardEvent) {
		if (event.target !== event.currentTarget) return;
		switch (event.key) {
			case '+': case '=': adjustZoom(1); break;
			case '-': adjustZoom(-1); break;
			case 'ArrowLeft': panX += 40; break;
			case 'ArrowRight': panX -= 40; break;
			case 'ArrowUp': panY += 40; break;
			case 'ArrowDown': panY -= 40; break;
			case 'Home': resetViewport(); break;
			default: return;
		}
		event.preventDefault();
	}

	function handleViewportClick(event: MouseEvent) {
		if (dragged) {
			dragged = false;
			return;
		}
		if (viewKind !== 'local' || mode !== 'edit' || !loaded || busy) return;
		const point = clientToUnit(event.clientX, event.clientY);
		if (tool === 'region') {
			if (draftPoints.length < 100) draftPoints = [...draftPoints, point];
			return;
		}
		if (tool === 'select') {
			if (selected && (selected.kind === 'pin' || selected.kind === 'token')) {
				selected.point = point;
				markDirty();
			}
			return;
		}
		const layerId = map.layers[0]?.id ?? 'base';
		if (tool === 'pin') {
			const pin: LocationMapBody['pins'][number] = {
				id: crypto.randomUUID(),
				kind: 'pin',
				label: 'New location pin',
				layerId,
				order: allObjects.length,
				visibility: 'public',
				point,
				color: MAP_DEFAULTS.pinColor,
				locationId: null,
			};
			map.pins = [...map.pins, pin];
			selectedId = pin.id;
		} else if (tool === 'token') {
			const token: LocationMapBody['tokens'][number] = {
				id: crypto.randomUUID(),
				kind: 'token',
				label: 'New token',
				layerId,
				order: allObjects.length,
				visibility: 'public',
				point,
				color: MAP_DEFAULTS.tokenColor,
				entityId: null,
			};
			map.tokens = [...map.tokens, token];
			selectedId = token.id;
		}
		tool = 'select';
		markDirty();
	}

	function finishRegion() {
		if (draftPoints.length < 3) return;
		const region: LocationMapBody['regions'][number] = {
			id: crypto.randomUUID(),
			kind: 'region',
			label: 'New region',
			layerId: map.layers[0]?.id ?? 'base',
			order: allObjects.length,
			visibility: 'public',
			points: [...draftPoints],
			fill: MAP_DEFAULTS.regionFill,
			stroke: MAP_DEFAULTS.regionStroke,
			locationId: null,
		};
		map.regions = [...map.regions, region];
		selectedId = region.id;
		draftPoints = [];
		tool = 'select';
		markDirty();
	}

	function seedFromStoryLocations() {
		if (!loaded || !activeLocationId) return;
		const existingLinks = new Set(map.pins.map((p) => p.locationId).filter(Boolean));
		const candidates = locations.filter((loc) => loc.id !== activeLocationId && !existingLinks.has(loc.id));
		if (!candidates.length) {
			statusNote = 'All other story locations are already pinned on this map.';
			return;
		}
		const preset = map.backgroundAssetId ? undefined : atlasPreset ?? undefined;
		const seeded = seedLocationPins(candidates, activeLocationId, map.layers[0]?.id ?? 'base', allObjects.length, preset);
		if (!seeded.length) {
			statusNote = 'None of the remaining story locations has a matched position in this atlas.';
			return;
		}
		map.pins = [...map.pins, ...seeded];
		markDirty();
		statusNote = `Placed ${seeded.length} location ${seeded.length === 1 ? 'pin' : 'pins'}. Click Save map to persist.`;
	}

	function removeSelected() {
		if (!selectedId) return;
		map.regions = map.regions.filter((obj) => obj.id !== selectedId);
		map.pins = map.pins.filter((obj) => obj.id !== selectedId);
		map.tokens = map.tokens.filter((obj) => obj.id !== selectedId);
		selectedId = '';
		markDirty();
	}

	function addLayer() {
		map.layers = [
			...map.layers,
			{ id: crypto.randomUUID(), label: `Layer ${map.layers.length + 1}`, order: map.layers.length, visible: true },
		];
		markDirty();
	}

	async function saveMap() {
		if (!loaded || !dirty || busy) return;
		busy = true;
		error = '';
		try {
			await runCommand('world.location.map.save', {
				locationId: activeLocationId,
				expectedRevision: loaded.revision,
				map,
			});
			dirty = false;
			if (gameId) await loadLocationMap(activeLocationId, gameId);
			statusNote = 'Map saved.';
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		} finally {
			busy = false;
		}
	}

	function discardChanges() {
		if (!loaded) return;
		map = structuredClone(loaded.map);
		dirty = false;
		draftPoints = [];
		selectedId = '';
		statusNote = 'Changes discarded.';
	}

	async function toggleHistory() {
		if (historyOpen) {
			historyOpen = false;
			return;
		}
		try {
			const res = await runCommand('world.location.map.history', { locationId: activeLocationId });
			history = Array.isArray(res.revisions) ? (res.revisions as HistoryEntry[]) : [];
			historyOpen = true;
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		}
	}

	async function restoreRevision(revision: number) {
		if (!loaded || dirty || busy || !gameId) return;
		busy = true;
		error = '';
		try {
			await runCommand('world.location.map.restore', {
				locationId: activeLocationId,
				expectedRevision: loaded.revision,
				fromRevision: revision,
			});
			await loadLocationMap(activeLocationId, gameId);
			statusNote = `Restored revision ${revision}.`;
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		} finally {
			busy = false;
		}
	}

	function selectObject(event: MouseEvent, id: string) {
		event.stopPropagation();
		selectedId = id;
	}

	function selectAtlasResult(id: string, focus = false) {
		selectedAtlasPinId = id;
		const point = atlasResults.find(entry => entry.place.id === id)?.place.point;
		if (!focus || !point || !atlasSvg) return;
		const nextZoom = Math.max(zoom, 2.25);
		panX = (0.5 - point.x) * atlasSvg.clientWidth * nextZoom;
		panY = (0.5 - point.y) * atlasSvg.clientHeight * nextZoom;
		zoom = nextZoom;
	}

	function atlasPinClick(event: MouseEvent, id: string) {
		event.stopPropagation();
		selectAtlasResult(id);
	}
</script>

<div class="map-framework">
	<header class="map-bar">
		<div class="map-bar-title">
			<MapIcon size={18} class="map-bar-icon" aria-hidden="true" />
			<h2 class="map-heading">
				{viewKind === 'atlas' ? (atlasPreset?.title ?? (atlasError ? 'Places' : 'World Atlas')) : (activeLocation?.name ?? 'Local Maps')}
			</h2>
			<Pill tone="accent">Beta</Pill>
			{#if viewKind === 'atlas' && atlasCurrentPin}
				<Pill tone="success">You are near {atlasCurrentPin.place.name}</Pill>
			{:else if viewKind === 'local' && playerIsHere}
				<Pill tone="success">You are here</Pill>
			{/if}
		</div>
		<div class="map-bar-controls">
			<Segmented label="Map view" size="sm" options={viewOptions} bind:value={() => viewKind, switchView} />
			{#if viewKind === 'local'}
				<Segmented label="Map mode" size="sm" options={modeOptions} bind:value={() => mode, switchMode} />
				{#if mode === 'edit'}
					<Button variant="primary" size="sm" icon={Save} disabled={!dirty || busy || draftPoints.length > 0} onclick={saveMap}>
						{busy ? 'Saving…' : 'Save map'}
					</Button>
					{#if dirty}
						<Button variant="ghost" size="sm" icon={RotateCcw} disabled={busy} onclick={discardChanges}>Discard</Button>
					{/if}
					<IconButton label="Map revision history" icon={History} size="sm" disabled={dirty || busy || !loaded} onclick={toggleHistory} />
				{/if}
			{/if}
		</div>
	</header>

	{#if error}<div class="map-banner"><Notice tone="danger" onDismiss={() => (error = '')}>{error}</Notice></div>{/if}
	{#if statusNote}<div class="map-banner"><Notice tone="info" onDismiss={() => (statusNote = '')}>{statusNote}</Notice></div>{/if}

	{#if viewKind === 'atlas' && !atlasPreset}
		{#if atlasError}
			<section class="place-index" aria-label="Story locations">
				<div class="directory">
					<header class="directory-head">
						<div>
							<span>{story.currentStory?.title}</span>
							<h2>Known places</h2>
							<p class="ui-hint">Explore the locations recorded in Lore or open a local map.</p>
						</div>
						{#if locations.length}
							<SearchInput label="Find a location" placeholder="Find a location…" bind:value={locationFilter} />
						{/if}
					</header>
					{#each filteredLocations.slice(0, placeLimit) as location (location.id)}
						<article class="place-detail">
							<MapPin size={20} aria-hidden="true" />
							<div>
								<h3>{location.name} {#if location.current}<Pill tone="success">You are here</Pill>{/if}</h3>
								{#if location.description}<p>{location.description}</p>{/if}
								{#if peopleAt(roster, location.id).length}
									<MapPeople people={peopleAt(roster, location.id)} label="People at {location.name}" />
								{/if}
								<div class="place-actions">
									{#if gameId}<Button size="sm" variant="secondary" icon={MapIcon} onclick={() => openLocalMapFor(location.id)}>Open local map</Button>{/if}
									<Button size="sm" variant="ghost" onclick={() => app.openLore({ storyId: story.currentStory?.id, section: 'locations', recordId: location.id })}>Lore</Button>
									<Button size="sm" variant="ghost" onclick={() => app.openRelatedMemory(location.name)}>Related memories</Button>
								</div>
							</div>
						</article>
					{:else}
						{#if locations.length}
							<p class="ui-hint">No places match this search.</p>
						{:else}
							<EmptyState title="No locations recorded" icon={MapPin} description="Add your first location in Lore to begin a map." />
							<Button size="sm" variant="secondary" onclick={() => app.openLore({ storyId: story.currentStory?.id, section: 'locations' })}>Open locations</Button>
						{/if}
					{/each}
					{#if filteredLocations.length > placeLimit}
						<Button size="sm" variant="ghost" onclick={() => placeLimit += 32}>Show more places</Button>
					{/if}
					<footer class="place-actions">
						<p class="ui-hint" role="status">{atlasError}</p>
						<Button variant="ghost" size="sm" icon={RotateCcw} onclick={() => (atlasLoadAttempt += 1)}>Retry atlas</Button>
					</footer>
				</div>
			</section>
		{:else}
			<div class="map-empty"><p role="status">Loading atlas preset…</p></div>
		{/if}
	{:else if viewKind === 'atlas' && atlasPreset}
		<div class="map-body atlas-body" class:has-landmark={!!selectedAtlasEntry}>
			<aside class="map-sidebar atlas-sidebar" aria-label="Atlas navigation" aria-hidden={!!selectedAtlasEntry}>
				<div class="sidebar-section">
					<div class="sidebar-head">
						<h3>Places</h3>
						<span class="sidebar-count" aria-live="polite">{atlasVisiblePins.length} mapped{#if atlasResults.length > atlasVisiblePins.length} · {atlasResults.length - atlasVisiblePins.length} without pins{/if}</span>
					</div>
					{#if atlasMatches.length > 5}
					<SearchInput label="Find a place" placeholder="Find a place…" bind:value={atlasFilter} />
					<select class="ui-input" aria-label="Place type" bind:value={atlasType}>
						<option value="">All place types</option>
						{#each atlasTypes as type (type)}<option value={type}>{type}</option>{/each}
					</select>
					<button type="button" class="chip atlas-filter-chip" aria-pressed={atlasStoryOnly} onclick={() => (atlasStoryOnly = !atlasStoryOnly)}>
						Story locations only ({atlasMatchedCount})
					</button>
					{:else}
					<p class="ui-hint">{atlasPreset.subtitle}</p>
					{/if}
				</div>
				<ul class="place-list atlas-results" aria-label="Search results">
					{#each atlasResults as entry (entry.place.id)}
						<li>
							<button type="button" class="place-row" aria-pressed={entry.place.id === selectedAtlasPinId}
								onclick={() => selectAtlasResult(entry.place.id, true)}>
								{#if entry.place.point}<MapPin size={14} class="place-icon" aria-hidden="true" />{/if}
								<span class="place-name">{entry.place.name}</span>
								{#if !entry.place.point}<span class="sidebar-count" title="No verified position">No pin</span>
								{:else if entry.place.id === atlasCurrentPin?.place.id}<Pill tone="success">You are here</Pill>
								{:else}<span class="sidebar-count">{entry.place.type}</span>{/if}
							</button>
						</li>
					{:else}
						<li class="sidebar-empty">No matching places.</li>
					{/each}
				</ul>
			</aside>

			<section class="map-stage" aria-label="World Atlas canvas" class:small-atlas={atlasMatches.length <= 5}>
				<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (The focused viewport supports keyboard pan, zoom, and reset.) -->
				<div class="viewport" role="application" tabindex="0" aria-label="Interactive atlas viewport" class:is-panning={panning} use:blockPageGesture
					onpointerdown={onPointerDown} onpointermove={onPointerMove} onpointerup={onPointerUp} onpointercancel={onPointerUp} onwheel={onWheel} ondblclick={onDoubleClick} onkeydown={onViewportKeydown}>
					<div class="canvas-transform atlas-canvas" style={`transform: translate(${panX}px, ${panY}px) scale(${zoom}); --atlas-ratio: ${atlasPreset.width / atlasPreset.height};`}>
						<svg class="map-svg" bind:this={atlasSvg} viewBox={`0 0 ${atlasPreset.width} ${atlasPreset.height}`} aria-label={atlasPreset.title}>
							<image href={atlasPreset.backgroundUrl} width={atlasPreset.width} height={atlasPreset.height} />
							{#each atlasVisiblePins as { entry, point } (entry.place.id)}
								{@const place = entry.place}
								{@const isMatched = entry.matchedLocations.length > 0 || entry.presentCharacters.length > 0}
								{@const isSelected = place.id === selectedAtlasPinId}
								{@const isPlayerPin = entry.place.id === atlasCurrentPin?.place.id}
								{@const radius = isPlayerPin || isSelected ? 6 : isMatched ? 5 : 3}
								<g class="atlas-pin" class:is-current={isPlayerPin} class:is-matched={isMatched} class:is-selected={isSelected}
									role="button" tabindex="0" aria-pressed={isSelected} aria-label={place.name}
									transform={`translate(${point.x * atlasPreset.width}, ${point.y * atlasPreset.height})`}
									onclick={event => atlasPinClick(event, place.id)}
									onkeydown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectAtlasResult(place.id); } }}>
									<title>{place.name} ({place.type})</title>
									{#if isPlayerPin}<circle r="14" class="atlas-beacon" />{/if}
									<circle r={atlasMatches.length <= 5 ? 22 : 9} fill="transparent" />
									{#if place.iconUrl}
										<image href={place.iconUrl} x="-7" y="-7" width="14" height="14" />
										{#if isSelected || isPlayerPin}<circle r="8" class="atlas-ring" />{/if}
									{:else}<circle r={radius} class="atlas-dot" stroke-width="1.4" />{/if}
									<text x="0" y="-10" text-anchor="middle" class="svg-label atlas-label" font-size={atlasMatches.length <= 5 ? 12 : 9}
										class:is-always-visible={isPlayerPin || isSelected || isMatched}>{place.name}</text>
								</g>
							{/each}
						</svg>
					</div>
					{#if centredCaption}<p class="centre-caption" role="status">{centredCaption}</p>{/if}
					<div class="zoom-controls">
						{#if playerLocation}<IconButton label={centreUnavailable ? 'Current scene isn\'t pinned on this map' : centreLabel} icon={LocateFixed} size="sm" variant="solid" disabled={centreUnavailable} onclick={centreOnMe} />{/if}
						<IconButton label="Zoom in" icon={ZoomIn} size="sm" variant="solid" onclick={() => adjustZoom(1)} />
						<span class="zoom-readout">{Math.round(zoom * 100)}%</span>
						<IconButton label="Zoom out" icon={ZoomOut} size="sm" variant="solid" onclick={() => adjustZoom(-1)} />
						<IconButton label="Reset view" icon={Maximize2} size="sm" variant="solid" onclick={resetViewport} />
					</div>
				</div>
				<p class="atlas-caption">{atlasPreset.credits}</p>
			</section>

			{#if selectedAtlasEntry}
				{@const place = selectedAtlasEntry.place}
				<aside class="map-inspector" aria-label="Landmark details">
					<div class="inspector-section">
						<Button size="sm" variant="ghost" icon={ArrowLeft} onclick={() => { selectedAtlasPinId = ''; resetViewport(); }}>All places</Button>
						<div class="sidebar-head"><h3>{place.name}</h3><Pill tone="accent">{place.type}</Pill></div>
						{#if !place.point}<p class="ui-hint">No verified position in this atlas.</p>{/if}
						{#if place.reason}<p class="ui-hint">{place.reason}</p>{/if}
						{#if place.source}<p class="ui-hint">Position source: {place.source}</p>{/if}
						{#if selectedAtlasEntry.matchedLocations.length > 0}
							<div class="atlas-block">
								<h4>Story locations</h4>
								<ul class="atlas-linked-list">
									{#each selectedAtlasEntry.matchedLocations as loc (loc.id)}
										<li class="atlas-linked-item">
											<div class="atlas-linked-head"><span class="atlas-linked-name">{loc.name}</span>{#if loc.current}<Pill tone="success">You are here</Pill>{/if}</div>
											{#if loc.description}<p class="inspector-desc">{loc.description}</p>{/if}
											{#if gameId}<Button variant="secondary" size="sm" icon={MapPin} onclick={() => openLocalMapFor(loc.id)}>Open local map</Button>{/if}
											<div class="place-actions">
												<Button size="sm" variant="ghost" onclick={() => app.openLore({ storyId: story.currentStory?.id, section: 'locations', recordId: loc.id })}>Lore</Button>
												<Button size="sm" variant="ghost" onclick={() => app.openRelatedMemory(loc.name)}>Related memories</Button>
											</div>
										</li>
									{/each}
								</ul>
							</div>
						{/if}
						{#if selectedAtlasEntry.presentCharacters.length > 0}
							<div class="atlas-block">
								<h4>People here</h4>
								<MapPeople people={selectedAtlasEntry.presentCharacters} label="People at {place.name}" />
							</div>
						{/if}
					</div>
				</aside>
			{/if}
		</div>
	{:else if !gameId}
		<div class="map-empty">
			<EmptyState icon={MapIcon} title="Server story required" description="Save this story to the server to view and edit canonical local maps." />
		</div>
	{:else if locations.length === 0}
		<div class="map-empty">
			<EmptyState icon={MapPin} title="No locations recorded yet" description="Play a turn or add a location in Lore to start mapping local places." />
		</div>
	{:else}
		<div class="map-body">
			<!-- Local Map Sidebar -->
			<aside class="map-sidebar" aria-label="Local map navigation">
				<div class="sidebar-section">
					<div class="sidebar-head">
						<h3>Places</h3>
						<span class="sidebar-count">{locations.length}</span>
					</div>
					<SearchInput label="Filter places" placeholder="Filter places" bind:value={locationFilter} />
					<ul class="place-list">
						{#each filteredLocations as loc (loc.id)}
							{@const count = peopleAt(roster, loc.id).length}
							<li>
								<button
									type="button"
									class="place-row"
									aria-current={loc.id === activeLocationId ? 'location' : undefined}
									onclick={() => selectLocation(loc.id)}
								>
									<MapPin size={14} class="place-icon" aria-hidden="true" />
									<span class="place-name">{loc.name}</span>
									{#if count > 0}
										<span class="place-people" title="{count} {count === 1 ? 'person' : 'people'} here">
											<Users size={12} aria-hidden="true" /><span aria-hidden="true">{count}</span><span class="sr-only">{count} {count === 1 ? 'person' : 'people'} here</span>
										</span>
									{/if}
									{#if loc.id === roster.playerLocationId}<Pill tone="success">You</Pill>{/if}
								</button>
							</li>
						{:else}
							<li class="sidebar-empty">No matching places.</li>
						{/each}
					</ul>
				</div>

				<div class="sidebar-section">
					<div class="sidebar-head">
						<h3><Layers size={14} aria-hidden="true" /> Layers</h3>
						{#if mode === 'edit'}
							<IconButton label="Add layer" icon={Plus} size="sm" variant="ghost" onclick={addLayer} />
						{/if}
					</div>
					<ul class="layer-list">
						{#each map.layers as layer (layer.id)}
							<li class="layer-row">
								<button
									type="button"
									class="layer-toggle"
									aria-pressed={layer.visible}
									onclick={() => { layer.visible = !layer.visible; if (mode === 'edit') markDirty(); }}
								>
									{#if layer.visible}<Eye size={14} aria-hidden="true" />{:else}<EyeOff size={14} aria-hidden="true" />{/if}
									<span>{layer.label}</span>
								</button>
							</li>
						{/each}
					</ul>
				</div>

				<div class="sidebar-section">
					<div class="sidebar-head">
						<h3>Markers</h3>
						<span class="sidebar-count">{visibleObjects.length}</span>
					</div>
					<ul class="object-list">
						{#each visibleObjects as obj (obj.id)}
							<li>
								<button
									type="button"
									class="object-row"
									aria-pressed={obj.id === selectedId}
									onclick={() => (selectedId = obj.id)}
								>
									{#if obj.kind === 'region'}<Pentagon size={13} aria-hidden="true" />{:else if obj.kind === 'token'}<Users size={13} aria-hidden="true" />{:else}<MapPin size={13} aria-hidden="true" />{/if}
									<span class="object-label">{obj.label}</span>
									{#if obj.visibility === 'gm'}<Pill tone="neutral">GM</Pill>{/if}
								</button>
							</li>
						{:else}
							<li class="sidebar-empty">No markers on this map yet.</li>
						{/each}
					</ul>
				</div>

				{#if mode === 'edit' && roster.unknown.length > 0}
					<div class="sidebar-section">
						<div class="sidebar-head">
							<h3>Whereabouts unknown</h3>
							<span class="sidebar-count">{roster.unknown.length}</span>
						</div>
						<p class="ui-hint">Their record names no place on file. Set where they are in Lore to put them on the map.</p>
						<MapPeople people={roster.unknown} label="Whereabouts unknown" unplaced />
					</div>
				{/if}
			</aside>

			<!-- Local Map Canvas -->
			<section class="map-stage" aria-label="Interactive local map canvas">
				{#if mode === 'edit'}
					<div class="edit-toolbar">
						<Segmented label="Edit tool" size="sm" options={toolOptions} bind:value={tool} />
						{#if tool === 'region'}
							<Button size="sm" variant="primary" disabled={draftPoints.length < 3} onclick={finishRegion}>
								Finish region ({draftPoints.length})
							</Button>
							<Button size="sm" variant="ghost" onclick={() => { draftPoints = []; tool = 'select'; }}>Cancel</Button>
						{/if}
						{#if locations.length > 1}
							<Button size="sm" variant="secondary" icon={Sparkles} disabled={busy} onclick={seedFromStoryLocations}>
								Seed places
							</Button>
						{/if}
					</div>
				{/if}

				<div class={['people-bar', playerIsHere && 'is-player-place']}>
					<h3 class="people-bar-title">{playerIsHere ? 'You are here' : 'People here'}</h3>
					{#if activePeople.length > 0}
						<div class="people-bar-scroll"><MapPeople people={activePeople} label="People at {activeLocation?.name ?? 'this place'}" layout="row" /></div>
					{:else}
						<span class="people-bar-empty">{nobodyHere}</span>
					{/if}
					{#if playerLocation && !playerIsHere}
						<Button variant="ghost" size="sm" icon={Navigation} onclick={() => selectLocation(playerLocation.id)}>You are at {playerLocation.name}</Button>
					{/if}
				</div>

				<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (The focused viewport supports keyboard pan, zoom, and reset.) -->
				<div
					class="viewport"
					role="application"
					tabindex="0"
					aria-label="Interactive local map viewport"
					class:is-panning={panning}
					class:is-editing={mode === 'edit' && tool !== 'select'}
					use:blockPageGesture
					ondblclick={onDoubleClick}
					onpointerdown={onPointerDown}
					onpointermove={onPointerMove}
					onpointerup={onPointerUp}
					onpointercancel={onPointerUp}
					onwheel={onWheel}
					onclick={handleViewportClick}
					onkeydown={onViewportKeydown}
				>
					{#if loading}
						<div class="stage-overlay"><p class="ui-hint">Loading map…</p></div>
					{:else}
						<div
							class="canvas-transform"
							style={`transform: translate(${panX}px, ${panY}px) scale(${zoom}); aspect-ratio: ${map.width} / ${map.height};`}
						>
							<svg
								bind:this={svgEl}
								class="map-svg"
								viewBox="0 0 1000 1000"
								role="img"
								aria-label="Map of {activeLocation?.name ?? 'location'}"
							>
								<defs>
									<pattern id="map-grid-minor" width="50" height="50" patternUnits="userSpaceOnUse">
										<path d="M 50 0 L 0 0 0 50" fill="none" class="grid-line-minor" stroke-width="1" />
									</pattern>
									<pattern id="map-grid-major" width="200" height="200" patternUnits="userSpaceOnUse">
										<rect width="200" height="200" fill="url(#map-grid-minor)" />
										<path d="M 200 0 L 0 0 0 200" fill="none" class="grid-line-major" stroke-width="1.5" />
									</pattern>
								</defs>

								<rect x="0" y="0" width="1000" height="1000" class="map-backdrop" />
								<rect x="0" y="0" width="1000" height="1000" fill="url(#map-grid-major)" />

								{#if map.backgroundAssetId}
									<image
										href={assetUrl(map.backgroundAssetId)}
										x="0"
										y="0"
										width="1000"
										height="1000"
										preserveAspectRatio="xMidYMid slice"
									/>
								{/if}

								<g class="compass-watermark" transform="translate(920, 80)" aria-hidden="true">
									<circle cx="0" cy="0" r="30" fill="none" stroke-width="1.5" />
									<path d="M 0 -36 L 6 -6 L 36 0 L 6 6 L 0 36 L -6 6 L -36 0 L -6 -6 Z" stroke-width="1.5" />
									<text x="0" y="-42" text-anchor="middle" font-size="14">N</text>
								</g>

								{#each visibleRegions as region (region.id)}
									{@const center = regionCentroid(region.points)}
									<g
										class="map-region"
										role="button"
										tabindex="0"
										aria-label="Region {region.label}"
										class:is-selected={region.id === selectedId}
										onclick={(event) => selectObject(event, region.id)}
										onkeydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectedId = region.id; } }}
									>
										<polygon
											points={region.points.map((pt) => `${pt.x * 1000},${pt.y * 1000}`).join(' ')}
											fill={region.fill}
											fill-opacity="0.28"
											stroke={region.stroke}
											stroke-width={region.id === selectedId ? 5 : 2.5}
										/>
										<text x={center.x * 1000} y={center.y * 1000} text-anchor="middle" class="svg-label" font-size="16">
											{region.label}
										</text>
									</g>
								{/each}

								{#if draftPoints.length}
									<polyline
										class="draft-outline"
										points={draftPoints.map((pt) => `${pt.x * 1000},${pt.y * 1000}`).join(' ')}
										fill="none"
										stroke-width="3"
										stroke-dasharray="8 6"
									/>
									{#each draftPoints as pt, idx (idx)}
										<circle cx={pt.x * 1000} cy={pt.y * 1000} r="6" class="draft-vertex" />
									{/each}
								{/if}

								{#each visiblePins as pin (pin.id)}
									{@const cx = pin.point.x * 1000}
									{@const cy = pin.point.y * 1000}
									{@const here = peopleAt(roster, pin.locationId).length}
									{@const playerHere = Boolean(pin.locationId) && pin.locationId === playerPinLocationId}
									<g
										class="map-pin"
										role="button"
										tabindex="0"
										aria-label="Pin {pin.label}{here > 0 ? `, ${here} ${here === 1 ? 'person' : 'people'} here` : ''}{playerHere ? ', you are here' : ''}"
										class:is-player-place={playerHere}
										class:is-selected={pin.id === selectedId}
										transform={`translate(${cx}, ${cy})`}
										onclick={(event) => selectObject(event, pin.id)}
										onkeydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectedId = pin.id; } }}
									>
										{#if playerHere}<circle r="28" class="pin-beacon" />{/if}
										<circle r="18" class="pin-halo" />
										<circle r="10" fill={pin.color} class="pin-core" stroke-width="3" />
										<text x="0" y={playerHere ? -34 : -22} text-anchor="middle" class="svg-label" font-size="16">{pin.label}</text>
										{#if here > 0}
											<g class="pin-count" transform="translate(16, 14)" aria-hidden="true">
												<circle r="12" />
												<text x="0" y="5" text-anchor="middle" font-size="14">{here > 99 ? '99+' : here}</text>
											</g>
										{/if}
									</g>
								{/each}

								{#each visibleTokens as token (token.id)}
									{@const cx = token.point.x * 1000}
									{@const cy = token.point.y * 1000}
									<g
										class="map-token"
										role="button"
										tabindex="0"
										aria-label="Token {token.label}"
										class:is-selected={token.id === selectedId}
										transform={`translate(${cx}, ${cy})`}
										onclick={(event) => selectObject(event, token.id)}
										onkeydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectedId = token.id; } }}
									>
										<rect x="-12" y="-12" width="24" height="24" rx="6" fill={token.color} class="token-core" stroke-width="3" />
										<text x="0" y="28" text-anchor="middle" class="svg-label" font-size="15">{token.label}</text>
									</g>
								{/each}
							</svg>
						</div>
					{/if}

					{#if centredCaption}<p class="centre-caption" role="status">{centredCaption}</p>{/if}
					<div class="zoom-controls">
						{#if playerLocation}<IconButton label={centreLabel} icon={LocateFixed} size="sm" variant="solid" onclick={centreOnMe} />{/if}
						<IconButton label="Zoom in" icon={ZoomIn} size="sm" variant="solid" onclick={() => adjustZoom(1)} />
						<span class="zoom-readout">{Math.round(zoom * 100)}%</span>
						<IconButton label="Zoom out" icon={ZoomOut} size="sm" variant="solid" onclick={() => adjustZoom(-1)} />
						<IconButton label="Reset view" icon={Maximize2} size="sm" variant="solid" onclick={resetViewport} />
					</div>

					{#if !loading && isEmptyMap}
						<div class="empty-canvas-hint">
							<p>
								{#if mode === 'edit'}
									Choose a tool above to place pins, tokens, or regions — or click <strong>Seed places</strong> to lay out your story locations.
								{:else}
									This local map has no markers yet. Switch to <strong>GM Edit</strong> to build it.
								{/if}
							</p>
						</div>
					{/if}
				</div>
			</section>

			<!-- Local Map Inspector -->
			{#if selected || mode === 'edit' || historyOpen}
				<aside class="map-inspector" aria-label="Map inspector">
					{#if historyOpen}
						<div class="inspector-section">
							<div class="sidebar-head">
								<h3>Revision history</h3>
								<Button variant="ghost" size="sm" onclick={() => (historyOpen = false)}>Close</Button>
							</div>
							{#if history.length === 0}
								<p class="ui-hint">No saved revisions yet.</p>
							{:else}
								<ul class="history-list">
									{#each history as entry (entry.revision)}
										<li class="history-row">
											<span>Rev {entry.revision} · {entry.reason}</span>
											<Button size="sm" variant="ghost" disabled={dirty || busy || entry.revision === loaded?.revision} onclick={() => restoreRevision(entry.revision)}>
												Restore
											</Button>
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					{:else if selected}
						<div class="inspector-section">
							<div class="sidebar-head">
								<h3>{selected.label}</h3>
								<Pill>{selected.kind}</Pill>
							</div>
							{#if mode === 'explore'}
								{#if selected.kind !== 'token' && selected.locationId}
									{@const linkedLoc = locationById.get(selected.locationId)}
									{#if linkedLoc}
										<p class="inspector-desc">{linkedLoc.description || 'Linked story location.'}</p>
										<Button variant="primary" size="sm" icon={Navigation} onclick={() => selectLocation(linkedLoc.id)}>
											Open {linkedLoc.name} map
										</Button>
									{/if}
								{:else if selected.kind === 'token' && selected.entityId}
									{@const linkedChar = characterById.get(selected.entityId)}
									{#if linkedChar}
										<p class="inspector-desc">{linkedChar.description || 'Linked character.'}</p>
									{/if}
								{:else}
									<p class="ui-hint">No linked canon record yet. Switch to GM Edit to link one.</p>
								{/if}
							{:else}
								<div class="inspector-form">
									<label class="field">
										<span class="ui-label">Label</span>
										<input class="ui-input" bind:value={selected.label} oninput={markDirty} />
									</label>
									<label class="field">
										<span class="ui-label">Layer</span>
										<select class="ui-select" bind:value={selected.layerId} onchange={markDirty}>
											{#each map.layers as layer (layer.id)}
												<option value={layer.id}>{layer.label}</option>
											{/each}
										</select>
									</label>
									<label class="field">
										<span class="ui-label">Visibility</span>
										<select class="ui-select" bind:value={selected.visibility} onchange={markDirty}>
											<option value="public">Public (players see)</option>
											<option value="gm">GM only</option>
										</select>
									</label>
									{#if selected.kind === 'region'}
										<div class="field-row">
											<label class="field"><span class="ui-label">Fill</span><input class="color-input" type="color" bind:value={selected.fill} oninput={markDirty} /></label>
											<label class="field"><span class="ui-label">Stroke</span><input class="color-input" type="color" bind:value={selected.stroke} oninput={markDirty} /></label>
										</div>
									{:else}
										<label class="field"><span class="ui-label">Color</span><input class="color-input" type="color" bind:value={selected.color} oninput={markDirty} /></label>
									{/if}
									{#if selected.kind === 'token'}
										<label class="field">
											<span class="ui-label">Linked character</span>
											<select class="ui-select" value={selected.entityId ?? ''} onchange={(e) => { if (selected.kind === 'token') { selected.entityId = e.currentTarget.value || null; markDirty(); } }}>
												<option value="">None</option>
												{#each story.characters as ch (ch.id)}
													<option value={ch.id}>{ch.name}</option>
												{/each}
											</select>
										</label>
									{:else}
										<label class="field">
											<span class="ui-label">Linked location</span>
											<select class="ui-select" value={selected.locationId ?? ''} onchange={(e) => { selected.locationId = e.currentTarget.value || null; markDirty(); }}>
												<option value="">None</option>
												{#each locations as loc (loc.id)}
													<option value={loc.id}>{loc.name}</option>
												{/each}
											</select>
										</label>
									{/if}
									<div class="inspector-actions">
										{#if selected.kind !== 'token' && selected.locationId}
											<Button variant="secondary" size="sm" icon={Navigation} disabled={dirty} onclick={() => selectLocation(selected.locationId as string)}>
												Open linked map
											</Button>
										{/if}
										<Button variant="ghost" size="sm" icon={Trash2} class="is-danger" onclick={removeSelected}>Remove</Button>
									</div>
								</div>
							{/if}
							{#if selected.kind !== 'token' && selected.locationId && locationById.has(selected.locationId)}
								{@const linkedPeople = peopleAt(roster, selected.locationId)}
								<div class="atlas-block">
									<h4>People here</h4>
									{#if linkedPeople.length > 0}
										<MapPeople people={linkedPeople} label="People at {locationById.get(selected.locationId)?.name ?? selected.label}" />
									{:else}
										<p class="ui-hint">{nobodyHere}</p>
									{/if}
								</div>
							{/if}
						</div>
					{:else if mode === 'edit'}
						<div class="inspector-section">
							<h3>Map settings</h3>
							<div class="inspector-form">
								<label class="field">
									<span class="ui-label">Background image asset</span>
									<select
										class="ui-select"
										value={map.backgroundAssetId ?? ''}
										onchange={(e) => { map.backgroundAssetId = e.currentTarget.value || null; markDirty(); }}
										disabled={busy}
									>
										<option value="">Cartographic grid (none)</option>
										{#each loaded?.backgrounds ?? [] as asset (asset.id)}
											<option value={asset.id}>{asset.id}</option>
										{/each}
									</select>
								</label>
								<p class="ui-hint">Select a marker on the canvas to edit its label, color, layer, or canonical link. Shift-drag to pan while editing.</p>
							</div>
						</div>
					{/if}
				</aside>
			{/if}
		</div>
	{/if}
</div>

<style>
	.place-index { flex: 1; min-height: 0; overflow: auto; }
	.directory { margin: 0 auto; max-width: 60rem; padding: clamp(16px, 4vw, 48px); }
	.directory-head { display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; padding-bottom: 24px; }
	.directory-head span, .place-detail > :global(svg) { color: var(--text-accent); }
	.directory-head span { font-size: var(--fs-13); }
	.directory-head h2 { margin: 4px 0; font: var(--weight-medium) clamp(2rem, 4vw, 2.8rem)/1.15 var(--font-display); }
	.place-detail { border-top: 1px solid var(--border-secondary); display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 14px; padding: 22px 0; overflow-wrap: anywhere; }
	.place-detail > :global(svg) { margin-top: 5px; }
	.place-detail h3 { color: var(--text-primary); font: var(--weight-medium) 1.5rem/1.2 var(--font-display); }
	.place-detail p { font: 0.94rem/1.7 var(--font-story); color: var(--text-secondary); margin: 8px 0 12px; max-width: 64ch; }
	.place-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
	footer.place-actions { padding-top: 18px; border-top: 1px solid var(--border-secondary); }
	.map-framework { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--bg-primary); }
	.map-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3) var(--space-4); border-bottom: var(--border-w) solid var(--border-secondary); background: var(--bg-secondary); }
	.map-bar-title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-width: 0; }
	.map-bar-title :global(.map-bar-icon) { color: var(--text-accent); flex-shrink: 0; }
	.map-heading { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-18) / var(--lh-tight) var(--font-display); }
	.map-bar-controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
	.map-banner { padding: var(--space-2) var(--space-4) 0; }
	.map-empty { display: flex; flex: 1 1 auto; align-items: center; justify-content: center; padding: var(--space-6); }

	.map-body { display: grid; grid-template-columns: 16rem minmax(0, 1fr) auto; flex: 1 1 auto; min-height: 0; overflow: hidden; }
	.map-sidebar { display: flex; flex-direction: column; gap: var(--space-4); padding: var(--space-4); overflow-y: auto; border-right: var(--border-w) solid var(--border-secondary); background: var(--bg-secondary); }
	.sidebar-section { display: grid; gap: var(--space-2); min-width: 0; }
	.sidebar-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.sidebar-head h3 { display: inline-flex; align-items: center; gap: 6px; margin: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-13) / var(--lh-tight) var(--font-ui); }
	.sidebar-count { color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
	.sidebar-empty { color: var(--text-muted); font-size: var(--fs-12); padding: var(--space-1) 0; }
	.atlas-filter-chip { justify-content: center; width: 100%; }

	.place-list, .layer-list, .object-list, .history-list, .atlas-linked-list { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
	.place-row, .object-row, .layer-toggle { display: flex; align-items: center; gap: var(--space-2); width: 100%; min-height: 34px; padding: 4px 8px; border-radius: var(--r-md); color: var(--text-secondary); font-size: var(--fs-13); text-align: left; transition: background-color var(--dur-1) var(--ease-out), color var(--dur-1) var(--ease-out); }
	.place-row:hover, .object-row:hover, .layer-toggle:hover { background: var(--tint-2); color: var(--text-primary); }
	.place-row[aria-current='location'], .place-row[aria-pressed='true'], .object-row[aria-pressed='true'] { background: var(--accent-soft); color: var(--text-accent); }
	.place-name, .object-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.place-row :global(.place-icon) { flex-shrink: 0; opacity: 0.8; }
	.place-people { display: inline-flex; flex-shrink: 0; align-items: center; gap: 3px; color: var(--text-muted); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }

	.people-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); min-height: var(--tap); padding: var(--space-2) var(--space-3); border-bottom: var(--border-w) solid var(--border-secondary); background: var(--bg-secondary); }
	.people-bar.is-player-place { box-shadow: inset 3px 0 0 var(--success); }
	.people-bar-title { flex-shrink: 0; margin: 0; color: var(--text-secondary); font: var(--weight-strong) var(--fs-12) / var(--lh-tight) var(--font-ui); }
	.people-bar.is-player-place .people-bar-title { color: var(--success); }
	.people-bar-scroll { flex: 1 1 12rem; min-width: 0; overflow-x: auto; overscroll-behavior-x: contain; }
	.people-bar-empty { flex: 1 1 auto; min-width: 0; color: var(--text-muted); font-size: var(--fs-13); }

	.map-stage { position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--bg-primary); }
	.edit-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-bottom: var(--border-w) solid var(--border-secondary); background: var(--bg-secondary); }
	.viewport { position: relative; display: flex; flex: 1 1 auto; align-items: center; justify-content: center; overflow: hidden; cursor: grab; user-select: none; touch-action: none; }
	.viewport.is-panning { cursor: grabbing; }
	.viewport.is-panning .canvas-transform { transition: none; }
	/* Phones: thumb-sized zoom controls clear of the home indicator. */
	@media (pointer: coarse) {
		.zoom-controls { bottom: max(var(--space-4), env(safe-area-inset-bottom)); gap: var(--space-2); }
		.centre-caption { bottom: calc(max(var(--space-4), env(safe-area-inset-bottom)) + 4rem); }
		.zoom-controls :global(button) { min-width: var(--tap, 44px); min-height: var(--tap, 44px); }
	}
	.viewport.is-editing { cursor: crosshair; }
	.canvas-transform { width: min(94%, 64rem); max-height: 94%; transform-origin: center center; transition: transform 40ms linear; border-radius: var(--r-lg); overflow: hidden; box-shadow: var(--elevation-overlay); }
	.atlas-canvas { aspect-ratio: var(--atlas-ratio); width: min(94cqw, calc(94cqh * var(--atlas-ratio)), 64rem); }
	.atlas-body .viewport { container-type: size; }
	.atlas-body { grid-template-columns: minmax(16rem, 18rem) minmax(0, 1fr); }
	.atlas-body .map-stage { grid-column: 2; grid-row: 1; }
	.atlas-body.has-landmark .atlas-sidebar { display: none; }
	.atlas-body .map-inspector { grid-column: 1; grid-row: 1; width: auto; border-right: 1px solid var(--border-secondary); border-left: none; }
	.atlas-body .sidebar-head h3, .atlas-body .inspector-section h3 { font: var(--weight-medium) 1.6rem/1.2 var(--font-display); }
	.atlas-caption { color: var(--text-muted); padding: 0 20px 16px; font-size: var(--fs-13); text-align: center; max-height: 6em; overflow: auto; }
	.atlas-sidebar { display: grid; grid-template-rows: max-content minmax(0, 1fr); min-height: 0; gap: var(--space-2); overflow: hidden; }
	.atlas-results { align-content: start; min-height: 0; overflow-y: auto; }
	.atlas-ring { fill: none; stroke: var(--text-accent); stroke-width: 2; }
	.map-svg { display: block; width: 100%; height: 100%; }
	.map-backdrop { fill: var(--bg-secondary); }
	.grid-line-minor { stroke: var(--border-secondary); }
	.grid-line-major { stroke: var(--border-primary); }
	.compass-watermark { stroke: var(--text-faint); fill: var(--accent-soft); opacity: 0.7; }
	.compass-watermark text { fill: var(--text-muted); stroke: none; font-family: var(--font-display); font-weight: var(--weight-medium); }
	.draft-outline { stroke: var(--text-accent); }
	.draft-vertex { fill: var(--text-accent); stroke: var(--bg-primary); stroke-width: 2; }
	.map-pin, .map-token, .map-region, .atlas-pin { cursor: pointer; }
	.pin-halo { fill: var(--accent-soft); transition: opacity var(--dur-1) var(--ease-out); }
	.pin-core, .token-core { stroke: var(--bg-primary); }
	.is-selected .pin-core, .is-selected .token-core { stroke: var(--text-primary); stroke-width: 4; }
	.pin-beacon { fill: var(--success-soft); stroke: var(--success); stroke-width: 2.5; }
	.pin-count circle { fill: var(--bg-elevated); stroke: var(--text-accent); stroke-width: 2; }
	.pin-count text { fill: var(--text-primary); font-family: var(--font-ui); font-weight: var(--weight-strong); font-variant-numeric: tabular-nums; pointer-events: none; }
	.is-player-place .pin-count circle { stroke: var(--success); }

	.atlas-dot { fill: var(--bg-elevated); stroke: var(--text-accent); transition: transform var(--dur-1) var(--ease-out); }
	.atlas-pin.is-matched .atlas-dot { fill: var(--text-accent); stroke: var(--bg-primary); }
	.atlas-pin.is-current .atlas-dot { fill: var(--success); stroke: var(--bg-primary); }
	.atlas-pin.is-selected .atlas-dot { stroke: var(--text-primary); stroke-width: 2.5; }
	.atlas-label { opacity: 0; transition: opacity var(--dur-1) var(--ease-out); }
	.atlas-label.is-always-visible, .atlas-pin:hover .atlas-label, .atlas-pin:focus-visible .atlas-label { opacity: 1; }
	.atlas-beacon { fill: var(--success-soft); stroke: var(--success); stroke-width: 1.5; animation: atlas-pulse 2s var(--ease-in-out) infinite; }
	@keyframes atlas-pulse { 50% { opacity: 0.35; } }
	@media (prefers-reduced-motion: reduce) { .atlas-beacon { animation: none; } }

	.svg-label { fill: var(--text-primary); font-family: var(--font-ui); font-weight: var(--weight-medium); paint-order: stroke; stroke: var(--bg-primary); stroke-width: 4px; stroke-linejoin: round; pointer-events: none; }

	/* Sits above the zoom controls, clear of a thumb on them, and wraps rather than running off a 390px screen. */
	.centre-caption { position: absolute; right: var(--space-4); bottom: calc(var(--space-4) + 3.5rem); max-width: min(22rem, calc(100% - 2 * var(--space-4))); margin: 0; padding: var(--space-1) var(--space-3); border-radius: var(--r-md); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); color: var(--text-primary); font-size: var(--fs-13); line-height: var(--lh-ui); overflow-wrap: anywhere; pointer-events: none; }
	.zoom-controls { position: absolute; right: var(--space-4); bottom: var(--space-4); display: flex; align-items: center; gap: var(--space-1); padding: 4px; border-radius: var(--r-lg); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); }
	.zoom-readout { min-width: 3rem; text-align: center; color: var(--text-secondary); font-size: var(--fs-12); font-variant-numeric: tabular-nums; }
	.stage-overlay { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
	.empty-canvas-hint { position: absolute; bottom: var(--space-4); left: var(--space-4); max-width: 24rem; padding: var(--space-3) var(--space-4); border-radius: var(--r-lg); background: var(--bg-elevated); box-shadow: var(--elevation-overlay); color: var(--text-secondary); font-size: var(--fs-13); }
	.empty-canvas-hint p { margin: 0; }

	.map-inspector { width: 19rem; padding: var(--space-4); overflow-y: auto; border-left: var(--border-w) solid var(--border-secondary); background: var(--bg-secondary); }
	.inspector-section { display: grid; gap: var(--space-3); }
	.inspector-section h3 { margin: 0; color: var(--text-primary); font: var(--weight-medium) var(--fs-16) / var(--lh-tight) var(--font-display); }
	.inspector-section h4 { margin: 0; color: var(--text-secondary); font: var(--weight-strong) var(--fs-12) / var(--lh-tight) var(--font-ui); }
	.inspector-desc { margin: 0; color: var(--text-secondary); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.inspector-form { display: grid; gap: var(--space-3); }
	.atlas-block { display: grid; gap: var(--space-2); padding-top: var(--space-2); border-top: var(--border-w) solid var(--border-secondary); }
	.atlas-linked-item { display: grid; gap: var(--space-2); padding: var(--space-3); border-radius: var(--r-md); background: var(--bg-tertiary); }
	.atlas-linked-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
	.atlas-linked-name { color: var(--text-primary); font-size: var(--fs-13); font-weight: var(--weight-medium); }
	.field { display: grid; gap: 4px; min-width: 0; }
	.field-row { display: flex; gap: var(--space-3); }
	.color-input { width: 3rem; height: var(--control-h); padding: 2px; border-radius: var(--r-md); background: transparent; }
	.inspector-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); padding-top: var(--space-2); }
	.history-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: 4px 0; color: var(--text-secondary); font-size: var(--fs-12); }

	@media (max-width: 960px) {
		.map-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(20rem, 1fr) auto; overflow-y: auto; }
		.map-sidebar { border-right: 0; border-bottom: var(--border-w) solid var(--border-secondary); max-height: 14rem; }
		.atlas-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: clamp(19rem, 78vw, 30rem) minmax(18rem, 1fr); }
		.atlas-body .map-stage { grid-column: 1; grid-row: 1; }
		.atlas-body .map-inspector, .atlas-sidebar { grid-column: 1; grid-row: 2; max-height: none; border-right: none; }
		.atlas-body .small-atlas .atlas-label { font-size: 18px; stroke-width: 5px; }
		.atlas-caption { max-height: 4em; font-size: var(--fs-12); padding: 6px 16px; }
		.map-inspector { width: auto; border-left: 0; border-top: var(--border-w) solid var(--border-secondary); }
	}
</style>
