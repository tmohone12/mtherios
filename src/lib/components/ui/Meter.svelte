<script module lang="ts">
	/** The HUD rule: danger below 25%, accent below 60%, success otherwise. */
	export function meterTone(value: number, max: number): 'danger' | 'accent' | 'success' {
		const ratio = max > 0 ? value / max : 0;
		return ratio < 0.25 ? 'danger' : ratio < 0.6 ? 'accent' : 'success';
	}
</script>

<script lang="ts">
	type Props = {
		label: string;
		value: number;
		max: number;
		tone?: 'auto' | 'accent';
		/** A small chip for the story header row. */
		compact?: boolean;
		class?: string;
	};

	let { label, value, max, tone = 'auto', compact = false, class: className = '' }: Props = $props();

	const safeMax = $derived(Number.isFinite(max) && max > 0 ? max : 1);
	const clamped = $derived(Math.min(safeMax, Math.max(0, Number.isFinite(value) ? value : 0)));
	const percent = $derived((clamped / safeMax) * 100);
	const resolvedTone = $derived(tone === 'accent' ? 'accent' : meterTone(clamped, safeMax));
	const text = $derived(`${Math.round(clamped)}/${Math.round(safeMax)}`);
</script>

<div
	class="meter meter--{resolvedTone} {className}"
	class:is-compact={compact}
	role="meter"
	aria-label={label}
	aria-valuenow={clamped}
	aria-valuemin={0}
	aria-valuemax={safeMax}
	aria-valuetext="{label} {text}"
>
	<div class="meter-head">
		<span class="meter-label">{label}</span>
		<span class="meter-value">{text}</span>
	</div>
	<div class="meter-track" aria-hidden="true"><div class="meter-fill" style:width="{percent}%"></div></div>
</div>

<style>
	.meter { display: grid; gap: 4px; min-width: 0; --meter-color: var(--success); }
	.meter--danger { --meter-color: var(--danger); }
	.meter--accent { --meter-color: var(--text-accent); }
	.meter-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); font-size: var(--fs-12); line-height: var(--lh-ui); }
	.meter-label { min-width: 0; overflow: hidden; color: var(--text-muted); text-overflow: ellipsis; white-space: nowrap; }
	.meter-value { flex-shrink: 0; color: var(--text-primary); font-variant-numeric: tabular-nums; }
	.meter-track { height: 4px; overflow: hidden; border-radius: var(--r-full); background: var(--tint-2); }
	.meter-fill { height: 100%; border-radius: inherit; background: var(--meter-color); transition: width var(--dur-2) var(--ease-out); }
	/* A compact chip keeps its width so a nowrap row of chips scrolls instead of squeezing them into each other. */
	.meter.is-compact { display: inline-flex; flex-shrink: 0; align-items: center; gap: var(--space-2); height: 32px; padding: 0 10px; border-radius: var(--r-full); background: var(--bg-secondary); }
	.meter.is-compact .meter-head { gap: 6px; }
	.meter.is-compact .meter-track { width: 40px; flex-shrink: 0; }
</style>
