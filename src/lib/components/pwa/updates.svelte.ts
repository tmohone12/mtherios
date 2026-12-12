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
