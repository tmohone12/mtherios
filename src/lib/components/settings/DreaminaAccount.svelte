<script lang="ts">
	import { onMount } from 'svelte';
	import { Check, ExternalLink, Image, Link, RefreshCw } from 'lucide-svelte';
	import { Button, Notice } from '$lib/components/ui';
	import { dreaminaAccount } from '$lib/services/dreamina';
	import type { DreaminaConnection } from '$lib/contracts/dreamina';

	let { connection = $bindable(null), compact = false }: {
		connection?: DreaminaConnection | null; compact?: boolean;
	} = $props();
	let active = $state(false);
	let disconnecting = $state(false);
	let issue = $state('');
	let timer: ReturnType<typeof setTimeout>;
	let stopped = false;
	async function update(action: 'login' | 'disconnect' | 'status') {
		if (active || stopped) return;
		clearTimeout(timer);
		issue = '';
		active = true;
		try {
			const result = await dreaminaAccount(action);
			if (stopped) return;
			connection = result;
			if (result.state === 'pending') timer = setTimeout(() => void update('status'), 2500);
		} catch {
			issue = 'Could not verify the Dreamina connection. Check again before continuing.';
		} finally {
			active = false;
			disconnecting = false;
		}
	}
	onMount(() => {
		void update('status');
		return () => { stopped = true; clearTimeout(timer); };
	});
</script>

<section class="dreamina-account" class:compact aria-label="Dreamina account">
	<div class="head">
		<span class="icon"><Image size={19} /></span>
		<div class="identity">
			<strong>Dreamina</strong>
			{#if connection?.state === 'connected'}
				<span class="ready"><Check size={14} /> {connection.name || 'Connected'} · Personal</span>
			{:else if connection?.state === 'pending'}
				<span>Waiting for authorization</span>
			{:else if connection}<span>{connection.state === 'disconnected' ? 'Not connected' : 'Connection unavailable'}</span>
			{:else}<span>{active ? 'Checking connection…' : 'Connection unknown'}</span>{/if}
		</div>
		{#if connection?.state === 'disconnected' && !issue}
			<Button icon={Link} size="sm" variant="secondary" loading={active} onclick={() => void update('login')}>Connect</Button>
		{:else if connection?.state === 'connected' && !compact && !disconnecting}
			<Button size="sm" variant="ghost" onclick={() => disconnecting = true}>Disconnect</Button>
		{:else if issue || connection?.state === 'blocked' || connection?.state === 'unavailable'}
			<Button icon={RefreshCw} size="sm" variant="ghost" loading={active} onclick={() => void update('status')}>Check again</Button>
		{/if}
	</div>
	{#if issue}<Notice tone="warning">{issue}</Notice>{/if}
	{#if connection?.message}<p>{connection.message}</p>{/if}
	{#if disconnecting}
		<p>Disconnect this library from Dreamina? Saved pictures will remain here.</p>
		<div class="actions">
			<Button variant="secondary" size="sm" onclick={() => disconnecting = false}>Keep connected</Button>
			<Button variant="danger" size="sm" loading={active} onclick={() => void update('disconnect')}>Disconnect now</Button>
		</div>
	{:else if connection?.state === 'pending' && connection.link}
		<p>Sign in on Dreamina and approve the connection within five minutes. Then return here.</p>
		<a href={connection.link} target="_blank" rel="noopener noreferrer">Open Dreamina to sign in <ExternalLink size={15} /></a>
	{:else if !compact || connection?.state !== 'connected'}
		<p>Create scenes in GM view → Art, portraits in Cast, and place pictures in Lore. You’ll review every prompt and price.</p>
		{#if connection?.state === 'disconnected'}<p>Connecting saves your personal authorization on the server that hosts this library. Only connect on a server you trust.</p>{/if}
	{/if}
</section>

<style>
	.dreamina-account { display: grid; gap: 12px; padding: 17px; border: 1px solid var(--border-primary); background: var(--bg-secondary); border-radius: var(--r-lg); }
	.compact { padding: 12px; }
	.head, .actions, a, .ready { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
	.icon { display: grid; place-items: center; height: 36px; width: 36px; border-radius: var(--r-md); color: var(--text-accent); background: var(--bg-elevated); }
	.identity { flex: 1; min-width: 110px; display: grid; gap: 1px; overflow-wrap: anywhere; }
	strong { color: var(--text-primary); font-size: var(--fs-16); }
	p, .identity span, a { color: var(--text-secondary); font: 400 var(--fs-13)/1.55 var(--font-ui); }
	a { color: var(--text-accent); font-weight: 600; width: fit-content; }
	.identity .ready { color: var(--jade); gap: 5px; }
</style>
