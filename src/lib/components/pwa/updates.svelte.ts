import type { RepositoryUpdate } from '$lib/contracts/repositoryUpdate';

// The mounted PWA lifecycle owns the registration and both reload paths.
export const updates = $state({
	online: true,
	checking: false,
	failed: false,
	checkedAt: 0,
	server: null as string | null,
	waiting: false,
	refreshing: false,
	check: () => {},
	refresh: () => {},
});

export const repository = $state({
	value: null as RepositoryUpdate | null, checking: false, failed: false,
});

export async function checkGitHub(refresh = false) {
	if (repository.checking || !navigator.onLine) return;
	repository.checking = true;
	try {
		const response = await fetch('/api/app/updates' + (refresh ? '?refresh=1' : ''), {
			cache: 'no-store', signal: AbortSignal.timeout(22_000),
		});
		if (!response.ok) throw new Error('Check failed');
		repository.value = await response.json();
		repository.failed = false;
	} catch {
		repository.failed = true;
	} finally {
		repository.checking = false;
	}
}

export function watchRepository() {
	const check = () => { if (!document.hidden) void checkGitHub(); };
	const initial = window.setTimeout(check, 8000);
	const timer = window.setInterval(check, 30 * 60_000);
	window.addEventListener('online', check);
	return () => {
		clearTimeout(initial);
		clearInterval(timer);
		window.removeEventListener('online', check);
	};
}
