<script lang="ts">
	import type { Snippet } from 'svelte';

	type Props = {
		label: string;
		hint?: string;
		error?: string;
		required?: boolean;
		/** id for the control; generated when omitted. */
		id?: string;
		class?: string;
		/** Render the control with these: `<input class="ui-input" id={f.id} aria-describedby={f.describedBy} aria-invalid={f.invalid} />`. */
		children: Snippet<[{ id: string; describedBy: string | undefined; invalid: boolean }]>;
	};

	let { label, hint, error, required = false, id, class: className = '', children }: Props = $props();

	const uid = $props.id();
	const controlId = $derived(id ?? `${uid}-control`);
	const hintId = `${uid}-hint`;
	const errorId = `${uid}-error`;
	const describedBy = $derived([hint ? hintId : '', error ? errorId : ''].filter(Boolean).join(' ') || undefined);
</script>

<div class="field {className}">
	<label class="ui-label" for={controlId}>
		{label}{#if required}<span class="field-required" aria-hidden="true"> *</span>{/if}
	</label>
	{@render children({ id: controlId, describedBy, invalid: Boolean(error) })}
	{#if hint}<p id={hintId} class="ui-hint">{hint}</p>{/if}
	{#if error}<p id={errorId} class="ui-error">{error}</p>{/if}
</div>

<style>
	.field { display: grid; gap: 6px; min-width: 0; }
	.field-required { color: var(--text-muted); }
</style>
