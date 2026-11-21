<script lang="ts">
	import { clampStanding, signedStanding, standingPosition, standingTone } from './factionDisplay';

	/**
	 * A standing from -100 to +100 on a centred track: zero sits in the middle and the fill runs from there toward
	 * the value. Screen readers get the signed value and the scale.
	 */
	type Props = { label: string; value: number };

	let { label, value }: Props = $props();

	const standing = $derived(clampStanding(value));
	const position = $derived(standingPosition(value));
	const signed = $derived(signedStanding(value));
</script>

<div
	class="standing standing--{standingTone(value)}"
	role="meter"
	aria-label={label}
	aria-valuemin={-100}
	aria-valuemax={100}
	aria-valuenow={standing}
	aria-valuetext="{signed} on a scale from −100 to +100"
>
	<div class="standing-head">
		<span class="standing-label">{label}</span>
		<span class="standing-value">{signed}</span>
	</div>
	<div class="standing-track" aria-hidden="true">
		<span class="standing-fill" style:left="{Math.min(50, position)}%" style:width="{Math.abs(position - 50)}%"></span>
		<span class="standing-zero"></span>
		<span class="standing-knob" style:left="{position}%"></span>
	</div>
	<div class="standing-scale" aria-hidden="true"><span>−100</span><span>0</span><span>+100</span></div>
</div>

<style>
	.standing { display: grid; gap: 6px; min-width: 0; --standing-color: var(--text-muted); }
	.standing--success { --standing-color: var(--success); }
	.standing--danger { --standing-color: var(--danger); }
	.standing-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
	.standing-label { min-width: 0; color: var(--text-muted); font: var(--weight-medium) var(--fs-12) / var(--lh-ui) var(--font-ui); }
	.standing-value { flex-shrink: 0; color: var(--standing-color); font: var(--weight-medium) var(--fs-14) / var(--lh-tight) var(--font-ui); font-variant-numeric: tabular-nums; }
	.standing:not(.standing--success):not(.standing--danger) .standing-value { color: var(--text-primary); }
	.standing-track { position: relative; height: 6px; border-radius: var(--r-full); background: var(--tint-2); }
	.standing-fill { position: absolute; top: 0; bottom: 0; border-radius: var(--r-full); background: var(--standing-color); }
	.standing-zero { position: absolute; top: -3px; bottom: -3px; left: 50%; width: 2px; margin-left: -1px; border-radius: var(--r-full); background: var(--text-faint); }
	.standing-knob { position: absolute; top: 50%; width: 10px; height: 10px; margin: -5px 0 0 -5px; border-radius: var(--r-full); background: var(--standing-color); box-shadow: 0 0 0 2px var(--bg-elevated); }
	.standing-scale { display: flex; justify-content: space-between; color: var(--text-muted); font: var(--weight-regular) var(--fs-12) / var(--lh-tight) var(--font-ui); font-variant-numeric: tabular-nums; }
</style>
