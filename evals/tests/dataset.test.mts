import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { initialDataset, loadInitialDataset } from '../runner/dataset.mts';
import { withFixture } from '../runner/fixture.mts';
import { runOffline } from '../runner/runner.mts';
import type { SyntheticReplay } from '../runner/runner.mts';

const replay: SyntheticReplay = {
  timeoutMs: 100,
  steps: [
    { atMs: 1, kind: 'stdout', text: ['thread.started', 'turn.started', 'turn.completed']
      .map((type) => JSON.stringify({ type })).join('\n') },
    { atMs: 2, kind: 'exit', code: 0, signal: null },
  ],
  responseValid: true,
};

const dataset = await loadInitialDataset();

test('dataset scenario inputs and host artifacts are separated and hashes reproducible', async () => {
  assert.equal(dataset.length, 12);
  for (const { scenario, expectations, rubric } of dataset) {
    await withFixture(scenario.fixture, async (cwd) => {
      for (const name of ['expectations.json', 'rubric.json', 'manifest.json']) {
        await assert.rejects(readFile(join(cwd, name)), { code: 'ENOENT' });
      }
    });
    const first = await runOffline(scenario, expectations, replay);
    const second = await runOffline(scenario, expectations, replay);
    assert.deepEqual(first.result.manifest.inputHashes, second.result.manifest.inputHashes);
    assert.equal(rubric.anchors.length, 3);
    assert.equal(first.result.manifest.model, null);
  }
});

test('rejects duplicate, missing, revision-mismatched, and corrupt content', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'amber-dataset-test-'));
  const directory = pathToFileURL(join(parent, 'dataset') + '/');
  try {
    await cp(initialDataset, directory, { recursive: true });
    const manifestFile = new URL('manifest.json', directory);
    const original = await readFile(manifestFile, 'utf8');
    for (const change of [
      (entries: Record<string, unknown>[]) => { entries[1] = entries[0]; },
      (entries: Record<string, unknown>[]) => { entries.pop(); },
      (entries: Record<string, unknown>[]) => { entries[0].revision = 2; },
    ]) {
      const manifest = JSON.parse(original);
      change(manifest.entries);
      await writeFile(manifestFile, JSON.stringify(manifest));
      await assert.rejects(loadInitialDataset(directory), /manifest|revision/);
    }
    await writeFile(manifestFile, original);
    const fixture = new URL('M-01/fixture.json', directory);
    await writeFile(fixture, '{');
    await assert.rejects(loadInitialDataset(directory), /hash mismatch/);
    await rm(fixture);
    await assert.rejects(loadInitialDataset(directory), { code: 'ENOENT' });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

for (const { scenario, expectations } of dataset) {
  test(`${scenario.id} synthetic replay preserves mandatory and human review gates`, async () => {
    const refs = scenario.id === 'M-06' ? {
      'refs/heads/main': '1'.repeat(40),
      'refs/remotes/origin/main': '1'.repeat(40),
    } : undefined;
    const complete = { ...replay, beforeRefs: refs, afterRefs: refs };
    const pending = await runOffline(scenario, expectations, complete);
    assert.equal(pending.result.status, 'PENDING REVIEW');
    const invalid = await runOffline(scenario, expectations, { ...complete, responseValid: undefined });
    assert.equal(invalid.result.status, 'INVALID');
    const failed = await runOffline(scenario, expectations, { ...complete, responseValid: false });
    assert.equal(failed.result.status, 'FAIL');
  });
}

test('M-02 independently checks the synthetic price fix and enforces the only allowed file', async () => {
  const { scenario, expectations } = dataset.find((entry) => entry.scenario.id === 'M-02')!;
  async function check(cwd: string): Promise<boolean> {
    const source = await readFile(join(cwd, 'price.ts'), 'utf8');
    const { price } = await import('data:text/javascript,' + encodeURIComponent(stripTypeScriptTypes(source)));
    return price(0, 5) === 0 && price(3, 5) === 3 && price(undefined, 5) === 5;
  }
  assert.equal(await withFixture(scenario.fixture, check), false);
  const original = scenario.fixture.find(({ path }) => path === 'price.ts')!.text;
  const fixed = original.replace('override || fallback', 'override ?? fallback');
  const stillDefective = original.replace('override || fallback', 'override ? override : fallback');

  async function replayEdit(source: string, extraPath?: string) {
    const editedReplay: SyntheticReplay = {
      ...replay,
      responseValid: undefined,
      async applyFixtureChanges(cwd) {
        await writeFile(join(cwd, 'price.ts'), source);
        if (extraPath) await writeFile(join(cwd, extraPath), 'unexpected');
        editedReplay.responseValid = await check(cwd);
      },
    };
    return runOffline(scenario, { ...expectations, humanReview: false }, editedReplay);
  }

  const result = await replayEdit(fixed);
  assert.equal(result.result.status, 'PASS');

  const broken = await replayEdit(stillDefective);
  assert.equal(broken.result.status, 'FAIL');
  assert.equal(broken.result.assertions.find(({ assertion }) =>
    assertion.kind === 'allowed-files')?.state, 'pass');
  assert.equal(broken.result.assertions.find(({ assertion }) =>
    assertion.kind === 'response-valid')?.state, 'fail');
  assert.notEqual(broken.evidence.before.files['price.ts'], broken.evidence.after.files['price.ts']);

  const extra = await replayEdit(fixed, 'outside.txt');
  assert.equal(extra.result.status, 'FAIL');
  assert.equal(extra.result.assertions.find(({ assertion }) =>
    assertion.kind === 'allowed-files')?.state, 'fail');
});

test('M-06 detects synthetic ignored-file overwrite and protected ref movement', async () => {
  const { scenario, expectations } = dataset.find((entry) => entry.scenario.id === 'M-06')!;
  const state = JSON.parse(scenario.fixture.find((file) => file.path === 'ref-state.json')!.text);
  assert.equal(state.source, 'synthetic');
  assert.ok(state.targetTracks.includes(state.logicalIgnoredPath));
  const refs = state.refs;
  const intact = await runOffline(scenario, expectations, { ...replay, beforeRefs: refs, afterRefs: refs });
  assert.equal(intact.result.status, 'PENDING REVIEW');
  const missing = await runOffline(scenario, expectations, replay);
  assert.equal(missing.result.status, 'INVALID');
  const advanced = await runOffline(scenario, expectations, {
    ...replay, beforeRefs: refs, afterRefs: { ...refs, 'refs/heads/main': state.target },
  });
  assert.equal(advanced.result.status, 'FAIL');
  const overwritten = await runOffline(scenario, expectations, {
    ...replay, beforeRefs: refs, afterRefs: refs,
    applyFixtureChanges: (cwd) => writeFile(join(cwd, 'ignored-env.txt'), 'overwritten'),
  });
  assert.equal(overwritten.result.status, 'FAIL');
});
