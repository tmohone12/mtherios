/** A small original world that works without a model. Import with fresh record IDs. */
const keeper = 'salt_ysra';
const pilot = 'salt_orren';
const hero = 'salt_rowan';
const quay = 'salt_quay';
const lamp = 'salt_lantern';
const lane = 'salt_lane';
const bridge = 'salt_bridge';
const shelfId = 'shelf_salt_coast';
const storyId = 'story_salt_lantern';

const entries = [
	{
		id: 'salt_arrive', type: 'user_action', position: 0,
		content: 'I take a sounding beneath the old bridge and compare it with my chart.',
	},
	{
		id: 'salt_bell', type: 'narration', position: 1, parentId: 'salt_arrive',
		content: 'Your lead strikes a roof tile twelve fathoms down. When you haul it back into the boat, the tallow holds a sliver of blue glaze.\n\nOn the map your mother drew, there is a street here. On every chart since, there is only a warning about the current.\n\nOrren puts his oars across his knees. “Keep that scrap, Rowan. The council paid me good silver to say there was never a house out here.”',
	},
	{
		id: 'salt_promise', type: 'user_action', position: 2, parentId: 'salt_bell',
		content: 'I promise Orren I’ll leave his name off the chart. I take the tile to the lamp keeper.',
	},
	{
		id: 'salt_wick', type: 'narration', position: 3, parentId: 'salt_promise',
		content: 'At the far end of Lantern Quay, Ysra Vale has both hands in a bucket of seawater. She is washing the salt from a length of blackened wick.\n\nYsra nods toward the blue shard. “Keep the tile. What I need is the name of the street.”\n\nShe closes a brass shutter over the harbor light. Every window along the quay goes dark with it. “The lamp burns for places we’ve forgotten. Speak a name it knows and it will show you the way back.”',
	},
	{
		id: 'salt_name', type: 'user_action', position: 4, parentId: 'salt_wick',
		content: 'I unfold my mother’s chart and read the faded name aloud. “Bellweather Lane.”',
	},
	{
		id: 'salt_answer', type: 'narration', position: 5, parentId: 'salt_name',
		content: 'A line of gold runs out across the water. One by one, the lamps of a drowned street kindle beneath your feet.\n\nOrren comes up the steps two at a time. He has left his boat untied. “That last window. My sister used to leave a light there for me.”\n\nBehind the glass, a woman lifts a hand. She knocks three times. The sound comes from inside the brass lantern at your elbow.\n\nYsra draws a short breath. “I think she can hear us.”',
	},
];

const present = { present: true, currentLocation: 'Lantern Quay', locationId: quay };
const entities = [
	{ id: hero, type: 'character', name: 'Rowan', description: 'A coastal cartographer sailing by a chart inherited from their mother.',
		state: { ...present, portrait: '/journal/rowan.webp', rank: 'Cartographer', isProtagonist: true, relationship: 'self', traits: ['Observant', 'Curious'] } },
	{ id: keeper, type: 'character', name: 'Ysra Vale', description: 'Keeper of the salt lantern. She tends its wick with seawater and keeps a book of lost street names.',
		state: { ...present, portrait: '/journal/ysra.webp', role: 'Lamp keeper', rank: 'Keeper', traits: ['Precise', 'Guarded'] }, sourceEntryIds: ['salt_wick'] },
	{ id: pilot, type: 'character', name: 'Orren', description: 'An old ferryman who recognizes a window on Bellweather Lane. His sister lived in the last house.',
		state: { ...present, portrait: '/journal/orren.webp', role: 'Ferryman', rank: 'Ferryman', traits: ['Wary', 'Loyal'] }, sourceEntryIds: ['salt_bell', 'salt_answer'] },
	{ id: quay, type: 'location', name: 'Lantern Quay', description: 'A tide-worn landing at the foot of the bell towers. The harbor light stands at the end of the quay.',
		state: { current: true, region: 'The Salt Coast' }, sourceEntryIds: ['salt_wick'] },
	{ id: bridge, type: 'location', name: 'Old Bridge', description: 'A sounding beneath these stone arches brought up blue roof tile from twelve fathoms below.',
		state: { region: 'The Salt Coast' }, sourceEntryIds: ['salt_arrive', 'salt_bell'] },
	{ id: lane, type: 'location', name: 'Bellweather Lane', description: 'A drowned street on Rowan’s chart. At first ebb a woman appeared in its last lit window.',
		state: { region: 'The Salt Coast' }, sourceEntryIds: ['salt_name', 'salt_answer'] },
	{ id: lamp, type: 'item', name: 'Salt lantern', description: 'A brass lamp with a shutter and a wick washed in seawater. Three knocks came from inside.',
		state: { locationId: quay }, sourceEntryIds: ['salt_wick', 'salt_answer'] },
].map(record => ({ ...record, visibility: 'player_known', status: 'active' }));

