import { describe, expect, it } from 'vitest';
import { browserProjectionView, buildCampaignProjection, classifyProjectedThreads, enrichFactionEntities, FULL_CAST_ENTITY_LIMIT, mergeMembershipRows, selectProjectionEntities } from './projections';
import { frameStoryThreadIds } from '$lib/server/plotBrain/reconciler';

describe('campaign projections', () => {
	it('returns a bounded control-surface projection for long campaigns', () => {
		const entries = Array.from({ length: 200 }, (_, index) => ({
			id: `entry_${index}`,
			position: index,
			type: index % 2 === 0 ? 'user_action' : 'narration',
			content: `Entry ${index}`,
		}));

		const projection = buildCampaignProjection({
			story: {
				id: 'story_alpha',
				title: 'Long Campaign',
				serverVersion: 12,
				currentTurn: 10000,
				currentWorldTime: 'Year 12',
			},
			entries,
			entities: [{ id: 'entity_player', type: 'character', name: 'Aurion Belaerys', state: { relationship: 'self' } }],
			entryCount: 10000,
			entityCount: 500,
			eventCount: 1200,
			memoryNodeCount: 900,
			vaultStatus: {
				vaultPath: 'data/vaults/campaigns/story_alpha',
				fileCount: 3000,
				lastIndexedVersion: 12,
			},
			cacheStatus: {
				storyId: 'story_alpha',
				entryCount: 25,
				hitCount: 100,
				missCount: 10,
				tokenEstimate: 2000,
				byKind: [{ kind: 'rules_pack', entryCount: 2, hitCount: 10, missCount: 1, invalidatedCount: 0, tokenEstimate: 120 }],
				segments: [],
			},
		} as any, { entryLimit: 80 });

		expect(projection.mode).toBe('control_surface');
		expect(projection.entries).toHaveLength(80);
		expect(projection.entries[0].id).toBe('entry_120');
		expect(projection.counts.entries).toBe(10000);
		expect(projection.counts.entities).toBe(500);
			expect(projection.entities).toEqual([{ id: 'entity_player', type: 'character', name: 'Aurion Belaerys', state: { relationship: 'self' } }]);
		expect(projection.threads).toEqual([]);
		expect(projection.recentEvents).toEqual([]);
		expect(projection.cache.hitCount).toBe(100);
	});

	it('carries complete chapter arc and saga records for local control-surface reconciliation', () => {
		const projection = buildCampaignProjection({
			story: {
				id: 'story_alpha',
				title: 'Long Campaign',
				serverVersion: 12,
			},
			entries: [],
			threads: [{ id: 'thread_1', status: 'open', description: 'A claimant gathers support.' }],
			recentEvents: [{ id: 'event_1', status: 'scheduled', threadIds: ['thread_1'], title: 'A messenger rides' }],
			chapters: [{ id: 'chapter_1', storyId: 'story_alpha', number: 1, title: 'Gold Court' }],
			arcs: [{ id: 'arc_1', storyId: 'story_alpha', number: 1, title: 'Eastern Rise' }],
			sagas: [{ id: 'saga_1', storyId: 'story_alpha', number: 1, title: 'The Vermillion Court' }],
			entryCount: 0,
			entityCount: 500,
			eventCount: 1200,
			memoryNodeCount: 900,
			chapterCount: 1,
			arcCount: 1,
			sagaCount: 1,
			vaultStatus: {
				vaultPath: 'data/vaults/campaigns/story_alpha',
				fileCount: 3000,
				lastIndexedVersion: 12,
			},
			cacheStatus: {
				storyId: 'story_alpha',
				entryCount: 25,
				hitCount: 100,
				missCount: 10,
				tokenEstimate: 2000,
				byKind: [],
				segments: [],
			},
		} as any, { entryLimit: 80 });

		expect((projection as any).chapters).toEqual([{ id: 'chapter_1', storyId: 'story_alpha', number: 1, title: 'Gold Court' }]);
		expect(projection.threads).toEqual([{ id: 'thread_1', status: 'open', description: 'A claimant gathers support.' }]);
		expect(projection.recentEvents).toEqual([{ id: 'event_1', status: 'scheduled', threadIds: ['thread_1'], title: 'A messenger rides' }]);
		expect((projection as any).arcs).toEqual([{ id: 'arc_1', storyId: 'story_alpha', number: 1, title: 'Eastern Rise' }]);
		expect((projection as any).sagas).toEqual([{ id: 'saga_1', storyId: 'story_alpha', number: 1, title: 'The Vermillion Court' }]);
		expect((projection as any).counts.chapters).toBe(1);
		expect((projection as any).counts.arcs).toBe(1);
		expect((projection as any).counts.sagas).toBe(1);
	});

	it('projects scratch faction promotion metadata onto its linked entity', () => {
		const [entity] = enrichFactionEntities({
			entities: [{ id: 'remapped_entity', metadata: { scratchSeed: true }, state: {} }],
			factions: [{
				id: 'remapped_faction', entityId: 'remapped_entity', storyId: 'story_alpha', name: 'Promoted House',
				goals: [], resources: {}, memberEntityIds: [], territoryIds: [], pressure: 0,
				metadata: { currentStoryEvidence: true, worldSimEnabled: true, worldSimPromoted: true, factionType: 'feudal_house' },
				createdAt: new Date(), updatedAt: new Date(),
			} as any],
			memberships: [], resources: [], goals: [], projects: [],
		});

		expect(entity.metadata).toMatchObject({
			scratchSeed: true,
			currentStoryEvidence: true,
			worldSimEnabled: true,
			worldSimPromoted: true,
			factionType: 'feudal_house',
		});
	});

	it('uses membership records over stale base members after a removal', () => {
		const [entity] = enrichFactionEntities({
			entities: [],
			factions: [{ id: 'guild', storyId: 'story_alpha', name: 'Guild', goals: [], resources: {}, memberEntityIds: ['retired'], territoryIds: [], pressure: 0, metadata: {}, createdAt: new Date(), updatedAt: new Date() } as any],
			memberships: [{ id: 'membership', factionId: 'guild', entityId: 'retired', status: 'inactive', visibility: 'player_known' } as any],
			resources: [], goals: [], projects: [],
		});
		expect((entity.state as Record<string, unknown>).knownMembers).toEqual([]);
	});

	it('keeps a faction with no entity row GM-only unless the faction row marks it player-visible', () => {
		const project = (faction: Record<string, unknown>, entities: Array<Record<string, unknown>> = []) => enrichFactionEntities({
			entities,
			factions: [{ id: 'guild', entityId: null, storyId: 'story_alpha', name: 'Guild', goals: [], resources: {}, memberEntityIds: [], territoryIds: [], pressure: 0, metadata: {}, createdAt: new Date(), updatedAt: new Date(), ...faction } as any],
			memberships: [], resources: [], goals: [], projects: [],
		}).find((row) => row.id === 'guild' || row.id === 'entity_guild');

		expect(project({})).toMatchObject({ id: 'guild', type: 'faction', visibility: 'gm' });
		expect(project({ metadata: { visibility: 'player_known' } })).toMatchObject({ visibility: 'player_known' });
		expect(project({ metadata: { visibility: 'secret' } })).toMatchObject({ visibility: 'secret' });
		expect(project({ metadata: { visibility: 'everyone' } })).toMatchObject({ visibility: 'gm' });
		// A faction whose record points at its leader character gets its own row, not the character's visibility.
		expect(project({ entityId: 'char_leader' }, [{ id: 'char_leader', type: 'character', name: 'Leader', visibility: 'player_known' }])).toMatchObject({ id: 'guild', visibility: 'gm' });
		// A faction with its own entity row keeps that row's visibility.
		expect(project({ entityId: 'entity_guild' }, [{ id: 'entity_guild', type: 'faction', name: 'Guild', visibility: 'public', state: {}, metadata: {} }])).toMatchObject({ id: 'entity_guild', visibility: 'public' });
	});

	it('adds the separately read leader memberships to the bounded window, each row once', () => {
		const window = [{ id: 'm1', entityId: 'a' }, { id: 'm2', entityId: 'b' }];
		expect(mergeMembershipRows(window, [{ id: 'm2', entityId: 'b' }, { id: 'm9', entityId: 'hidden' }]).map((row) => row.id)).toEqual(['m1', 'm2', 'm9']);
		// The secret leader row that fell outside the window now hides the saved leader.
		const [entity] = enrichFactionEntities({
			entities: [{ id: 'entity_guild', type: 'faction', name: 'Guild', state: {}, metadata: {} }],
			factions: [{ id: 'guild', entityId: 'entity_guild', storyId: 'story_alpha', name: 'Guild', goals: [], resources: {}, memberEntityIds: [], territoryIds: [], pressure: 0, metadata: { leaderEntityId: 'char_hidden' }, createdAt: new Date(), updatedAt: new Date() } as any],
			memberships: mergeMembershipRows(
				[{ id: 'm1', factionId: 'guild', entityId: 'char_other', role: 'member', status: 'active', visibility: 'player_known' }],
				[{ id: 'm9', factionId: 'guild', entityId: 'char_hidden', role: 'member', status: 'active', visibility: 'secret' }],
			) as any,
			resources: [], goals: [], projects: [],
			leaderNames: new Map([['char_hidden', 'Hidden Hand']]),
		});
		expect(entity.state).not.toHaveProperty('leaderName');
		expect(entity.state).not.toHaveProperty('leaderEntityId');
		expect((entity.state as Record<string, unknown>).knownMembers).toEqual(['char_other']);
	});

	it('projects automatic role and culture tags as passive until explicitly promoted', () => {
		const [entity] = enrichFactionEntities({
			entities: [],
			factions: [{
				id: 'faction_tag_valyrian', entityId: null, storyId: 'story_alpha', name: 'Valyrian',
				goals: ['spread Valyrian influence'], resources: {}, memberEntityIds: ['pc_aurion'], territoryIds: [], pressure: 90,
				metadata: { sourceType: 'character_faction_tag', currentStoryEvidence: true, worldSimEnabled: true, factionType: 'culture' },
				createdAt: new Date(), updatedAt: new Date(),
			} as any],
			memberships: [], resources: [], goals: [], projects: [],
		});

		expect(entity.metadata).toMatchObject({ sourceType: 'character_faction_tag' });
		expect((entity.state as Record<string, unknown>).operational).toBe(false);
	});

	it('does not preserve stale entity-only faction promotion metadata', () => {
		const [entity] = enrichFactionEntities({
			entities: [{
				id: 'remapped_entity', state: {},
				metadata: { scratchSeed: true, currentStoryEvidence: true, worldSimEnabled: true, factionType: 'feudal_house' },
			}],
			factions: [{
				id: 'remapped_faction', entityId: 'remapped_entity', storyId: 'story_alpha', name: 'Passive House',
				goals: [], resources: {}, memberEntityIds: [], territoryIds: [], pressure: 0, metadata: {},
				createdAt: new Date(), updatedAt: new Date(),
			} as any],
			memberships: [], resources: [], goals: [], projects: [],
		});

		expect(entity.metadata).toMatchObject({ scratchSeed: true });
		expect((entity.metadata as Record<string, unknown>).currentStoryEvidence).toBeUndefined();
		expect((entity.metadata as Record<string, unknown>).worldSimEnabled).toBeUndefined();
		expect((entity.metadata as Record<string, unknown>).factionType).toBeUndefined();
	});

	describe('entity window', () => {
		// A story shaped like a long campaign: locations and items outnumber the cast and are updated more recently.
		const bigStoryEntities = () => [
			...Array.from({ length: 376 }, (_, index) => ({ id: `location_${index}`, type: 'location', name: `Location ${index}` })),
			...Array.from({ length: 338 }, (_, index) => ({ id: `item_${index}`, type: 'item', name: `Item ${index}` })),
			...Array.from({ length: 181 }, (_, index) => ({ id: `character_${index}`, type: 'character', name: `Character ${index}` })),
			...Array.from({ length: 28 }, (_, index) => ({ id: `faction_${index}`, type: 'faction', name: `Faction ${index}` })),
		];
		const baseInput = (entities: Array<Record<string, unknown>>) => ({
			story: { id: 'story_alpha', title: 'Long Campaign', serverVersion: 1 },
			entries: [], chapters: [], arcs: [], sagas: [], entities,
			entryCount: 0, entityCount: entities.length, eventCount: 0, memoryNodeCount: 0, chapterCount: 0, arcCount: 0, sagaCount: 0,
			vaultStatus: { vaultPath: 'data/vaults/campaigns/story_alpha', fileCount: 0, lastIndexedVersion: 1 },
			cacheStatus: { storyId: 'story_alpha', entryCount: 0, hitCount: 0, missCount: 0, tokenEstimate: 0, byKind: [], segments: [] },
		}) as any;
		const countByType = (rows: Array<Record<string, unknown>>) => rows.reduce<Record<string, number>>((counts, row) => {
			counts[String(row.type)] = (counts[String(row.type)] ?? 0) + 1;
			return counts;
		}, {});

		it('keeps the first 200 entities of any type by default, as the turn pipeline expects', () => {
			const entities = bigStoryEntities();
			const projection = buildCampaignProjection(baseInput(entities));

			expect(projection.entities).toEqual(entities.slice(0, 200));
			expect(countByType(projection.entities)).toEqual({ location: 200 });
			expect(buildCampaignProjection(baseInput(entities), { entityLimit: 50 }).entities).toEqual(entities.slice(0, 50));
			expect(buildCampaignProjection(baseInput(entities), { includeFullCast: false }).entities).toEqual(entities.slice(0, 200));
		});

		it('returns every character and faction plus the bounded other entities when the full cast is requested', () => {
			const projection = buildCampaignProjection(baseInput(bigStoryEntities()), { includeFullCast: true });

			expect(countByType(projection.entities)).toEqual({ location: 200, character: 181, faction: 28 });
			expect(projection.counts.entities).toBe(923);
		});

		it('applies the entity limit to non-cast types only and drops repeated ids', () => {
			const entities = bigStoryEntities();
			const projection = buildCampaignProjection(baseInput([...entities, ...entities.slice(-40)]), { includeFullCast: true, entityLimit: 30 });

			expect(countByType(projection.entities)).toEqual({ location: 30, character: 181, faction: 28 });
			expect(new Set(projection.entities.map((row) => row.id)).size).toBe(projection.entities.length);
		});

		it('bounds the full cast and still returns nothing when entities are switched off', () => {
			const crowd = Array.from({ length: FULL_CAST_ENTITY_LIMIT + 50 }, (_, index) => ({ id: `character_${index}`, type: 'character', name: `Character ${index}` }));

			expect(selectProjectionEntities(crowd, { entityLimit: 200, includeFullCast: true })).toHaveLength(FULL_CAST_ENTITY_LIMIT);
			expect(buildCampaignProjection(baseInput(bigStoryEntities()), { includeFullCast: true, entityLimit: 0 }).entities).toEqual([]);
		});
	});

	describe('faction leader', () => {
		const factionRow = (overrides: Record<string, unknown> = {}) => ({
			id: 'faction_tigers', entityId: 'entity_tigers', storyId: 'story_alpha', name: 'Tiger Cloaks',
			goals: [], resources: {}, memberEntityIds: [], territoryIds: [], pressure: 0, metadata: {},
			createdAt: new Date(), updatedAt: new Date(), ...overrides,
		}) as any;
		const enrich = (input: { entities?: Array<Record<string, unknown>>; faction?: Record<string, unknown>; memberships?: any[]; leaderNames?: Map<string, string> }) => {
			const rows = enrichFactionEntities({
				entities: input.entities ?? [{ id: 'entity_tigers', type: 'faction', name: 'Tiger Cloaks', state: {}, metadata: {} }],
				factions: [factionRow(input.faction)],
				memberships: input.memberships ?? [], resources: [], goals: [], projects: [],
				leaderNames: input.leaderNames,
			});
			return rows.find((row) => row.type === 'faction')?.state as Record<string, unknown>;
		};

		it('projects the saved leader with the name of a character in the entity window', () => {
			const state = enrich({
				entities: [
					{ id: 'entity_tigers', type: 'faction', name: 'Tiger Cloaks', state: {}, metadata: {} },
					{ id: 'char_malaquo', type: 'character', name: 'Malaquo Maegyr', state: {}, metadata: {} },
				],
				faction: { metadata: { leaderEntityId: 'char_malaquo' } },
			});

			expect(state).toMatchObject({ leaderEntityId: 'char_malaquo', leaderName: 'Malaquo Maegyr' });
		});

		it('resolves a leader outside the entity window from the looked-up names', () => {
			const state = enrich({
				faction: { metadata: { leaderEntityId: 'char_malaquo' } },
				leaderNames: new Map([['char_malaquo', 'Malaquo Maegyr']]),
			});

			expect(state).toMatchObject({ leaderEntityId: 'char_malaquo', leaderName: 'Malaquo Maegyr' });
		});

		it('prefers an active leader membership over the saved leader', () => {
			const state = enrich({
				faction: { metadata: { leaderEntityId: 'char_old' } },
				memberships: [
					{ id: 'm1', factionId: 'faction_tigers', entityId: 'char_retired', role: 'leader', status: 'inactive', visibility: 'player_known' },
					{ id: 'm2', factionId: 'faction_tigers', entityId: 'char_new', role: 'leader', status: 'active', visibility: 'player_known' },
				],
				leaderNames: new Map([['char_old', 'Old Triarch'], ['char_new', 'New Triarch'], ['char_retired', 'Retired Triarch']]),
			});

			expect(state).toMatchObject({ leaderEntityId: 'char_new', leaderName: 'New Triarch' });
		});

		it('reads an older save whose faction record points at the leader character', () => {
			const rows = enrichFactionEntities({
				entities: [{ id: 'char_malaquo', type: 'character', name: 'Malaquo Maegyr', state: { isPresent: true }, metadata: {} }],
				factions: [factionRow({ entityId: 'char_malaquo' })],
				memberships: [], resources: [], goals: [], projects: [],
			});

			expect(rows.find((row) => row.id === 'char_malaquo')).toMatchObject({ type: 'character', name: 'Malaquo Maegyr' });
			expect(rows.find((row) => row.id === 'faction_tigers')?.state).toMatchObject({ leaderEntityId: 'char_malaquo', leaderName: 'Malaquo Maegyr' });
		});

		it('leaves the leader out when none is known, when the membership is secret, and never keeps a stale name', () => {
			const none = enrich({ entities: [{ id: 'entity_tigers', type: 'faction', name: 'Tiger Cloaks', state: { leaderName: 'Stale Name', leaderEntityId: 'char_stale' }, metadata: {} }] });
			expect(none).not.toHaveProperty('leaderName');
			expect(none).not.toHaveProperty('leaderEntityId');

			const secret = enrich({
				faction: { metadata: { leaderEntityId: 'char_hidden' } },
				memberships: [{ id: 'm1', factionId: 'faction_tigers', entityId: 'char_hidden', role: 'leader', status: 'active', visibility: 'secret' }],
				leaderNames: new Map([['char_hidden', 'Hidden Hand']]),
			});
			expect(secret).not.toHaveProperty('leaderName');
			expect(secret).not.toHaveProperty('leaderEntityId');

			const unnamed = enrich({ faction: { metadata: { leaderEntityId: 'char_missing' } } });
			expect(unnamed.leaderEntityId).toBe('char_missing');
			expect(unnamed).not.toHaveProperty('leaderName');
		});
	});

	it('tags scheme-linked and Director plot-card threads so player views can leave them out', () => {
		const storyMetadata = {
			plotBrain: {
				lastFrame: {
					id: 'frame_1',
					storyId: 'story_alpha',
					plotCards: [
						{ id: 'card_crown', title: 'Crown the dragon', logline: 'Torren is revealed as Aegon.', visibility: 'secret' },
						{ id: 'card_custom', storyThreadId: 'thread_custom', title: 'Iron Bank debt', logline: 'The bank calls in its loan.' },
						{ id: 'card_poison', title: 'Poisoned cup', logline: 'Pressure on the poisoner.', sourceRefs: [{ sourceType: 'thread', sourceId: 'thread_poison' }] },
					],
				},
			},
		};
		const [crownThreadId] = frameStoryThreadIds('story_alpha', storyMetadata.plotBrain.lastFrame);
		const threads = classifyProjectedThreads({
			storyId: 'story_alpha',
			storyMetadata,
			schemeNodes: [
				{ id: 'mem_scheme_scheme_secret', visibility: 'secret' },
				{ id: 'mem_scheme_scheme_known', visibility: 'player_known' },
			],
			threads: [
				{ id: 'scheme_secret', description: 'Varys: crown Aegon\nWin the Golden Company', status: 'open' },
				{ id: 'scheme_known', description: 'Lord Tywin: hold the Riverlands', status: 'open' },
				{ id: crownThreadId, description: 'Crown the dragon: Torren is revealed as Aegon.\nGoal: crown Aegon', status: 'open' },
				{ id: 'thread_custom', description: 'Iron Bank debt: The bank calls in its loan.', status: 'open' },
				{ id: 'thread_poison', description: 'Who poisoned the cup at the feast?', status: 'open' },
				{ id: 'thread_plain', description: 'Find a ship to Pentos.', status: 'open' },
			],
		});
		const byId = new Map(threads.map((thread) => [thread.id, thread]));

		expect(crownThreadId.startsWith('plot_thread_')).toBe(true);
		expect(byId.get('scheme_secret')).toMatchObject({ source: 'scheme', visibility: 'secret' });
		expect(byId.get('scheme_known')).toMatchObject({ source: 'scheme', visibility: 'player_known' });
		expect(byId.get(crownThreadId)).toMatchObject({ source: 'plot_card', visibility: 'gm' });
		expect(byId.get('thread_custom')).toMatchObject({ source: 'plot_card', visibility: 'gm' });
		// A plot card that builds on an existing narrative thread leaves that thread's own text player-facing.
		expect(byId.get('thread_poison')).toMatchObject({ source: 'story', visibility: 'player_known' });
		expect(byId.get('thread_plain')).toMatchObject({ source: 'story', visibility: 'player_known', description: 'Find a ship to Pentos.' });
	});
});

