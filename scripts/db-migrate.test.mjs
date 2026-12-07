import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const configured = 'postgresql://fixture@127.0.0.1:1/configured';
const scratch = 'postgresql://fixture@127.0.0.1:2/scratch';
const stub = `export default function postgres(url) {
  console.log('postgres-client:' + url);
  const sql = async () => [{ name: 'already-applied' }];
  sql.end = async () => {};
  return sql;
}`;
const loader = `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'postgres') return { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(stub))}, shortCircuit: true };
  return next(specifier, context);
} });`;

function migrate(...args) {
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(loader), 'scripts/db-migrate.mjs', ...args], {
    cwd, env: { ...process.env, NODE_OPTIONS: '', DATABASE_URL: configured, MYTHENGINE_DATABASE_URL: configured, MTHERIOS_DATABASE_URL: configured },
    encoding: 'utf8', timeout: 10_000,
  });
}

test('migration CLI keeps the configured target when invoked without flags', () => {
  const result = migrate();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`postgres-client:${configured}`), result.stdout);
});

for (const args of [['--database-url', scratch], [`--database-url=${scratch}`]]) {
  test(`migration CLI uses the explicit target over configured URLs (${args[0].split('=')[0]}, ${args.length} argument(s))`, () => {
    const result = migrate(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`postgres-client:${scratch}`), result.stdout);
    assert.ok(!result.stdout.includes(`postgres-client:${configured}`), result.stdout);
  });
}

for (const args of [['--database-url'], ['--database-url='], ['--databse-url', scratch], ['--database-url', 'https://invalid.example'], ['--database-url', scratch, '--database-url', configured]]) {
  test(`migration CLI creates no database client for invalid arguments (${args.join(' ')})`, () => {
    const result = migrate(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Usage:.*--database-url/);
    assert.doesNotMatch(result.stdout, /postgres-client:/);
  });
}