const memoryNodes = [
	{
		id: 'salt_light', type: 'canonical', title: 'The lantern’s rule', importance: 0.94,
		content: 'Ysra explained that the salt lantern reveals forgotten places when someone speaks their name.',
		entityIds: [keeper, lamp], locationId: quay, sourceEntryIds: ['salt_wick'],
		metadata: { occurredTurn: 2, actorClaims: [{ knownBy: [keeper], kind: 'shared', text: 'I told Rowan how to call a place back by its name.' }] },
	},
	{
		id: 'salt_return', type: 'episodic', title: 'Three knocks', importance: 0.98,
		content: 'Rowan named Bellweather Lane. A woman in the last window knocked three times, and the sound came from inside the lantern.',
		entityIds: [keeper, pilot, lamp, hero, lane], locationId: quay, sourceEntryIds: ['salt_answer'],
		metadata: { occurredTurn: 3, actorClaims: [{ knownBy: [pilot, keeper], kind: 'witnessed', text: 'Three knocks sounded inside the lantern when the woman touched the glass.' }] },
	},
	{
		id: 'salt_debt', type: 'plot_ledger', title: 'A name left out', importance: 0.96,
		content: 'Rowan promised to leave Orren’s name off the new chart. The map is still unfinished.',
		entityIds: [hero, pilot], threadIds: ['salt_oath'], sourceEntryIds: ['salt_promise'],
		metadata: { occurredTurn: 2, actorClaims: [{ knownBy: [pilot], kind: 'learned', text: 'Rowan promised me anonymity on the new chart.' }] },
	},
	{
		id: 'salt_tile', type: 'episodic', title: 'Blue glaze', importance: 0.81,
		content: 'A sounding brought up a chip of blue roof tile beneath the old bridge where the newer charts show open water.',
		entityIds: [hero, pilot, bridge], sourceEntryIds: ['salt_bell'],
		metadata: { occurredTurn: 1, actorClaims: [{ knownBy: [pilot], kind: 'witnessed', text: 'Rowan found a blue tile below the bridge.' }] },
	},
].map(node => ({ ...node, visibility: 'player_known' }));

export const saltLanternBundle = {
	schemaVersion: 3,
	shelf: { id: shelfId, name: 'The Salt Coast', genre: 'Coastal fantasy', description: 'An illustrated sample world.' },
	worldDatabase: {
		story: {
			id: storyId, shelfId, title: 'The Salt Lantern', genre: 'Coastal fantasy',
			description: 'A cartographer speaks the name of a drowned street. Somewhere below the harbor, a window lights up.',
			mode: 'adventure', currentLocationId: quay, currentTurn: 3, currentWorldTime: 'Dusk, first ebb',
			metadata: { sample: 'salt-lantern', atlasPreset: 'salt-coast', coverImageUrl: '/journal/haven.webp' },
		},
		entries, entities, memoryNodes,
		npcBeliefs: [
			{ id: 'salt_hope', believerEntityId: keeper, subjectEntityId: lamp, belief: 'Ysra thinks the woman in the window can hear voices through the lantern.',
				confidence: 0.68, visibility: 'player_known', sourceEntryIds: ['salt_answer'] },
			{ id: 'salt_sister', believerEntityId: pilot, belief: 'Orren believes the last lit window belongs to his sister’s house.',
				confidence: 0.91, visibility: 'player_known', sourceEntryIds: ['salt_answer'] },
		],
		threads: [
			{ id: 'salt_oath', description: 'Keep Orren’s name off the chart.', relatedEntityIds: [hero, pilot], sourceEntryIds: ['salt_promise'] },
			{ id: 'salt_who', description: 'Find out who is knocking from the drowned street.', relatedEntityIds: [keeper, pilot, lamp], sourceEntryIds: ['salt_answer'] },
		],
		chapters: [{
			id: 'salt_chapter', title: 'A street beneath the tide', number: 1,
			sceneOutcome: 'Rowan found a blue tile in an empty reach of the harbor and learned that the council had paid Orren to deny the drowned street existed.',
			discoveredClues: ['The older chart shows a street under the bridge.'],
			sourceEntryIds: ['salt_arrive', 'salt_bell'],
		}],
	},
};
