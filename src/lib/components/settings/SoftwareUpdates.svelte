<script lang="ts">
	import { onMount } from 'svelte';
	import { version } from '$app/environment';
	import { ExternalLink, GitBranch } from 'lucide-svelte';
	import { Button, Pill } from '$lib/components/ui';
	import { repositoryUrl, type RepoState } from '$lib/contracts/repositoryUpdate';
	import { reloadBlocked } from '$lib/utils/pwa';
	import { privateLibrary } from '$lib/services/privateLibrary';
	import { checkGitHub, repository, updates } from '../pwa/updates.svelte';

	const labels: Record<RepoState, string> = {
		current: 'Up to date', available: 'Update available', ahead: 'Local version ahead',
		different: 'Different revision', unknown: 'Installed revision unknown',
		private: 'GitHub access needed', unavailable: 'GitHub unavailable',
	};
	let blocked = $state(false);
	const info = $derived(repository.value);
	const status = $derived(repository.checking ? 'Checking…' : repository.failed ? 'Check failed'
		: info ? labels[info.state] : 'Not checked');
	const link = $derived(info?.latest && info.installed && info.installed !== info.latest
		? repositoryUrl + '/compare/' + info.installed + '...' + info.latest
		: info?.latest ? repositoryUrl + '/commit/' + info.latest : repositoryUrl);

	onMount(() => { void checkGitHub(); updates.check(); });
	function refresh() {
		blocked = reloadBlocked();
		if (blocked || !navigator.onLine) return;
		if (privateLibrary) location.reload();
		else updates.refresh();
	}
</script>

<section class="models-section" aria-label="GitHub updates">
	<header><GitBranch size={18} /><h4>tmohone12/mtherios</h4>
		<Pill tone={status === 'Up to date' ? 'success' : repository.checking ? 'neutral' : 'warning'}>{status}</Pill>
	</header>
	<dl>
		<div><dt>Branch</dt><dd>{info?.branch ?? '—'}</dd></div>
		<div><dt>Installed version</dt><dd>{info?.installed?.slice(0, 10) ?? 'Unknown'}{info?.modified ? ' · local edits' : ''}</dd></div>
		<div><dt>Latest on GitHub</dt><dd>{info?.latest?.slice(0, 10) ?? '—'}</dd></div>
		<div><dt>Last check</dt><dd>{info ? new Date(info.checkedAt).toLocaleString() : 'None this session'}</dd></div>
	</dl>
	{#if repository.failed || info?.state === 'unavailable'}
		<p role="status">The server couldn’t reach GitHub. Try again shortly.</p>
	{:else if info?.state === 'private'}
		<p role="status">The server needs read access to this private repository. Ask your host to check the branch and GitHub permissions.</p>
	{:else if info?.state === 'unknown'}
		<p class="ui-hint">GitHub answered. Set the installed commit when building the server to enable comparisons.</p>
	{:else if info?.state === 'available' || info?.state === 'different'}
		<p class="ui-hint">Review the changes on GitHub. Your host controls when the server is updated.</p>
	{/if}
	<div class="actions">
		<Button variant="primary" loading={repository.checking} onclick={() => void checkGitHub(true)}>Check for updates</Button>
		<a href={link} class="ui-link" target="_blank" rel="noopener noreferrer">View on GitHub <ExternalLink size={15} /></a>
	</div>
	<div class="page-update">
		<p class="ui-hint">{updates.waiting || (updates.server && version !== updates.server) ? 'A new build is ready on this server.' : 'After the server is updated, reload the journal to use the new build.'}</p>
		<Button variant="secondary" size="sm" loading={updates.refreshing} onclick={refresh}>Reload journal</Button>
	</div>
	{#if blocked}<p role="alert">Finish the current turn or save unsent text before refreshing.</p>{/if}
</section>

<style>
	section { display: grid; gap: var(--space-4); }
	header, .actions, .page-update, dl div, a { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
	header h4, .page-update p { flex: 1; }
	dl { display: grid; gap: var(--space-3); font-size: var(--fs-14); }
	dl div, .page-update { justify-content: space-between; }
	dt { color: var(--text-muted); }
	dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
	.page-update { border-top: 1px solid var(--border-primary); padding-top: var(--space-4); }
	@media(max-width: 480px) { dl div, .page-update { flex-direction: column; align-items: start; gap: var(--space-1); } }
</style>
