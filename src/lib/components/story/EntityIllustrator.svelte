<script lang="ts">
	import { onDestroy } from 'svelte';
	import type { DreaminaEntity, DreaminaIllustration } from '$lib/contracts/dreamina';
	import { illustrationHistory, requestIllustration } from '$lib/services/dreamina';
	import IllustrationSheet from './IllustrationSheet.svelte';

	type Result = { applied?: boolean; reason?: string };
	let { storyId, target, name, brief, onSaved }: {
		storyId: string; target: DreaminaEntity; name: string; brief: () => string; onSaved: () => Promise<void>;
	} = $props();
	let visible = $state(false);
	let opening = false;
	let initial = $state.raw<DreaminaIllustration>();
	let result: DreaminaIllustration | undefined;
	let owner = $state('');
	let resolve: ((result: Result) => void) | undefined;
	let timer: ReturnType<typeof setTimeout>;
	let mounted = true;
	onDestroy(() => {
		mounted = false;
		clearTimeout(timer);
		resolve?.({});
	});

	// No requests on mount. Recover an existing draft before offering a new one.
	export async function open(): Promise<Result> {
		if (opening || resolve) return {};
		if (!storyId) throw new Error('Save the story before making a picture.');
		owner = target.entityId;
		clearTimeout(timer);
		opening = true;
		const [last] = await illustrationHistory(storyId, target).finally(() => { opening = false; });
		if (!mounted || owner !== target.entityId) return {};
		result = initial = last && last.state !== 'complete' && last.state !== 'failed' ? last : undefined;
		return new Promise(done => { resolve = done; visible = true; });
	}

	function close() {
		visible = false;
		const current = result;
		const changed = current?.state === 'complete' && !!current.message;
		resolve?.({ applied: current?.state === 'complete' && !changed,
			reason: changed ? target.kind === 'portrait' ? 'character_changed' : 'location_changed' : undefined });
		resolve = undefined;
		if (current?.state === 'complete' && !changed) void onSaved().catch(() => {});
		if (current && ['running','checking'].includes(current.state) && !current.message) observe(current.id);
	}

	function observe(id: string) {
		timer = setTimeout(async () => {
			if (!mounted || visible || owner !== target.entityId) return;
			try {
				const saved = await requestIllustration(storyId, 'check', { id });
				if (!mounted || visible || owner !== target.entityId || saved.message) return;
				if (saved.state === 'complete') await onSaved();
				else if (saved.state === 'running' || saved.state === 'checking') observe(id);
			} catch { /* Reopening the menu recovers the saved request. */ }
		}, 5000);
	}
</script>

{#if visible && owner === target.entityId}
	<IllustrationSheet {storyId} {target} entryId={target.entityId} passage={name} {brief} {initial}
		onUpdate={picture => { result = picture; }} onClose={close} />
{/if}
