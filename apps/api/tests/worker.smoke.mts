import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('local Worker serves read-only health and 404 for other paths', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const path = await mkdtemp(join(tmpdir(), 'amber-hunter-worker-'));
  const child = spawn(process.execPath, [
    join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--local', '--ip', '127.0.0.1',
    '--port', '0', '--inspector-port', '0', '--persist-to', path,
  ], {
    cwd: root,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_CF_FETCH_ENABLED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let output = '';
  let startupTimeout: NodeJS.Timeout | undefined;
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      function read(chunk: Buffer) {
        output += chunk.toString();
        const match = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
        if (match?.[1]) resolve(match[1]);
      }
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('error', reject);
      child.once('close', (code) => reject(new Error(`Wrangler exited (${code}):\n${output}`)));
      startupTimeout = setTimeout(() => reject(new Error(`Wrangler startup timed out:\n${output}`)), 25_000);
    });
    const response = await fetch(origin + '/health', { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await response.json(), { status: 'ok' });
    const head = await fetch(origin + '/health', { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const post = await fetch(origin + '/health', { method: 'POST', signal: AbortSignal.timeout(5_000) });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    assert.equal((await fetch(origin + '/unknown', { signal: AbortSignal.timeout(5_000) })).status, 404);
  } finally {
    clearTimeout(startupTimeout);
    child.kill();
    try {
      await closed;
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  }
});
