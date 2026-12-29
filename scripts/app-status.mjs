#!/usr/bin/env node

import { resolveAppUrl } from './runtime-config.mjs';

const DEFAULT_URL = resolveAppUrl();

async function main(argv = process.argv.slice(2)) {
	const { url, json } = parseArgs(argv);
	const endpoint = `${url.replace(/\/$/, '')}/api/app/status`;
	const response = await fetch(endpoint, { signal: AbortSignal.timeout(15_000) });
	if (!response.ok) {
		throw new Error(`Status request failed: HTTP ${response.status}`);
	}
	const status = await response.json();
	if (json) {
		console.log(JSON.stringify(status, null, 2));
		return;
	}
	printStatus(status, url);
}

function parseArgs(argv) {
	const flags = { json: false };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--json') {
			flags.json = true;
		} else if (arg === '--url' && argv[index + 1]) {
			flags.url = argv[index + 1];
			index += 1;
		} else if (arg.startsWith('--url=')) {
			flags.url = arg.slice('--url='.length);
		} else if (!arg.startsWith('--') && !flags.url) {
			flags.url = arg;
		}
	}
	return {
		url: String(flags.url || DEFAULT_URL),
		json: flags.json,
	};
}

function printStatus(status, url) {
	const config = asRecord(status.config);
	const runtime = asRecord(status.runtime);
	const build = asRecord(status.build);
	const services = asRecord(status.services);
	const jobs = asRecord(status.jobs);
	const wiki = asRecord(status.wiki);
	const ollama = asRecord(services.ollama);

	console.log('');
	console.log('MythEngine terminal app status');
	console.log(`  app:      ${url}`);
	console.log(`  mode:     ${status.mode || 'unknown'}`);
	console.log(`  build:    ${build.identity || 'unknown'} (${build.source || 'unknown'} / ${build.artifact || 'unknown'}${build.externalId ? ` / ${build.externalId}` : ''})`);
	console.log(`  runtime:  pid ${runtime.pid ?? 'unknown'}, uptime ${formatDuration(Number(runtime.uptimeSeconds ?? 0))}`);
	console.log(`  data:     ${config.dataRoot || 'unknown'}`);
	console.log(`  vaults:   ${config.vaultRoot || 'unknown'}`);
	console.log(`  database: ${config.databaseConfigured ? 'configured' : 'not configured'}`);
	console.log(`  jobs:     ${config.turnJobsEnabled ? 'run after each turn' : 'off (run by hand with jobs.runDue)'}`);
	console.log(`  ollama:   ${config.localKevEnabled === false && config.localEmbeddingsEnabled === false ? 'disabled' : serviceLine(ollama)} ${config.ollamaUrl || ''}`);
	console.log(`  wiki:     ${config.wikiEmbedProvider || 'unknown'} / ${config.wikiEmbedModel || 'unknown'}, auto-index ${config.wikiAutoIndexStoryVaults ? 'on' : 'off'}`);
	printWikiStatus(wiki);
	console.log(`  memory:   chapters every ${config.chapterThreshold ?? 'unknown'} completed turns, arcs every ${config.chaptersPerArc ?? 'unknown'} chapters`);
	console.log(`  vectors:  ${config.memoryEmbeddingsConfigured ? `${config.memoryEmbeddingProvider} / ${config.memoryEmbeddingModel} (${config.memoryEmbeddingDimensions}d)` : 'disabled'}`);
	if (jobs.error || jobs.total == null) {
		console.log('  backlog:  unavailable');
		return;
	}
	console.log(`  backlog:  total=${jobs.total} ready=${jobs.ready ?? 0} retry=${jobs.retry ?? 0} running=${jobs.running ?? 0} delayed=${jobs.delayed ?? 0} failed=${jobs.failed ?? 0}`);
	printRecentFailures(jobs.recentFailures);
	console.log('');
}

function asRecord(value) {
	return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function serviceLine(service) {
	if (service.ok) return `ok${service.status ? ` (${service.status})` : ''}`;
	return `down${service.error ? ` (${service.error})` : ''}`;
}

function printWikiStatus(wiki) {
	if (wiki.error) {
		console.log(`  story wiki: unavailable (${wiki.error})`);
		return;
	}
	if (wiki.totalStories === undefined) return;
	console.log(
		`  story wiki: stories=${wiki.totalStories ?? 0} ` +
		`vault fresh=${wiki.vaultFresh ?? 0} stale=${wiki.vaultStale ?? 0} missing=${wiki.vaultMissing ?? 0}; ` +
		`index fresh=${wiki.indexFresh ?? 0} stale=${wiki.indexStale ?? 0} missing=${wiki.indexMissing ?? 0}`,
	);
	const attention = Array.isArray(wiki.attention) ? wiki.attention.slice(0, 4) : [];
	if (attention.length === 0) return;
	console.log('  story wiki attention:');
	for (const row of attention) {
		const title = row.storyTitle || row.storyId || 'unknown story';
		const vault = row.vaultFresh ? 'vault fresh' : row.exists ? `vault v${row.manifestVersion ?? '-'} < backend v${row.serverVersion ?? '-'}` : 'vault missing';
		const index = storyIndexText(row);
		console.log(`    ${title}: ${vault}; ${index}`);
	}
}

function storyIndexText(row) {
	if (row.indexFresh) return 'index fresh';
	if (row.indexedVersion !== null && row.indexedVersion !== undefined) {
		return `index v${row.indexedVersion} < backend v${row.serverVersion ?? '-'}`;
	}
	return 'index missing';
}

function formatDuration(seconds) {
	if (!Number.isFinite(seconds) || seconds <= 0) return 'unknown';
	const days = Math.floor(seconds / 86400);
	const hours = Math.floor((seconds % 86400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${Math.max(1, minutes)}m`;
}

function printRecentFailures(value) {
	if (!Array.isArray(value) || value.length === 0) return;
	console.log('  failures:');
	for (const job of value.slice(0, 5)) {
		const error = typeof job.lastError === 'string' && job.lastError ? ` - ${job.lastError}` : '';
		console.log(`    ${job.status || 'unknown'} ${job.type || 'job'} ${job.id || ''}${error}`);
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
