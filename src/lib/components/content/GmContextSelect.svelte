<script module lang="ts">
	import { CircleDashed, Pin, Search } from 'lucide-svelte';
	import type { IconComponent } from '$lib/components/ui';

	export type GmContextMode = 'pinned' | 'partial' | 'searchable';
	/** '' means "use the type default". */
	export type GmContextValue = GmContextMode | '';

	export const GM_CONTEXT_MODES: ReadonlyArray<{ value: GmContextMode; label: string; icon: IconComponent }> = [
		{ value: 'pinned', label: 'Pinned', icon: Pin },
		{ value: 'partial', label: 'Partial', icon: CircleDashed },
		{ value: 'searchable', label: 'Searchable', icon: Search },
	];

	/** The single explanation of the three modes; shown once, behind 'What do these mean?'. */
	export const GM_CONTEXT_EXPLANATION = 'Pinned sends full authored fields. Partial sends only the title and description. Searchable has no catalog preload; the GM finds it by search.';

	export function normalizeGmContextMode(value: unknown): GmContextMode {
		return value === 'pinned' || value === 'partial' ? value : 'searchable';
	}

	/** An explicit choice wins, then the type default, then 'searchable' (the server's fallback). */
	export function effectiveGmContextMode(explicit: string | null | undefined, inherited: string | null | undefined): GmContextMode {
		return normalizeGmContextMode(explicit || inherited || 'searchable');
	}

	export function gmContextLabel(mode: string | null | undefined): string {
		return GM_CONTEXT_MODES.find(entry => entry.value === mode)?.label ?? 'Searchable';
	}

	export function gmContextIcon(mode: string | null | undefined): IconComponent {
		return GM_CONTEXT_MODES.find(entry => entry.value === mode)?.icon ?? Search;
	}
</script>

<script lang="ts">
	import { Check } from 'lucide-svelte';
	import { Disclosure, MenuLabel, Segmented, getMenuContext } from '$lib/components/ui';

	type Props = {
		value: GmContextValue;
		/** The type default. When set (even to null), a 'Type default' choice is offered; leave it out for a required choice. */
		inherited?: string | null;
		label?: string;
		hint?: string;
		/** field: a labelled segmented control. menu: a radio group inside a ui/Menu (one step from a row ⋯). */
		variant?: 'field' | 'menu';
		/** field only: no effective-mode line and no explanation. */
		compact?: boolean;
		disabled?: boolean;
		onchange?: (value: GmContextValue) => void;
	};

	let { value = $bindable(''), inherited, label = 'GM context', hint, variant = 'field', compact = false, disabled = false, onchange }: Props = $props();

	const uid = $props.id();
	const menu = getMenuContext();
	const offersDefault = $derived(inherited !== undefined);
	const inheritedMode = $derived(normalizeGmContextMode(inherited));
	const effective = $derived(effectiveGmContextMode(value, inherited));
	const EffectiveIcon = $derived(gmContextIcon(effective));
	const options = $derived([
		...(offersDefault ? [{ value: '' as GmContextValue, label: `Type default (${gmContextLabel(inheritedMode)})`, icon: undefined as IconComponent | undefined }] : []),
		...GM_CONTEXT_MODES.map(mode => ({ value: mode.value as GmContextValue, label: mode.label, icon: mode.icon as IconComponent | undefined })),
	]);

	function choose(next: GmContextValue) {
		if (disabled) return;
		if (variant === 'menu') menu?.close();
		if (next === value) return;
		value = next;
		onchange?.(next);
	}
</script>

{#if variant === 'menu'}
	<MenuLabel text={label} />
	{#each options as option (option.value)}
		<button
			type="button"
			role="menuitemradio"
			aria-checked={value === option.value}
			tabindex="-1"
			class="ui-menu-item"
			data-label={option.label}
			{disabled}
			onclick={() => choose(option.value)}
		>
			{#if option.icon}<option.icon size={16} class="ui-menu-item-icon" aria-hidden="true" />{:else}<span class="menu-icon-space" aria-hidden="true"></span>{/if}
			<span class="ui-menu-item-label">{option.label}</span>
			<span class="menu-check" aria-hidden="true">{#if value === option.value}<Check size={16} />{/if}</span>
		</button>
	{/each}
{:else}
	<div class="gm-context">
		<p class="ui-label" id="{uid}-label">{label}</p>
		<Segmented
			{label}
			size={compact ? 'sm' : 'md'}
			{value}
			options={options.map(option => ({ value: option.value, label: option.value === '' ? 'Type default' : option.label, icon: option.icon, hint: option.value === '' ? `Use the type default (${gmContextLabel(inheritedMode)})` : undefined, disabled }))}
			onchange={next => choose(next as GmContextValue)}
		/>
		{#if hint}<p class="ui-hint">{hint}</p>{/if}
		{#if !compact}
			<p class="ui-hint effective">
				<EffectiveIcon size={14} aria-hidden="true" />
				<span>Effective: {gmContextLabel(effective)} {offersDefault ? (value ? '(explicit)' : '(inherited)') : ''}</span>
			</p>
			<Disclosure summary="What do these mean?" quiet>
				<p class="ui-hint">{GM_CONTEXT_EXPLANATION}</p>
			</Disclosure>
		{/if}
	</div>
{/if}

<style>
	.gm-context { display: grid; gap: 6px; min-width: 0; }
	.effective { display: inline-flex; align-items: center; gap: 6px; }
	.menu-icon-space { display: inline-block; flex-shrink: 0; width: 16px; }
	.menu-check { display: inline-flex; flex-shrink: 0; width: 16px; margin-left: auto; color: var(--text-accent); }
</style>
