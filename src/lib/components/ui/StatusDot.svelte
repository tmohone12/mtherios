<script lang="ts">
	type Props = {
		state: 'ok' | 'warn' | 'error' | 'off' | 'busy';
		/** Read by screen readers and shown as a tooltip. */
		label: string;
		class?: string;
	};

	let { state, label, class: className = '' }: Props = $props();

	const CLASS = { ok: 'is-ready', warn: 'is-warn', error: 'is-error', off: 'is-off', busy: 'is-busy' } as const;
</script>

<span class="dot-wrap {className}" title={label}>
	<span class="status-dot {CLASS[state]}" aria-hidden="true"></span>
	<span class="sr-only">{label}</span>
</span>

<style>
	.dot-wrap { display: inline-flex; flex-shrink: 0; align-items: center; }
</style>
