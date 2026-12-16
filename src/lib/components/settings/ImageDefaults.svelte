<script lang="ts">
	import { imagePreference, imagePreferenceIsTemporary, saveImagePreference } from '$lib/stores/imagePreference';
	import ImagePicker from './ImagePicker.svelte';

	let choice = $state.raw(imagePreference());
	let saved = $state(!imagePreferenceIsTemporary());
</script>

<section class="models-section" aria-labelledby="image-defaults">
	<h4 id="image-defaults">Default for new illustrations</h4>
	<ImagePicker {choice} onchange={next => { choice = next; saved = saveImagePreference(next); }} />
	<p class="ui-hint" role="status">
		{#if !saved}Browser storage is unavailable. This choice lasts until you reload.
		{:else}Saved in this browser only. You can change the provider and model for each picture.{/if}
	</p>
</section>
