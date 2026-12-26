import { describe, expect, it } from 'vitest';
import { deliveryCommand } from './delivery';

const payment = { agreementId: 'private', key: 'manifest-1', action: 'deliver', amount: 1 };

describe('author delivery boundary', () => {
	it.each([NaN, Infinity, -Infinity, null, 0, -1, 0.1, 2 ** 24 + 1, '1', true])('rejects non-stock %s', amount => {
		expect(deliveryCommand.safeParse({ ...payment, amount }).success).toBe(false);
	});
	it('requires an operation identity, not a turn or a client assertion of authority', () => {
		expect(deliveryCommand.parse(payment)).toEqual(payment);
		for (const changes of [{ key: ' ' }, { delivered: 1 }, { localDeliveryAuthor: true }, { action: 'promise' }, { status: 'fulfilled' }]) {
			expect(deliveryCommand.safeParse({ ...payment, ...changes }).success).toBe(false);
		}
	});
});
