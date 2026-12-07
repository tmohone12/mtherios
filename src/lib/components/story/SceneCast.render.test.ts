import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import { story } from '$lib/stores/story.svelte';
import { settings } from '$lib/stores/settings.svelte';
import { storyUi } from '$lib/stores/storyUi.svelte';
import type { Character, Location, Story, StoryEntry } from '$lib/types';
import type { CampaignProjection } from '$lib/contracts/engine';
import { entityVisibilityIndex } from './world/playerVisibility';
import { releaseSpeakerPortraitUrls, speakerPortraitLookup } from './sceneCast';
import SceneCast from './SceneCast.svelte';
import StoryView from './StoryView.svelte';
import WorldSheet from './WorldSheet.svelte';

// Server render of the first paint (no effects run), in the style of WorldPanel.render.test.ts.
// The reader is a player-facing surface: these markers must never reach it through a name or a face.
const HIDDEN_MARKERS = ['GM_ONLY_NPC', 'SECRET_NPC', 'INDEXED_SECRET', 'Varro', 'gm-face.png', 'secret-face.png', 'indexed-face.png', 'varro-face.png'];

const character = (overrides: Partial<Character>): Character => ({
	id: 'npc', storyId: 'story_local', branchId: null, name: 'Mira', description: null, traits: [], relationship: 'ally', status: 'active',
	metadata: {}, visualDescriptors: {}, portrait: null, ...overrides,
}) as Character;

const entry = (overrides: Partial<StoryEntry>): StoryEntry => ({
	id: 'entry', storyId: 'story_local', type: 'narration', content: '', parentId: null, position: 1, createdAt: 1, metadata: null, branchId: null, ...overrides,
}) as StoryEntry;

function seedStory() {
	story.currentStory = {
		id: 'story_local', serverStoryId: 'story_server', shelfId: 'shelf', title: 'Test story', description: null, genre: null, templateId: null,
		mode: 'adventure', createdAt: 1, updatedAt: 1, settings: null, memoryConfig: null, retryState: null, meters: [],
	} as unknown as Story;
	story.characters = [
		character({ id: 'pc', name: 'Torren Sand', relationship: 'self', metadata: { canonicalVisibility: 'player_known' } }),
		character({ id: 'mira', name: 'Mira', metadata: { canonicalVisibility: 'player_known', isPresent: true }, portrait: '/api/assets/portraits/mira.png' }),
		character({ id: 'brom', name: 'Brom Tarn', metadata: { canonicalVisibility: 'public', isPresent: true } }),
		character({ id: 'away', name: 'Odette', metadata: { canonicalVisibility: 'public', isPresent: false }, portrait: '/api/assets/portraits/odette.png' }),
		// Present, but the player is not allowed to know them.
		character({ id: 'npc_gm', name: 'GM_ONLY_NPC', metadata: { canonicalVisibility: 'gm', isPresent: true }, portrait: '/api/assets/portraits/gm-face.png' }),
		character({ id: 'npc_secret', name: 'SECRET_NPC', metadata: { canonicalVisibility: 'secret', isPresent: true }, portrait: '/api/assets/portraits/secret-face.png' }),
		// Hidden, present, and named by the narrator in the prose below.
		character({ id: 'npc_varro', name: 'Varro Vane', metadata: { canonicalVisibility: 'secret', isPresent: true }, portrait: '/api/assets/portraits/varro-face.png' }),
		// Hidden only by the projected entity row, with no visibility of its own.
		character({ id: 'npc_indexed', name: 'INDEXED_SECRET', metadata: { isPresent: true }, portrait: '/api/assets/portraits/indexed-face.png' }),
	];
	story.locations = [{ id: 'loc', storyId: 'story_local', name: 'Dock', description: 'Wet planks.', visited: true, current: true, connections: [], metadata: null, branchId: null } as Location];
	story.campaignProjection = {
		mode: 'control_surface',
		story: { currentWorldTime: 'Day 3', serverVersion: 4, metadata: {} },
		entries: [], recentEvents: [], chapters: [], arcs: [], sagas: [], threads: [],
		entities: [{ id: 'npc_indexed', type: 'character', name: 'INDEXED_SECRET', visibility: 'secret' }],
		counts: { entries: 0, entities: 0, events: 0, memoryNodes: 0, chapters: 0, arcs: 0, sagas: 0 },
		vault: { fileCount: 0, lastIndexedVersion: 4, vaultPath: null, manifestHash: null, updatedAt: null },
		cache: { storyId: 'story_server', entryCount: 0, hitCount: 0, missCount: 0, tokenEstimate: 0, byKind: [], segments: [] },
	} as unknown as CampaignProjection;
	story.entries = [
		entry({ id: 'e1', type: 'user_action', content: '> I ask about the tide.', position: 1 }),
		entry({
			id: 'e2', position: 2,
			// The narrator named a hidden character in the prose; the face and the cast strip are what the reader withholds.
			content: 'Mira said, "The tide turns at dusk."\n\n"Then we wait," Brom Tarn answered.\n\nMira said, "Not long."\n\nVarro Vane said, "They are listening."\n\n"Agreed," Odette whispered.',
		}),
	];
}

