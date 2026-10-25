import { describe, expect, it } from 'vitest';
import { deadLaneWorkers, processAlive } from './outbox';

describe('startup job recovery', () => {
	it('names only lane workers whose process is gone', () => {
		const alive = new Set([4242, process.pid]);
		const dead = deadLaneWorkers(
			['turn_jobs_4242', `turn_jobs_${process.pid}`, 'turn_jobs_9999', 'turn_jobs_9999', 'manual_1700000000', 'worker_1700000000', null],
			pid => alive.has(pid),
		);
		expect(dead).toEqual(['turn_jobs_9999']);
	});

	it('treats this process as alive and an impossible pid as dead', () => {
		expect(processAlive(process.pid)).toBe(true);
		expect(processAlive(0)).toBe(false);
		expect(processAlive(-1)).toBe(false);
	});
});
