<script lang="ts">
	import { onMount } from 'svelte';
	import { imageApis, type ApiProvider } from '$lib/contracts/dreamina';
	import { imageKeys } from '$lib/services/dreamina';

	let { provider, configured = $bindable(false) }: { provider?: ApiProvider; configured?: boolean } = $props();
	let status = $state<Awaited<ReturnType<typeof imageKeys>> | null>();
	const providers: ApiProvider[] = ['openai', 'openrouter'];
	onMount(() => { void imageKeys().then(keys => { status = keys; }).catch(() => { status = null; }); });
	$effect(() => { configured = !!(provider && status?.[provider]); });
</script>

<section aria-label="Image API keys" class="keys">
	{#each provider ? [provider] : providers as api}
		<p><strong>{imageApis[api].name}</strong> · {imageApis[api].key} · {status === null ? 'Status unavailable' : !status ? 'Checking…' : status[api] ? 'Key configured' : 'Key missing'}</p>
	{/each}
	{#if !provider || !configured}
		<p class="ui-hint">Set the matching environment variable on the server or add it under llmApiKeys in mythengine.config.json. Restart the server and reopen this panel. Key presence does not verify billing or model access.</p>
	{/if}
</section>

<style>
	.keys { display: grid; gap: var(--space-2); overflow-wrap: anywhere; }
</style>
