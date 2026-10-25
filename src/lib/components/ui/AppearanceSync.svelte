<script lang="ts">
	import { applyAppearance, resolveTheme } from './appearance';

	/**
	 * Applies the theme and reader size to <html>. Props only: it never imports a store.
	 * theme is the saved preference ('mtherios', 'light', 'system', …); readerSize is uiSettings.fontSize.
	 */
	let { theme, readerSize }: { theme: string; readerSize: string } = $props();

	$effect(() => {
		const query = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
		const apply = () => applyAppearance({ theme: resolveTheme(theme, query?.matches ?? true), readerSize });
		apply();
		if (theme !== 'system' || !query) return;
		query.addEventListener('change', apply);
		return () => query.removeEventListener('change', apply);
	});
</script>
