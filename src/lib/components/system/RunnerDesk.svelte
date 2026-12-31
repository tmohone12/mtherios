<script lang="ts">
	import { Button, Sheet, Switch } from '$lib/components/ui';
	import { runnerDesk } from '$lib/stores/runnerDesk.svelte';

	let { onOpenSystem, onOpenDocuments }: { onOpenSystem: () => void; onOpenDocuments: () => void } = $props();
</script>

<Sheet open={runnerDesk.panelOpen} onClose={() => runnerDesk.closePanel()} title="Running the game" side="auto" size="md">
	<div class="runner-desk">
		<p>This area is for the person running the game. Players do not need it to read or play.</p>
		<Switch
			label="Show workshop tools"
			description="GM view, raw records, token counts, and system health."
			bind:checked={() => runnerDesk.toolsVisible, (on) => runnerDesk.setToolsVisible(on)}
		/>
		<div class="runner-actions">
			<Button variant="secondary" onclick={() => { runnerDesk.closePanel(); onOpenSystem(); }}>Open system health</Button>
			<Button variant="secondary" onclick={() => { runnerDesk.closePanel(); onOpenDocuments(); }}>Open documents</Button>
			<Button variant="ghost" onclick={() => runnerDesk.closePanel()}>Done</Button>
		</div>
		<p class="ui-hint">Narrator setup stays in Settings.</p>
	</div>
</Sheet>

<style>
	.runner-desk { display: grid; gap: var(--space-4); }
	.runner-desk p { margin: 0; color: var(--text-secondary); font: var(--weight-regular) var(--fs-14) / var(--lh-ui) var(--font-ui); }
	.runner-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
