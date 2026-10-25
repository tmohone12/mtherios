<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ChevronRight } from 'lucide-svelte';
	import Pill from './Pill.svelte';
	import type { IconComponent } from './types';

	type Props = {
		title: string;
		description?: string;
		count?: number;
		icon?: IconComponent;
		actions?: Snippet;
		collapsible?: boolean;
		open?: boolean;
		id?: string;
		/** Heading level of the title (h2 by default; h3 inside a page section). */
		level?: 2 | 3;
		class?: string;
		children: Snippet;
	};

	let { title, description, count, icon: Icon, actions, collapsible = false, open = $bindable(true), id, level = 2, class: className = '', children }: Props = $props();

	const uid = $props.id();
	const bodyId = `${uid}-body`;
	const headingTag = $derived(level === 3 ? 'h3' : 'h2');
</script>

<section {id} class="section {className}" aria-labelledby="{uid}-title">
	<div class="section-head">
		{#if collapsible}
			<svelte:element this={headingTag} class="section-title">
				<button type="button" id="{uid}-title" class="section-toggle" aria-expanded={open} aria-controls={bodyId} onclick={() => (open = !open)}>
					<ChevronRight size={16} class="section-chevron" aria-hidden="true" />
					{#if Icon}<Icon size={16} class="section-icon" aria-hidden="true" />{/if}
					<span>{title}</span>
					{#if count !== undefined}<Pill>{count}</Pill>{/if}
				</button>
			</svelte:element>
		{:else}
			<svelte:element this={headingTag} id="{uid}-title" class="section-title">
				{#if Icon}<Icon size={16} class="section-icon" aria-hidden="true" />{/if}
				<span>{title}</span>
				{#if count !== undefined}<Pill>{count}</Pill>{/if}
			</svelte:element>
		{/if}
		{#if actions}<div class="section-actions">{@render actions()}</div>{/if}
	</div>
	{#if description}<p class="section-description">{description}</p>{/if}
	<div id={bodyId} class="section-body" hidden={collapsible && !open}>
		{@render children()}
	</div>
</section>

<style>
	.section { display: grid; gap: var(--space-3); min-width: 0; }
	/* Parents own the --section-gap between Sections (a grid gap or a sibling margin), so a Section adds no margin of its own. */
	.section-head { display: flex; align-items: center; gap: var(--space-3); min-width: 0; min-height: 28px; }
	.section-title { display: flex; flex: 1 1 auto; align-items: center; gap: var(--space-2); min-width: 0; color: var(--text-primary); font: var(--weight-strong) var(--fs-14) / var(--lh-tight) var(--font-ui); letter-spacing: 0; }
	.section-toggle { display: inline-flex; align-items: center; gap: var(--space-2); min-height: 28px; margin-left: -4px; padding: 0 4px; border-radius: var(--r-sm); color: inherit; font: inherit; text-align: left; }
	.section-toggle:hover { color: var(--text-primary); background: var(--tint-1); }
	.section-toggle :global(.section-chevron) { flex-shrink: 0; color: var(--text-muted); transition: transform var(--dur-2) var(--ease-out); }
	.section-toggle[aria-expanded='true'] :global(.section-chevron) { transform: rotate(90deg); }
	.section-title :global(.section-icon) { flex-shrink: 0; color: var(--text-muted); }
	.section-actions { display: flex; flex-shrink: 0; align-items: center; gap: var(--space-2); }
	.section-description { margin-top: calc(var(--space-2) * -1); color: var(--text-muted); font-size: var(--fs-13); line-height: var(--lh-ui); }
	.section-body { min-width: 0; }
	.section-body[hidden] { display: none; }
	@media (max-width: 639px), (pointer: coarse) {
		.section-toggle { min-height: var(--tap); }
	}
</style>
