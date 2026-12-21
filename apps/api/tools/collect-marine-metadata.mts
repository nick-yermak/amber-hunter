import { appendFile, mkdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { liveWindowMs, parseUtc } from '../src/acceptance/window.mts';
import { policy } from '../src/ingestion/policy.mts';
import type { Transport } from '../src/ingestion/provider.mts';

export const endpoint = 'https://marine-api.open-meteo.com/data/ecmwf_wam/static/meta.json';
const cadenceMs = 15 * 60_000;
const maxAttempts = 200;

interface Runtime {
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<unknown>;
  readonly fetch: Transport;
}

const utc = (ms: number) => new Date(ms).toISOString();

async function capture(runtime: Runtime, timeoutMs: number) {
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number | null = null;
  let headers: Record<string, string> = {};
  try {
    const response = await runtime.fetch(endpoint, { method: 'GET', redirect: 'manual', signal });
    status = response.status;
    headers = Object.fromEntries([...response.headers].filter(([key]) =>
      ['date', 'age', 'last-modified', 'etag', 'content-type', 'retry-after'].includes(key)));
    const reader = response.body?.getReader();
    const bytes = new Uint8Array(policy.maxBodyBytes);
    let length = 0;
    if (reader) {
      try {
        for (;;) {
          signal.throwIfAborted();
          const item = await reader.read();
          if (item.done) break;
          if (length + item.value.length > bytes.length) {
            void reader.cancel().catch(() => undefined);
            return { status, headers, outcome: 'oversized' };
          }
          bytes.set(item.value, length);
          length += item.value.length;
        }
      } finally {
        reader.releaseLock();
      }
    }
    signal.throwIfAborted();
    const outcome = status === 0 || response.redirected || (status >= 300 && status < 400) ? 'redirect'
      : response.ok ? 'captured' : 'http_error';
    return { status, headers, outcome, body: bytes.subarray(0, length) };
  } catch {
    return { status, headers, outcome: signal.aborted ? 'timeout' : 'network_error' };
  }
}

export async function collectMetadata(
  archive: string, startText: string, expiryText: string, runtime: Runtime,
) {
  const start = parseUtc(startText);
  const expiry = parseUtc(expiryText);
  if (start === undefined || expiry === undefined || start < 0 || start % policy.intervalMs !== 0 ||
      expiry - start !== liveWindowMs) throw new Error('Expected the authorized 48-hour UTC window');
  const now = runtime.now();
  if (now < start - cadenceMs || now >= start + cadenceMs) {
    throw new Error('Start the collector within 15 minutes before or after the window opens');
  }

  // This directory is also the single-run lock. A partial archive is preserved on failure.
  const path = join(archive, 'metadata', 'capture');
  await mkdir(path, { mode: 0o700 });
  const ledger = join(path, 'attempts.ndjson');
  const log = (record: object) => appendFile(ledger, JSON.stringify(record) + '\n', { mode: 0o600, flush: true });
  await log({ event: 'opened', endpoint, startText, expiryText, cadenceMs, maxAttempts, at: utc(now) });
  let attempts = 0;
  let reservations = 0;
  let stop = 'window_complete';
  for (let due = start; due < expiry; due += cadenceMs) {
    const delay = due - runtime.now();
    if (delay > 0) await runtime.wait(delay);
    const at = runtime.now();
    if (at < due || at >= due + cadenceMs) {
      await log({ event: 'missed', due: utc(due), at: utc(at) });
      continue;
    }
    if (reservations >= maxAttempts) {
      stop = 'attempt_limit';
      break;
    }
    const attempt = ++reservations;
    await log({ event: 'attempt_reserved', attempt, due: utc(due), at: utc(at) });
    const requested = runtime.now();
    if (requested < due || requested >= due + cadenceMs) {
      await log({ event: 'reservation_unused', attempt, due: utc(due), at: utc(requested) });
      continue;
    }
    attempts++;
    const { body, ...result } = await capture(runtime, Math.min(policy.attemptTimeoutMs, expiry - requested));
    const received = utc(runtime.now());
    const bodyFile = body === undefined ? null : `attempt-${String(attempt).padStart(3, '0')}.body`;
    if (bodyFile !== null && body !== undefined) {
      await writeFile(join(path, bodyFile), body, { flag: 'wx', mode: 0o600, flush: true });
    }
    await log({ event: 'result', attempt, requested: utc(requested), received, ...result, bodyFile });
    if (result.status === 429) {
      stop = 'rate_limited';
      break;
    }
  }
  await log({ event: 'closed', attempts, stop, at: utc(runtime.now()) });
  return { attempts, stop };
}

async function main(args: string[]) {
  const [mode, start, expiry, archive] = args;
  if (args.length !== 4 || mode !== '--collect' || !start || !expiry || !archive || !isAbsolute(archive)) {
    throw new Error('Usage after Gate B: node collect-marine-metadata.mts --collect START_UTC EXPIRY_UTC /absolute/archive');
  }
  const repo = await realpath(fileURLToPath(new URL('../../../', import.meta.url)));
  const target = await realpath(join(archive, 'metadata'));
  const inside = relative(repo, target);
  if (!inside || (!isAbsolute(inside) && !inside.startsWith(`..${sep}`) && inside !== '..')) {
    throw new Error('The metadata archive must be outside the repository');
  }
  const result = await collectMetadata(await realpath(archive), start, expiry,
    { now: Date.now, wait: sleep, fetch });
  console.info(result.stop, result.attempts);
  if (result.stop !== 'window_complete') process.exitCode = 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Metadata collection failed');
    process.exitCode = 1;
  });
}