describe('portraits in the story reader', () => {
	beforeEach(() => {
		seedStory();
		settings.uiSettings.storyPortraits = true;
	});
	afterEach(() => {
		story.currentStory = null;
		story.characters = [];
		story.locations = [];
		story.entries = [];
		story.campaignProjection = null;
		settings.uiSettings.storyPortraits = true;
		storyUi.reset();
		releaseSpeakerPortraitUrls();
	});

	describe('In this scene strip', () => {
		it('shows the player and the present characters, a portrait where there is one and initials where there is not', () => {
			const { body } = render(SceneCast);
			expect(body).toContain('aria-label="In this scene"');
			// The player, by initials.
			expect(body).toMatch(/aria-label="Open Torren Sand, your character"/);
			expect(body).toMatch(/class="avatar-initials[^"]*" role="img" aria-label="Torren Sand">TS</);
			// A portrait: lazy, with alt text, in a box whose size is set before the image arrives.
			expect(body).toContain('aria-label="Open Mira"');
			expect(body).toMatch(/--avatar-size:\s*32px[^>]*>\s*(?:<!--[^>]*-->)*<img src="\/api\/assets\/portraits\/mira\.png" alt="Mira" loading="lazy"/);
			// No portrait: initials in the same shape.
			expect(body).toContain('aria-label="Open Brom Tarn"');
			expect(body).toMatch(/aria-label="Brom Tarn">BT</);
			// Present means in the scene now, not merely known.
			expect(body).not.toContain('Odette');
			expect(body.split('class="cast-member').length - 1).toBe(3);
		});

		it('takes a whole character for an initial when a name starts outside the basic plane', () => {
			story.characters = story.characters.map(row => row.id === 'brom' ? { ...row, name: '\u{1D510}ira \u{10428}enn' } : row);
			const { body } = render(SceneCast);
			expect(body).toContain('aria-label="\u{1D510}ira \u{10428}enn">\u{1D510}\u{10400}<');
		});

		it('leaves out a present character the player may not know: no name, no face', () => {
			const { body } = render(SceneCast);
			for (const marker of HIDDEN_MARKERS) expect(body).not.toContain(marker);
		});

		it('does not appear when nobody but the player is present', () => {
			story.characters = story.characters.filter(row => ['pc', 'away'].includes(row.id));
			expect(render(SceneCast).body).not.toContain('In this scene');
		});

		it('does not appear when only hidden characters are present', () => {
			story.characters = story.characters.filter(row => !['mira', 'brom'].includes(row.id));
			const { body } = render(SceneCast);
			expect(body).not.toContain('In this scene');
			for (const marker of HIDDEN_MARKERS) expect(body).not.toContain(marker);
		});

		it('offers Add portrait for a present character without one, through the existing portrait menu', () => {
			const { body } = render(SceneCast);
			// Other characters before the player: Brom has no portrait.
			expect(body).toMatch(/aria-label="Add a portrait for Brom Tarn"[^>]*aria-haspopup="menu"/);
			expect(body).toContain('Add portrait');
			// One offer at a time, and the menu is closed: nothing is generated without a tap.
			expect(body.split('aria-label="Add a portrait for').length - 1).toBe(1);
			expect(body).not.toContain('Generate portrait');
		});

		it('offers nothing once everyone present has a portrait', () => {
			story.characters = story.characters.map(row => ['pc', 'brom'].includes(row.id) ? { ...row, portrait: `/api/assets/portraits/${row.id}.png` } : row);
			const { body } = render(SceneCast);
			expect(body).toContain('In this scene');
			expect(body).not.toContain('Add portrait');
			expect(body).not.toContain('Add a portrait for');
		});

		it('is off with the Portraits in the story preference off', () => {
			settings.uiSettings.storyPortraits = false;
			const { body } = render(SceneCast);
			expect(body).not.toContain('In this scene');
			expect(body).not.toContain('Add portrait');
			expect(body).not.toContain('mira.png');
		});
	});

	describe('story transcript', () => {
		it('puts the strip after the newest passage and a portrait before each speaker\'s first line', () => {
			const { body } = render(StoryView);
			expect(body).toContain('aria-label="In this scene"');
			expect(body.indexOf('aria-label="In this scene"')).toBeGreaterThan(body.indexOf('Not long.'));
			// Mira speaks twice: one portrait, at her first line, with its size reserved.
			expect(body).toContain('<img src="/api/assets/portraits/mira.png" alt="Mira" width="28" height="28" loading="lazy" decoding="async"/></span>&#8288;<span class="dialogue" data-speaker="Mira" title="Mira">&ldquo;The tide turns at dusk.&rdquo;');
			expect(body.split('alt="Mira" width="28"').length - 1).toBe(1);
			// Brom has no portrait: initials. Odette is not in the scene but is known, so her line still has her face.
			expect(body).toContain('<span class="speaker-portrait" role="img" aria-label="Brom Tarn"><span class="speaker-initials" aria-hidden="true">BT</span></span>');
			expect(body).toContain('<img src="/api/assets/portraits/odette.png" alt="Odette" width="28"');
		});

		it('gives a hidden speaker no face and no attribution in the transcript', () => {
			const { body } = render(StoryView);
			// The narrator's own words stand; the reader adds nothing of its own about a hidden character.
			expect(body).toContain('<p>Varro Vane said, <span class="dialogue">&ldquo;They are listening.&rdquo;</span></p>');
			expect(body).not.toContain('data-speaker="Varro Vane"');
			expect(body).not.toContain('title="Varro Vane"');
			expect(body).not.toContain('aria-label="Varro Vane"');
			expect(body).not.toContain('alt="Varro Vane"');
			expect(body).not.toContain('Open Varro Vane');
			for (const marker of HIDDEN_MARKERS.filter(marker => marker !== 'Varro')) expect(body).not.toContain(marker);
		});

		it('never names a hidden character on a line that used only a first name they share', () => {
			// The hidden record comes first, so it used to claim the shared first name and put its full name in the title.
			story.characters = [
				character({ id: 'npc_voss', name: 'Mara Voss', metadata: { canonicalVisibility: 'secret', isPresent: true }, portrait: '/api/assets/portraits/voss-face.png' }),
				character({ id: 'venn', name: 'Mara Venn', metadata: { canonicalVisibility: 'player_known', isPresent: true }, portrait: '/api/assets/portraits/venn.png' }),
				...story.characters,
			];
			story.entries = [entry({ id: 'e3', position: 3, content: '"Run," Mara said.' })];
			for (const storyPortraits of [true, false]) {
				settings.uiSettings.storyPortraits = storyPortraits;
				const { body } = render(StoryView);
				expect(body).toContain('&ldquo;Run,&rdquo;');
				expect(body).not.toContain('Voss');
				expect(body).not.toContain('voss-face.png');
			}
		});

		it('is bare prose with the preference off', () => {
			settings.uiSettings.storyPortraits = false;
			const { body } = render(StoryView);
			expect(body).toContain('data-speaker="Mira"');
			expect(body).toContain('&ldquo;The tide turns at dusk.&rdquo;');
			expect(body).not.toContain('speaker-portrait');
			expect(body).not.toContain('In this scene');
			expect(body).not.toContain('Add portrait');
			expect(body).not.toContain('mira.png');
		});

		it('never copies an uploaded data: portrait into the passage', () => {
			const upload = `data:image/png;base64,${'QUJD'.repeat(500)}`;
			story.characters = story.characters.map(row => row.id === 'mira' ? { ...row, portrait: upload } : row);
			const { body } = render(StoryView);
			expect(body).toMatch(/<img src="blob:[^"]{1,160}" alt="Mira" width="28"/);
			// The strip holds the upload itself, once.
			expect(body.split(upload).length - 1).toBe(1);
		});

		it('frees the blob: addresses when the preference is off and when the reader goes away', () => {
			const revoke = vi.spyOn(URL, 'revokeObjectURL');
			try {
				const upload = `data:image/png;base64,${'QUJD'.repeat(500)}`;
				story.characters = story.characters.map(row => row.id === 'mira' ? { ...row, portrait: upload } : row);
				// A server render ends by destroying the component, as leaving the story does in the browser.
				const address = /<img src="(blob:[^"]+)" alt="Mira"/.exec(render(StoryView).body)?.[1];
				expect(address).toBeTruthy();
				expect(revoke).toHaveBeenCalledExactlyOnceWith(address);

				revoke.mockClear();
				const kept = speakerPortraitLookup(story.characters, entityVisibilityIndex(story.campaignProjection?.entities))('Mira');
				expect(kept).toMatch(/^blob:/);
				settings.uiSettings.storyPortraits = false;
				expect(render(StoryView).body).not.toContain('blob:');
				expect(revoke).toHaveBeenCalledWith(kept);
			} finally {
				revoke.mockRestore();
			}
		});
	});

	describe('the World panel Present list', () => {
		it('follows the record of where a character is, not a stale flag', () => {
			story.characters = story.characters.map(row => row.id === 'mira' ? { ...row, metadata: { ...row.metadata, currentLocation: 'Keep' } }
				: row.id === 'away' ? { ...row, metadata: { ...row.metadata, currentLocation: 'loc' } } : row);
			const { body } = render(WorldSheet, { props: { tab: 'scene' } });
			expect(body).toContain('aria-label="Open Odette"');
			expect(body).toContain('aria-label="Open Brom Tarn"');
			expect(body).not.toContain('aria-label="Open Mira"');
		});

		it('lists every active character the player knows while no current place is recorded, as it did before the strip', () => {
			story.locations = [];
			const { body } = render(WorldSheet, { props: { tab: 'scene' } });
			expect(body).toContain('aria-label="Open Odette"');
			expect(body).toContain('aria-label="Open Mira"');
			for (const marker of HIDDEN_MARKERS) expect(body).not.toContain(marker);
		});
	});

	describe('opening a character from the strip', () => {
		it('opens the World panel on that character, in the Player view', () => {
			storyUi.openWorld('player', 'scene', { characterId: 'mira' });
			const { body } = render(WorldSheet, { props: { tab: 'scene' } });
			expect(body).toContain('Back to Scene');
			expect(body).toMatch(/class="profile-name[^"]*">Mira</);
		});

		it('does not open a character the player may not know, even when asked by id', () => {
			storyUi.openWorld('player', 'scene', { characterId: 'npc_secret' });
			const { body } = render(WorldSheet, { props: { tab: 'scene' } });
			expect(body).not.toContain('Back to Scene');
			for (const marker of HIDDEN_MARKERS) expect(body).not.toContain(marker);
		});

		it('lists the same present characters in the World panel as in the strip', () => {
			const { body } = render(WorldSheet, { props: { tab: 'scene' } });
			expect(body).toContain('aria-label="Open Mira"');
			expect(body).toContain('aria-label="Open Brom Tarn"');
			expect(body).not.toContain('aria-label="Open Odette"');
			for (const marker of HIDDEN_MARKERS) expect(body).not.toContain(marker);
		});
	});
});
