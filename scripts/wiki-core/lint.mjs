#!/usr/bin/env node

import { parseArgs, readIntFlag, requireVaultAndRest } from './lib/cli.mjs';
import { lintVault } from './lib/lint.mjs';
import { loadVault } from './lib/vault.mjs';

const usage = `Usage:
  node scripts/wiki-core/lint.mjs <vaultPath> [--thin-chars 240] [--orphan-layer derived|all] [--json]

Checks core files, duplicate titles, broken and ambiguous wikilinks, orphans, thin and empty pages.`;

const { flags, positional } = parseArgs(process.argv.slice(2));
const [vaultPath] = requireVaultAndRest(positional, usage);
const vault = await loadVault(vaultPath);
const report = await lintVault(vault, {
	thinChars: readIntFlag(flags, 'thin-chars', 240),
	orphanLayer: flags['orphan-layer'] === 'all' ? 'all' : 'derived',
});

if (flags.json) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log(`Wiki lint: ${report.ok ? 'ok' : `${report.summary.issueCount} issue(s)`}`);
	console.log(`  pages:            ${report.summary.pageCount}`);
	console.log(`  missing core:     ${report.summary.missingCoreFiles}`);
	console.log(`  duplicate titles: ${report.summary.duplicateTitles}`);
	console.log(`  broken links:     ${report.summary.brokenLinks}`);
	console.log(`  ambiguous links:  ${report.summary.ambiguousLinks}`);
	console.log(`  orphans:          ${report.summary.orphanPages}`);
	console.log(`  thin pages:       ${report.summary.thinPages}`);
	console.log(`  empty pages:      ${report.summary.emptyPages}`);
	for (const row of report.brokenLinks) console.log(`  broken: ${row.pagePath} -> ${row.target}`);
	for (const row of report.ambiguousLinks) {
		console.log(`  ambiguous: ${row.pagePath} -> ${row.target} (${row.candidates.join(', ')})`);
	}
}
