<script lang="ts">
	import { Field } from '$lib/components/ui';
	import { imageApis, imageModels, imageProvider, type ImageChoice } from '$lib/contracts/dreamina';

	let { choice, disabled = false, onchange }: {
		choice: ImageChoice; disabled?: boolean; onchange: (next: ImageChoice) => void;
	} = $props();
	function changeProvider(value: string) {
		const provider = imageProvider.parse(value);
		onchange({ provider, model: imageModels[provider][0].model });
	}
</script>

<div class="image-picker">
	<Field label="Image provider">
		{#snippet children(f)}
			<select class="ui-select" id={f.id} value={choice.provider} {disabled} onchange={e => changeProvider(e.currentTarget.value)}>
				<option value="dreamina">Dreamina</option>
				<option value="openai">{imageApis.openai.name}</option>
				<option value="openrouter">{imageApis.openrouter.name}</option>
			</select>
		{/snippet}
	</Field>
	<Field label="Image model" hint={choice.model}>
		{#snippet children(f)}
			<select class="ui-select" id={f.id} aria-describedby={f.describedBy} value={choice.model}
				disabled={disabled || choice.provider === 'dreamina'} onchange={e => onchange({ provider: choice.provider, model: e.currentTarget.value })}>
				{#each imageModels[choice.provider] as option (option.model)}
					<option value={option.model}>{option.name}</option>
				{/each}
			</select>
		{/snippet}
	</Field>
</div>

<style>
	.image-picker { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); min-width: 0; overflow-wrap: anywhere; }
	select { width: 100%; min-width: 0; min-height: 44px; font-size: var(--fs-16); text-overflow: ellipsis; }
</style>
