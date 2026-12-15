import { createHash } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';

// Pin the same vendor artifacts as the Windows installation (public CLI 1.5.2).
const release = 'https://dreamina.capcut.com/canvas-cli/install/2_0_0_29/';
const hashes = {
  amd64: '92ac85eaab054acb66ef9f0d3a7fd8a0829fd712aca6eba819bdf8fad34b82f2',
  arm64: '28fd49d0c82c5f09b068599b734930f282f05560a77125bc7e26f3a64d0d9fe2',
};
async function download(name, filename, expected) {
  const response = await fetch(release + name, { signal: AbortSignal.timeout(150000) });
  if (!response.ok) throw new Error('Dreamina download failed with HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Unexpected checksum for ' + name);
  await writeFile(filename, bytes, { mode: 0o755, flag: 'wx' });
}
const arch = process.argv[2];
if (!Object.hasOwn(hashes, arch)) throw new Error('Dreamina requires Linux x64 or arm64');
await mkdir('/staging');
await download('dreamina-canvas_linux_' + arch, '/staging/dreamina-canvas', hashes[arch]);
await download('skill.tar.gz', '/staging/skill.tar.gz', '88e1c1427ddc899911743cf505b6ac9b9f39fc2213c9f58f7f1a1110f4e68738');
