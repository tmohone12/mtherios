import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
 sync: vi.fn(async (_job: { serverVersion: number }, _tx: unknown) => 'vault-job'),
 story: {} as any,
 factions: [] as any[],
 resources: [] as any[],
 events: [] as any[],
 projects: [] as any[],
 db: null as any,
}));

vi.mock('$lib/server/jobs/outbox', async importOriginal => ({
 ...await importOriginal<typeof import('$lib/server/jobs/outbox')>(),
 enqueueStoryVaultSyncJob: state.sync,
}));

vi.mock('$lib/server/db/client', () => {
 const rowsFor = (table: any) => {
  const name = table?.[Symbol.for('drizzle:Name')];
  if (name === 'stories') return [{ ...state.story }];
  if (name === 'factions') return state.factions.map(row => ({ ...row }));
  if (name === 'faction_resources') return state.resources.map(row => ({ ...row }));
  if (name === 'story_events') return state.events.map(row => ({ ...row }));
  if (name === 'faction_projects') return state.projects.map(row => ({ ...row }));
  return [];
 };
 const query = (table: any): any => {
  const chain: any = {
   then: (resolve: any, reject: any) => Promise.resolve(rowsFor(table)).then(resolve, reject),
  };
  for (const method of ['from', 'where', 'orderBy', 'limit', 'for']) chain[method] = () => chain;
  return chain;
 };
 const db: any = {
  execute: async () => [{ acquired: true }],
  select: () => ({ from: (table: any) => query(table) }),
  update: (table: any) => ({
   set: (value: any) => ({
    where: async () => {
     const name = table?.[Symbol.for('drizzle:Name')];
     if (name === 'stories') state.story = { ...state.story, ...value };
    },
   }),
  }),
  insert: () => ({
   values: () => ({ onConflictDoNothing: async () => {}, onConflictDoUpdate: async () => {} }),
  }),
  transaction: async (work: any) => work(db),
 };
 state.db = db;
 return { getDb: () => db };
});

import { advanceNegotiation, initializeNegotiation } from './workflow';

const config = {
 supplierId: 'supplier', recipientId: 'recipient',
 supplierResourceId: 'supplier_grain', recipientResourceId: 'recipient_grain',
 locationId: 'granary', deliveryDays: 2, maxTollDays: 10,
 authoritySourceId: 'authority', routeSourceId: 'route', blocked: false,
};

const adapter = {
 plan: async ({ actorPacket }: any) => [{
  kind: 'offer', terms: { grain: 10, tollDays: 5 }, sourceIds: [actorPacket.actor.id],
 }],
 decide: async (input: any) => ({
  optionId: 'offer_0', confidence: 0.95, model: 'test-model',
  sourceIds: [input.evidence.actor.id],
 }),
};

beforeEach(() => {
 state.sync.mockClear();
 state.story = {
  id: 'story-1', currentTurn: 1, currentWorldTime: 'Day 1', serverVersion: 1, metadata: {},
 };
 state.factions = [
  { id: 'supplier', storyId: 'story-1', name: 'Supplier League', goals: ['Offer fair relief'] },
  { id: 'recipient', storyId: 'story-1', name: 'Recipient Regency', goals: ['Receive lawful relief'] },
 ];
 state.resources = [
  { id: 'supplier_grain', storyId: 'story-1', factionId: 'supplier', kind: 'grain', status: 'available', amount: 100, metadata: {} },
  { id: 'recipient_grain', storyId: 'story-1', factionId: 'recipient', kind: 'grain', status: 'available', amount: 10, metadata: {} },
 ];
 state.events = [
  { id: 'authority', storyId: 'story-1', status: 'committed', metadata: { tollAuthority: { factionId: 'recipient', maxDays: 10 } } },
  { id: 'route', storyId: 'story-1', status: 'committed', metadata: { deliveryRoute: { locationId: 'granary', blocked: false } } },
 ];
 state.projects = [];
});

describe('faction negotiation story vault sync', () => {
 it('enqueues a vault sync in the initialization transaction', async () => {
  await expect(initializeNegotiation('story-1', config)).resolves.toEqual({ status: 'initialized', revision: 0 });
  expect(state.story.serverVersion).toBe(2);
  expect(state.sync).toHaveBeenCalledTimes(1);
  expect(state.sync).toHaveBeenCalledWith({ storyId: 'story-1', serverVersion: 2, reason: 'faction-workflow' }, state.db);
 });

 it('enqueues a vault sync for the negotiation step transaction', async () => {
  await initializeNegotiation('story-1', config);
  state.sync.mockClear();

  await expect(advanceNegotiation('story-1', 'offer', adapter as any)).resolves.toMatchObject({ status: 'offer' });
  expect(state.story.serverVersion).toBe(3);
  expect(state.sync).toHaveBeenCalledTimes(1);
  expect(state.sync).toHaveBeenCalledWith({ storyId: 'story-1', serverVersion: 3, reason: 'faction-workflow' }, state.db);
 });

 it('enqueues vault syncs for both story bumps when legacy rotation yields to a project', async () => {
  await initializeNegotiation('story-1', config);
  state.story.metadata = {
   ...state.story.metadata,
   factionWorkflow: { ...state.story.metadata.factionWorkflow, reliefLegacyLastReviewSequence: 0 },
  };
  const negotiation = state.story.metadata.factionWorkflow.negotiation;
  state.projects = [{
   id: 'relief-project-1', storyId: 'story-1', factionId: 'supplier', status: 'active',
   metadata: {
    reliefAdapter: {
     version: 2, kind: 'relief', config, lastReviewSequence: 5, authoringFingerprint: 'project',
     state: { ...negotiation, scope: 'persistent-relief-v2' },
    },
   },
  }];
  state.sync.mockClear();

  await expect(advanceNegotiation('story-1', 'offer', adapter as any)).resolves.toMatchObject({ status: 'offer' });
  expect(state.sync.mock.calls.map(call => call[0].serverVersion)).toEqual([3, 4]);
  for (const call of state.sync.mock.calls) {
   expect(call[0]).toMatchObject({ storyId: 'story-1', reason: 'faction-workflow' });
   expect(call[1]).toBe(state.db);
  }
 });
});
