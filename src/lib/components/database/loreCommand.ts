/** All Lore editors use the shared command endpoint and its server error messages. */
export async function runEngineCommand<T = Record<string, unknown>>(
	storyId: string, command: string, args: Record<string, unknown> = {},
): Promise<T> {
	const response = await fetch('/api/engine/command', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ storyId, command, args }),
	});
	const body = await response.json().catch(() => null);
	if (!response.ok || body?.status !== 'succeeded') {
		throw new Error(typeof body?.error === 'string' ? body.error : 'Could not complete the request. Reload and try again.');
	}
	return (body.result && typeof body.result === 'object' && !Array.isArray(body.result) ? body.result : {}) as T;
}
