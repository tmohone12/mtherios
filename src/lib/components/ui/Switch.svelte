<script lang="ts">
	type Props = {
		checked: boolean;
		label: string;
		description?: string;
		disabled?: boolean;
		/** Runs after checked flips, with the new value. */
		onchange?: (checked: boolean) => void;
		class?: string;
	};

	let { checked = $bindable(), label, description, disabled = false, onchange, class: className = '' }: Props = $props();

	const uid = $props.id();

	function toggle() {
		if (disabled) return;
		checked = !checked;
		onchange?.(checked);
	}
</script>

<div class="switch-row {className}">
	<div class="switch-text">
		<span id="{uid}-label" class="switch-label">{label}</span>
		{#if description}<span id="{uid}-description" class="ui-hint">{description}</span>{/if}
	</div>
	<button
		type="button"
		role="switch"
		class="ui-switch"
		aria-checked={checked}
		aria-labelledby="{uid}-label"
		aria-describedby={description ? `${uid}-description` : undefined}
		{disabled}
		onclick={toggle}
	>
		<span class="ui-switch-track" aria-hidden="true"></span>
		<span>{checked ? 'On' : 'Off'}</span>
	</button>
</div>

<style>
	.switch-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); min-width: 0; }
	.switch-text { display: grid; gap: 2px; min-width: 0; }
	.switch-label { color: var(--text-primary); font-size: var(--fs-14); line-height: var(--lh-ui); }
</style>