describe('browser projection view', () => {
	it('leaves out only fields the browser never reads and keeps everything it shows', () => {
		const full = buildCampaignProjection({
			story: { id: 'story', metadata: { campaignState: { milestone: 'kept' }, plotBrain: { lastFrameId: 'f1' }, campaignStateReviewHistory: [1], campaignStateRemovalHistory: [2], factionWorkflow: { big: true } } },
			entries: [{ id: 'e1', content: 'Narration', metadata: { clientTurnId: 'turn1', contextReceipt: { selection: {} }, gmTurnReceipt: { tools: [] }, dueEventCandidates: [1], engineCache: {}, wikiContextCitations: [], retrievedMemoryIds: ['m'], generationTimings: {} } }],
			entities: [{ id: 'c1', name: 'Mira', sourceEntryIds: ['e1'], sourceEventIds: ['ev'], sourcePatchIds: ['p'], state: { bio: 'Kept', eventMemory: [1], portrait: 'data:image/png;base64,x' }, metadata: { entityResolver: {}, localAliases: ['M'] } }],
			chapters: [{ id: 'ch1', number: 1, sceneOutcome: 'Summary', sourceEntryIds: ['e1'], sourceEventIds: ['ev'], metadata: { entryCount: 3, sourceAccounts: [1], completion: {}, openThreads: ['t'] } }],
			arcs: [{ id: 'a1', number: 1, sourceEventIds: ['ev'], metadata: { characterArcs: [{ name: 'Mira' }], keyPlotPoints: ['k'], sourceAccounts: [1], sourceEntryIds: ['e1'] } }],
			sagas: [{ id: 's1', number: 1, sourceEventIds: ['ev'], metadata: { sourceEntryIds: ['e1'], startArcNumber: 1 } }],
			entryCount: 1, entityCount: 1, eventCount: 0, memoryNodeCount: 0,
		} as never);
		const view = browserProjectionView(full) as unknown as Record<string, any>;
		expect(view.story.metadata).toEqual({ campaignState: { milestone: 'kept' }, plotBrain: { lastFrameId: 'f1' } });
		expect(view.entries[0].metadata).toEqual({ clientTurnId: 'turn1', contextReceipt: { selection: {} }, gmTurnReceipt: { tools: [] } });
		expect(view.entities[0]).toEqual({ id: 'c1', name: 'Mira', sourceEntryIds: ['e1'], state: { bio: 'Kept', portrait: 'data:image/png;base64,x' }, metadata: { localAliases: ['M'] } });
		expect(view.chapters[0]).toEqual({ id: 'ch1', number: 1, sceneOutcome: 'Summary', sourceEntryIds: ['e1'], metadata: { entryCount: 3, openThreads: ['t'] } });
		expect(view.arcs[0]).toEqual({ id: 'a1', number: 1, metadata: { characterArcs: [{ name: 'Mira' }], keyPlotPoints: ['k'] } });
		expect(view.sagas[0]).toEqual({ id: 's1', number: 1, metadata: { startArcNumber: 1 } });
		// The full projection is untouched for every other caller.
		expect((full.entries[0] as any).metadata.dueEventCandidates).toEqual([1]);
		expect((full.arcs[0] as any).metadata.sourceAccounts).toEqual([1]);
	});
});
