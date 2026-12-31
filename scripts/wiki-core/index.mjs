#!/usr/bin/env node

import { parseArgs, requireVaultAndRest } from './lib/cli.mjs';
import { buildLocalIndex, localIndexPath, vaultFingerprint, writeLocalIndex } from './lib/local-index.mjs';
import { loadVault } from './lib/vault.mjs';

const usage = `Usage:
  node scripts/wiki-core/index.mjs <vaultPath> [--collection name] [--recreate] [--dry-run]

Builds the local Markdown index for a vault. No vector store or embedding provider is used.
Hidden folders (for example .history, .mtherios) are excluded; curated/ pages are indexed as
wiki pages with gm-only visibility.`;

const { flags, positional } = parseArgs(process.argv.slice(2));
const [vaultPath] = requireVaultAndRest(positional, usage);
const collection = typeof flags.collection === 'string' ? flags.collection : null;

if (flags['dry-run']) {
	const vault = await loadVault(vaultPath);
	const index = buildLocalIndex(vault, { collection, fingerprint: await vaultFingerprint(vault.root) });
	console.log(JSON.stringify({
		root: vault.root,
		path: localIndexPath(vault.root),
		collection,
		...index.summary,
	}, null, 2));
	process.exit(0);
}

const result = await writeLocalIndex(vaultPath, { collection, recreate: Boolean(flags.recreate) });
const summary = result.summary;
console.log(`Vault: ${result.root}`);
console.log(`Pages: ${summary.pages}`);
console.log(`Links: ${summary.resolvedLinks} resolved, ${summary.brokenLinks} broken, ${summary.ambiguousLinks} ambiguous`);
console.log(`Aliases: ${summary.aliases}`);
console.log(`Visibility: ${summary.gmOnly} gm-only page(s)`);
console.log(`Index: ${result.relativePath}`);
console.log(`Indexed ${summary.pages} pages into local Markdown index${collection ? ` (namespace ${collection})` : ''}.`);
