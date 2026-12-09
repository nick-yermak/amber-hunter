import { snapshotSchemaVersion } from '../source-data/contracts.mts';
import type { SourceSnapshot } from '../source-data/contracts.mts';
import { normalizeSnapshot } from '../source-data/normalize.mts';
import { policy, utcHour } from './policy.mts';
import type { IngestionConfiguration } from './policy.mts';

export type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type ProviderFailureCode =
  'disabled' | 'timeout' | 'network' | 'http' | 'redirect' | 'rate_limited' |
  'oversized' | 'invalid_json' | 'invalid_schema' | 'ambiguous_hour' | 'execution_budget';

export interface ProviderFailure {
  readonly ok: false;
  readonly code: ProviderFailureCode;
  readonly status: number | null;
  readonly retryDelayMs: number | null;
}

type Attempt = ProviderFailure | { readonly ok: true; readonly status: number; readonly snapshot: SourceSnapshot };

function failure(code: ProviderFailureCode, status: number | null = null, retryDelayMs: number | null = null): ProviderFailure {
  return { ok: false, code, status, retryDelayMs };
}

export function providerUrl({ source, point }: IngestionConfiguration): string {
  const url = new URL(source.endpoint);
  const fields = { ...source.parameters, ...point.coordinates, hourly: source.variables.map(({ name }) => name).join(',') };
  for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, String(value));
  return url.href;
}

const imfFixdate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/;
const rfc850Date = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/;
const asctimeDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>[A-Z][a-z]{2}) (?<day>\d{2}| \d) (?<time>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/;
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function readRetryAfter(value: string | null, now: number): number {
  if (value === null) return policy.retryDelayMs;
  const header = value.trim();
  if (/^\d+$/.test(header)) return Number(header) * 1_000;

  const shortDate = rfc850Date.exec(header);
  const fields = (shortDate ?? imfFixdate.exec(header) ?? asctimeDate.exec(header))?.groups;
  const { day, month, year, time } = fields ?? {};
  const monthNumber = months.indexOf(month ?? '') + 1;
  if (!day || !year || !time || !monthNumber || !/^(?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)$/.test(time)) {
    return policy.retryDelayMs;
  }

  const leapSecond = time.endsWith(':60');
  const isoTime = leapSecond ? time.slice(0, -2) + '59' : time;
  const timestampForYear = (fullYear: number) => Date.parse(
    `${String(fullYear).padStart(4, '0')}-${String(monthNumber).padStart(2, '0')}-${day.trim().padStart(2, '0')}T${isoTime}Z`,
  );
  let fullYear = Number(year);
  if (shortDate) {
    // RFC 9110 resolves the obsolete two-digit year relative to the recipient's clock.
    const cutoff = new Date(now);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
    fullYear += Math.floor(cutoff.getUTCFullYear() / 100) * 100;
    if (timestampForYear(fullYear) + (leapSecond ? 1_000 : 0) > cutoff.getTime()) fullYear -= 100;
  }
  const timestamp = timestampForYear(fullYear);
  if (new Date(timestamp).getUTCDate() !== Number(day)) return policy.retryDelayMs;
  return Math.max(0, timestamp + (leapSecond ? 1_000 : 0) - now);
}

async function bodyWithinLimit(response: Response): Promise<Uint8Array | null> {
  const length = response.headers.get('Content-Length');
  if (length !== null && /^\d+$/.test(length) && Number(length) > policy.maxBodyBytes) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(policy.maxBodyBytes);
  let lengthRead = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return bytes.subarray(0, lengthRead);
      if (lengthRead + next.value.length > bytes.length) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      bytes.set(next.value, lengthRead);
      lengthRead += next.value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

export interface ProviderRuntime {
  readonly now: () => number;
  readonly delay: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly transport: Transport | null;
}

async function request(
  runtime: ProviderRuntime,
  transport: Transport,
  config: IngestionConfiguration,
  id: string,
  signal: AbortSignal,
): Promise<Attempt> {
  const requestHour = utcHour(runtime.now());
  let status: number | null = null;
  try {
    const response = await transport(providerUrl(config), { method: 'GET', redirect: 'manual', signal });
    status = response.status;
    if (response.redirected || status === 0 || (status >= 300 && status < 400)) {
      void response.body?.cancel().catch(() => undefined);
      return failure('redirect', status);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      const retryAfter = response.headers.get('Retry-After');
      if (status === 429) return failure('rate_limited', status, readRetryAfter(retryAfter, runtime.now()));
      if ([408, 500, 502, 503, 504].includes(status)) {
        return failure('http', status, readRetryAfter(retryAfter, runtime.now()));
      }
      return failure('http', status);
    }
    const bytes = await bodyWithinLimit(response);
    if (bytes === null) return failure('oversized', status);
    const retrieved = runtime.now();
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      return failure('invalid_json', status);
    }
    if (utcHour(retrieved) !== requestHour) return failure('ambiguous_hour', status, 0);
    const context = { id, schemaVersion: snapshotSchemaVersion, requestHour, fetchedAt: Math.floor(retrieved / 1_000) };
    const beach = config.point.beaches[0];
    if (!beach) throw new Error('Ingestion configuration has no beach');
    const result = config.source.kind === 'weather'
      ? normalizeSnapshot('weather', beach.id, input, context)
      : normalizeSnapshot('marine', beach.id, input, context);
    return result.ok ? { ok: true, status, snapshot: result.snapshot } : failure('invalid_schema', status);
  } catch {
    return signal.aborted ? failure('timeout', status, policy.retryDelayMs) : failure('network', status, policy.retryDelayMs);
  }
}

async function attempt(runtime: ProviderRuntime, transport: Transport, config: IngestionConfiguration, id: string) {
  const requestAbort = new AbortController();
  const timerAbort = new AbortController();
  try {
    return await Promise.race([
      request(runtime, transport, config, id, requestAbort.signal),
      runtime.delay(policy.attemptTimeoutMs, timerAbort.signal).then(() => {
        if (!timerAbort.signal.aborted) requestAbort.abort();
        return failure('timeout', null, policy.retryDelayMs);
      }),
    ]);
  } finally {
    timerAbort.abort();
  }
}

export interface ProviderOutcome {
  readonly result: Attempt;
  readonly attempts: number;
}

export async function retrieve(
  runtime: ProviderRuntime,
  config: IngestionConfiguration,
  id: string,
  deadline: number,
  suppressedUntil: Map<string, number>,
): Promise<ProviderOutcome> {
  if (!runtime.transport) return { result: failure('disabled'), attempts: 0 };
  const endpoint = config.source.endpoint;
  if ((suppressedUntil.get(endpoint) ?? 0) > runtime.now()) {
    return { result: failure('rate_limited'), attempts: 0 };
  }
  let result: Attempt = failure('execution_budget');
  let attempts = 0;
  while (attempts < policy.maxAttempts && runtime.now() + policy.attemptTimeoutMs <= deadline) {
    attempts++;
    result = await attempt(runtime, runtime.transport, config, id);
    if (result.ok || result.retryDelayMs === null) break;
    const wait = result.retryDelayMs;
    const canRetry = attempts < policy.maxAttempts && wait <= policy.maxRetryDelayMs &&
      runtime.now() + wait + policy.attemptTimeoutMs <= deadline;
    if (result.code === 'rate_limited' && !canRetry) suppressedUntil.set(endpoint, runtime.now() + wait);
    if (!canRetry) break;
    if (wait > 0) await runtime.delay(wait);
  }
  return { result, attempts };
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
