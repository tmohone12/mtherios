import { describe, expect, it } from 'vitest';
import { actionCheckQuestions, actionCheckSceneRecords, interpretActionCheck, renderActionCheckNote, withActionCheckMarker } from './actionCheck';

const answer = (choice: string, confidence: number, probabilities: Record<string, number> = { [choice]: confidence }) => ({ choice, confidence, probabilities });
const skills = ['Swordsmanship', 'Riding and the lance'];
const odds = { success: 0.6, success_cost: 0.2, failure: 0.15, failure_complication: 0.05 };

describe('action check questions', () => {
	it('offers the player\'s own skills by key and always allows none', () => {
		const questions = actionCheckQuestions(skills, 'Aurion') as Record<string, { criteria: Record<string, string> }>;
		expect(Object.keys(questions.action_skill.criteria)).toEqual(['k0', 'k1', 'none']);
		expect(questions.action_skill.criteria.k0).toContain('Swordsmanship');
		expect(Object.keys(questions.action_risk.criteria)).toEqual(['routine', 'uncertain']);
		expect(Object.keys(questions.action_outcome.criteria)).toEqual(['success', 'success_cost', 'failure', 'failure_complication']);
	});

	it('asks no skill question when the sheet has no skills', () => {
		expect(actionCheckQuestions([], 'Aurion')).not.toHaveProperty('action_skill');
	});

	it('treats a manoeuvre that only sets up the next move as routine, and counts whoever is in play', () => {
		const questions = actionCheckQuestions(skills, 'Aurion') as Record<string, { instructions: string; criteria: Record<string, string> }>;
		expect(questions.action_risk.criteria.routine).toContain('flying higher or lower');
		expect(questions.action_risk.criteria.uncertain).toContain('from the air');
		expect(questions.action_outcome.instructions).toContain('inPlay');
	});
});

describe('who else the attempt involves', () => {
	const dragon = { id: 'balerion', type: 'character', name: 'Balerion the Younger', description: 'A black dragon fifty-five feet long.\n[GM-ONLY HIDDEN] He will die at the Wall.', state: { aliases: ['Balerion'] } };
	const guard = { id: 'draqo', type: 'character', name: 'Draqo', description: 'A scarred guard.', state: {} };
	const spy = { id: 'spy', type: 'character', name: 'Rennifer', description: 'A spy in the kitchens.', visibility: 'secret', state: {} };
	const hall = { id: 'hall', type: 'location', name: 'Balerion Hall', description: 'A hall.', state: {} };
	const player = { id: 'aurion', type: 'character', name: 'Aurion', description: 'The king.', state: {} };
	const entities = [guard, dragon, spy, hall, player];

	it('sends the mount the player names, by alias, without its hidden text', () => {
		expect(actionCheckSceneRecords({ entities, excludeIds: ['aurion'], playerText: 'I dive on Balerion and burn the line.', latestNarration: 'Aurion waits. Draqo watches the gate.' }))
			.toEqual([{ name: 'Balerion the Younger', record: 'A black dragon fifty-five feet long.' }, { name: 'Draqo', record: 'A scarred guard.' }]);
	});

	it('falls back to who the last reply named, and never sends secret records, places or the player', () => {
		expect(actionCheckSceneRecords({ entities, excludeIds: ['aurion'], playerText: 'I dive.', latestNarration: 'Balerion banks. Rennifer hides. Aurion holds on.' }).map(row => row.name))
			.toEqual(['Balerion the Younger']);
		expect(actionCheckSceneRecords({ entities, playerText: 'I open the door.', latestNarration: 'The hall is empty. Balerions are not a word.' })).toEqual([]);
	});

	it('keeps at most four and cuts a long record', () => {
		const crowd = Array.from({ length: 6 }, (_, index) => ({ id: `c${index}`, type: 'character', name: `Soldier${index}`, description: 'x'.repeat(900), state: {} }));
		const rows = actionCheckSceneRecords({ entities: crowd, playerText: crowd.map(row => row.name).join(' '), latestNarration: '' });
		expect(rows).toHaveLength(4);
		expect(rows[0].record.length).toBeLessThanOrEqual(480);
	});
});

describe('interpreting the answers', () => {
	const risky = { action_risk: answer('uncertain', 0.9), action_skill: answer('k0', 0.8), action_difficulty: answer('hard', 0.7), action_outcome: answer('success', 0.6, odds) };

	it('draws the outcome from the odds for an attempt in doubt', () => {
		const check = interpretActionCheck({ answers: risky, skills, playerText: 'I  draw and cut at the raider\'s arm.', model: 'jev', random: 0.7 });
		expect(check).toMatchObject({ skill: 'Swordsmanship', difficulty: 'hard', tier: 'success_cost', attempt: 'I draw and cut at the raider\'s arm.', model: 'jev' });
		expect(interpretActionCheck({ answers: risky, skills, playerText: 'x', model: null, random: 0.99 })?.tier).toBe('failure_complication');
	});

	it('leaves routine actions and unsure answers to the narrator', () => {
		expect(interpretActionCheck({ answers: { ...risky, action_risk: answer('routine', 0.95) }, skills, playerText: 'I ask her name.', model: null })).toBeNull();
		expect(interpretActionCheck({ answers: { ...risky, action_risk: answer('uncertain', 0.6) }, skills, playerText: 'x', model: null })).toBeNull();
		expect(interpretActionCheck({ answers: { action_risk: answer('uncertain', 0.9) }, skills, playerText: 'x', model: null })).toBeNull();
	});

	it('names no skill when none fits and defaults the difficulty', () => {
		const check = interpretActionCheck({ answers: { ...risky, action_skill: answer('none', 0.9), action_difficulty: answer('impossible', 0.9) }, skills, playerText: 'I leap the gap.', model: null, random: 0.1 });
		expect(check).toMatchObject({ skill: null, difficulty: 'moderate', tier: 'success' });
	});
});

describe('what the narrator and the reader see', () => {
	const check = interpretActionCheck({ answers: { action_risk: answer('uncertain', 0.9), action_skill: answer('k0', 0.8), action_outcome: answer('failure', 0.5, { ...odds, success: 0.1, failure: 0.65 }) },
		skills, playerText: 'I cut at his arm.', model: 'jev', random: 0.5 })!;

	it('tells the narrator the result is settled', () => {
		const note = renderActionCheckNote(check);
		expect(note).toContain('It is settled');
		expect(note).toContain('[Check Result: Swordsmanship (I cut at his arm.), moderate: FAILURE.');
	});

	it('keeps the scene header as the first line and puts the card under it', () => {
		const withHeader = withActionCheckMarker('[ 🕰️ 09:10 | 📍 The Sand Court ]\n\nSteel rings.', check, true);
		expect(withHeader.split('\n')[0]).toBe('[ 🕰️ 09:10 | 📍 The Sand Court ]');
		expect(withHeader).toMatch(/\]\n\n\{\{odds:Swordsmanship\|I cut at his arm\.\|failure\|[\d,]+\|decisions\}\}\n\nSteel rings\.$/);
		expect(withActionCheckMarker('Steel rings.', check, false)).toMatch(/^\{\{odds:.*\}\}\n\nSteel rings\.$/);
	});

	it('does not add a second card when the narrator raised its own check', () => {
		const own = 'He lunges.\n\n{{odds:Swordsmanship|Parry|success|70,20,7,3|decisions}}\n\nYou turn it.';
		expect(withActionCheckMarker(own, check, false)).toBe(own);
	});
});
