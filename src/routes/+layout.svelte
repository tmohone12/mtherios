<script lang="ts">
	import '../app.css';
	import { AppearanceSync, Splash } from '$lib/components/ui';
	import { app } from '$lib/stores/app.svelte';
	import { story } from '$lib/stores/story.svelte';
	import { storyUi } from '$lib/stores/storyUi.svelte';
	import { settings } from '$lib/stores/settings.svelte';
	import { refreshTerminalLlmSettings } from '$lib/services/terminalSettings';
	import { onMount, untrack, type Snippet } from 'svelte';
	import { privateLibrary, watchPrivateSession } from '$lib/services/privateLibrary';
	import { watchRepository } from '$lib/components/pwa/updates.svelte';
	import PwaLifecycle from '$lib/components/pwa/PwaLifecycle.svelte';

	let { children }: { children: Snippet } = $props();

	onMount(() => {
		const stopWatching = watchPrivateSession();
		const stopRepository = watchRepository();
		const viewport = window.visualViewport;
		const syncViewport = () => {
			document.documentElement.style.setProperty('--visual-viewport-height', `${viewport?.height ?? window.innerHeight}px`);
			document.documentElement.style.setProperty('--visual-viewport-offset-top', `${viewport?.offsetTop ?? 0}px`);
			document.body.classList.toggle('keyboard-open', Boolean(viewport && window.innerHeight - viewport.height > 140));
		};
		syncViewport();
		viewport?.addEventListener('resize', syncViewport);
		viewport?.addEventListener('scroll', syncViewport);
		window.addEventListener('resize', syncViewport);
		void (async () => {
			await settings.init();
			const terminalReady = refreshTerminalLlmSettings().catch(error => console.warn('[Settings] Terminal settings unavailable:', error));
			await app.init(terminalReady);
		})();
		return () => {
			stopWatching();
			stopRepository();
			app.disposeNavigation();
			viewport?.removeEventListener('resize', syncViewport);
			viewport?.removeEventListener('scroll', syncViewport);
			window.removeEventListener('resize', syncViewport);
		};
	});

	// Load story when currentStoryId changes
	$effect(() => {
		const id = app.currentStoryId;
		if (!id && (story.currentStory || story.loading)) { story.clear(); return; }
		if (id && (!story.currentStory || story.currentStory.id !== id)) {
			story.loadStory(id).catch(() => {
				// Story doesn't exist (deleted or DB cleared) — clear stale reference
				if (app.currentStoryId === id) app.closeStory({ replace: true });
			});
		}
	});

	// World, Assistant and turn-details state start over on app load and on every story change,
	// so the GM view never opens by default.
	let uiStoryId: string | null | undefined;
	$effect(() => {
		const id = app.currentStoryId;
		if (id === uiStoryId) return;
		uiStoryId = id;
		untrack(() => storyUi.reset());
	});

	// A loaded story's server id resolves to the same story in links and Lore targets.
	$effect(() => {
		const current = story.currentStory;
		if (current?.serverStoryId) app.rememberStoryId(current.serverStoryId, current.id);
	});
</script>

{#if !privateLibrary}<PwaLifecycle />{/if}
<AppearanceSync theme={settings.uiSettings.theme} readerSize={settings.uiSettings.fontSize} />

{#if app.loading}
	<Splash title="Opening your workspace" subtitle="Gathering your stories and saved settings…" />
{:else if app.showWizard}
	{#await import('$lib/components/wizard/OnboardingWizard.svelte')}
		<Splash title="Opening story setup" />
	{:then wizard}
		<wizard.default
			shelfId={app.activeShelfId}
			onComplete={(storyId) => app.completeOnboarding(storyId)}
			onSkip={async () => {
				const { setSetting } = await import('$lib/services/database');
				await setSetting('onboardingComplete', 'true');
				app.showWizard = false;
				app.onboardingComplete = true;
			}}
		/>
	{:catch}
		<Splash title="Story setup could not load" subtitle="Refresh the page to try again." />
	{/await}
{:else}
	{@render children()}
{/if}
